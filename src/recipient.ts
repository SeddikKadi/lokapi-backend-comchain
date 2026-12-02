import { t, e } from '@lokavaluto/lokapi'
import Recipient from '@lokavaluto/lokapi/build/backend/odoo/recipient'
import { PlannedTransaction } from '@lokavaluto/lokapi/build/backend/odoo/transaction'

import { APIError } from '@com-chain/jsc3l/build/exception'

import { ComchainTransaction } from './transaction'
import { intCents2strAmount, isSameAddress, strAmount2intCents } from './helpers'
import { ttlcache, singleton } from './cache'

/** Delay between two requests about a submitted transaction. */
const CONFIRMATION_POLL_MS = 500
/** How long failing requests about a submitted transaction are retried. */
const CONFIRMATION_ERROR_TIMEOUT_MS = 10000
/** How long a submitted transaction is waited for before giving up. */
const CONFIRMATION_TIMEOUT_MS = 60000


export class ComchainRecipient extends Recipient implements t.IRecipient {

    get backendId () {
        return this.parent.internalId
    }

    get fromUserAccount () {
        return this.backends.comchain
    }

    get userAccountInternalId () {
        // XXXvlab: should be the second
        return `comchain:${this.jsonData.comchain.address}`
        //return `${this.backendId}/user/${this.jsonData.comchain.address}`
    }

    /**
     * Comchain addresses are hexadecimal, written with or without
     * ``0x`` and in any case.
     */
    protected normalizeWalletKey (walletKey: string): string {
        return walletKey.toLowerCase().replace(/^comchain:0x/, 'comchain:')
    }

    getSymbol () {
        return this.fromUserAccount.getSymbol()
    }

    @ttlcache({
        ttl: (x: any) => x.args.blockNb === "pending" ? 3 : 3600,
        key: ({instance, args: [amount, cmAccount, nantAccount, blockNb, signal]}) => [
            amount, cmAccount.internalId, nantAccount ? nantAccount.internalId : "", blockNb,
        ],
        cacheOnSettled: true
    })
    private async getSplitting(amount: string, cmAccount, nantAccount, blockNb: "pending" | number, signal: AbortSignal) {

        signal.throwIfAborted()
        let jsc3l = this.parent.jsc3l
        const cc = await this.fromUserAccount.getCurrencyMgr()
        const recipientAddress = this.jsonData.comchain.address

        const [cmBal, nantBal, cmLowLimit, cmReceiverHighLimit, cmReceiverBalance] = await Promise.all([
            cmAccount.getBalance(blockNb),
            nantAccount ? nantAccount.getBalance(blockNb) : "0.00",
            cmAccount.getLowLimit(blockNb),
            cc.bcRead.getCmLimitAbove(recipientAddress, blockNb),
            cc.bcRead.getCmBalance(recipientAddress, blockNb)
        ])
        signal.throwIfAborted()

        let cmReceiverCanReceiveCents = strAmount2intCents(cmReceiverHighLimit) - strAmount2intCents(cmReceiverBalance)
        let split
        try {
            split = jsc3l.utils.getSplitting(
                strAmount2intCents(amount),
                {
                    cm: strAmount2intCents(cmBal),
                    nant: strAmount2intCents(nantBal)
                },
                strAmount2intCents(cmLowLimit),
                cmReceiverCanReceiveCents
            )
        } catch(err: any) {
            if (err instanceof jsc3l.utils.CmSpendLimitError) {
                throw new e.RecipientWouldHitCmHighLimit(
                    "Recipient can't receive as much mutual credits",
                    intCents2strAmount(strAmount2intCents(amount) - err.missingAmount)
                )
            }
            if (err instanceof jsc3l.utils.InsufficientBalanceError) {
                throw new e.PrepareTransferInsufficientBalance(
                    "Insufficient Balance",
                    intCents2strAmount(strAmount2intCents(amount) - err.missingAmount)
                )
            }
            console.error("Unexpected error while using jsc3l.utils.getSplitting")
            throw err
        }
        return {
            cm: intCents2strAmount(split.cm),
            nant: intCents2strAmount(split.nant),
        }
    }

    @ttlcache({
        ttl: 5,
        key: ({instance, args: [amount, signal]}) => amount,
        cacheOnSettled: true
    })
    async _prepareSplitting(amount: string, signal: AbortSignal) {
        let moneyAccounts = await this.fromUserAccount.getAccounts()
        let nantAccount = moneyAccounts.find((acc) => acc.type === 'Nant')
        let cmAccount = moneyAccounts.find((acc) => acc.type === 'Cm')

        let destAddress = this.jsonData.comchain.address
        const safeWallet = this.parent.jsonData?.safe_wallet_recipient
        let split
        if (
            (nantAccount && safeWallet &&
                safeWallet.monujo_backends[this.backendId][0] === destAddress) ||
                !cmAccount
        ) {
            const [ realNantBal, pendingNantBal, nantSymbol ] = await Promise.all([
                async function () {
                    try {
                        return await nantAccount.getBalance("latest")
                    } catch (err) {
                        throw new e.PrepareTransferException("Collaterized getBalance latest failed", err)
                    }
                }(),
                async function () {
                    try {
                        return await nantAccount.getBalance("pending")
                    } catch (err) {
                        throw new e.PrepareTransferException("Collaterized getBalance pending failed", err)
                    }
                }(),
                nantAccount.getSymbol()
            ])
            signal.throwIfAborted()

            // ensure realNantBal is the correct format
            if (
                !(realNantBal.includes(".") && realNantBal.split(".")[1].length === 2)
            ) {
                throw new e.PrepareTransferError(`Invalid amount returned by getBalance: ${realNantBal}`)
            }

            const amountCents = strAmount2intCents(amount)
            const realNantBalCents = strAmount2intCents(realNantBal)
            const pendingNantBalCents = strAmount2intCents(pendingNantBal)

            if (amountCents > pendingNantBalCents) {
                throw new e.PrepareTransferInsufficientBalance(
                    "Insufficient Balance",
                    intCents2strAmount(pendingNantBalCents)
                )
            }

            if (amountCents > realNantBalCents) {
                throw new e.PrepareTransferUnsafeBalance(
                    "Unsafe Balance due to pending transactions",
                    realNantBal
                )
            }

            return {
                split:{ cm: "0.00", nant: amount },
                symbol: {nant: nantSymbol}
            }

        }
        // We'll need to check splitting rules
        const self = this
        const cc = await this.fromUserAccount.getCurrencyMgr()
        const currentBlockNb = await cc.ajaxReq.currBlock()
        const [ splitPending, splitLatest, cmSymbol, nantSymbol] = await Promise.all([
            this.getSplitting(amount, cmAccount, nantAccount, "pending", signal),
            async function () {
                let splitLatest
                try {
                    splitLatest = await self.getSplitting(
                        amount, cmAccount, nantAccount, currentBlockNb, signal
                    )
                } catch(err: any) {
                    if (signal.aborted) throw err
                    if (err instanceof DOMException) {
                        console.warn(`Recipient: Signal was not aborted but we got the exception`)
                        throw err
                    }

                    if (err instanceof e.RecipientWouldHitCmHighLimit || err instanceof e.PrepareTransferInsufficientBalance) {
                        throw new e.PrepareTransferUnsafeSplit(
                            "This splitting is unsafe due to pending operations",
                            err.safeAmount,
                            err,
                        )
                    }
                    console.error("Unexpected error while computing latest getSplitting", err)
                    throw err
                }
                return splitLatest
            }(),
            cmAccount.getSymbol(),
            nantAccount ? nantAccount.getSymbol() : null,
        ])

        if (splitLatest.cm !== splitPending.cm || splitLatest.nant !== splitPending.nant) {
            throw new e.PrepareTransferUnsafeSplit(
                "This splitting is unsafe due to pending operations",
                0,
                null
            )
        }
        return {
            split: splitPending,
            symbol: {nant: nantSymbol, cm: cmSymbol}
        }
    }

    /**
     * Convert comchain-flavored account data to the format expected
     * by the administrative backend (Odoo) and forward via
     * ``POST /wallet/<ident>/update``.
     *
     * Conversions applied before forwarding:
     *   - ``accountType``: label string → integer
     *   - ``status``: boolean → ``"active"`` / ``"disabled"``
     *
     * Only provided fields are included in the payload; omitted
     * fields are left unchanged on the admin side.
     */
    async updateAccountForAdministrativeBackend(accountData: {
        status?: boolean,
        accountType?: string,
        lowLimit?: string,
        highLimit?: string,
    }) {
        const converted: Record<string, string | number> = {}
        if (accountData.accountType !== undefined) {
            const accountTypeInt = this.parent.accountTypeToInt[accountData.accountType]
            if (accountTypeInt === undefined) {
                throw new Error(`Invalid account type: ${accountData.accountType}`)
            }
            converted.accountType = accountTypeInt
        }
        if (accountData.status !== undefined) {
            converted.status = accountData.status ? "active" : "disabled"
        }
        if (accountData.lowLimit !== undefined) {
            converted.lowLimit = accountData.lowLimit
        }
        if (accountData.highLimit !== undefined) {
            converted.highLimit = accountData.highLimit
        }
        return super.updateAccountForAdministrativeBackend(converted)
    }

    /**
     * Apply account parameter changes on the comchain blockchain.
     *
     * Accepts partial data: only the fields present in
     * ``accountData`` are treated as updates. Missing fields are
     * fetched from the blockchain so that ``setAccountParam`` always
     * receives a complete parameter set. Only missing fields
     * trigger an RPC read, keeping blockchain calls to a minimum.
     *
     * Conversions applied to caller-provided values:
     *   - ``accountType``: label string → integer
     *   - ``status``: boolean → ``1`` / ``0``
     *
     * After the transaction is submitted, polls until the
     * transaction is mined (blockHash present) or a timeout is
     * reached (see ``waitForTransaction()``).
     */
    async updateAccountForFinancialBackend(accountData: {
        status?: boolean,
        accountType?: string,
        lowLimit?: string,
        highLimit?: string,
    }) {
        const { status, accountType, lowLimit, highLimit } = accountData
        const jsc3l = this.parent.jsc3l
        const address = this.jsonData.comchain.address
        const cc = await this.fromUserAccount.getCurrencyMgr()

        if (accountType !== undefined &&
            this.parent.accountTypeToInt[accountType] === undefined) {
            throw new Error(`Invalid account type: ${accountType}`)
        }

        // For each param: use the caller's value (converted) or fetch
        // from blockchain. Only missing fields trigger an RPC call.
        const [accountTypeInt, statusInt, resolvedLowLimit, resolvedHighLimit]:
            [number, number, string, string] = await Promise.all([
                accountType !== undefined
                    ? this.parent.accountTypeToInt[accountType]
                    : cc.bcRead.getAccountType(address),
                status !== undefined
                    ? (status ? 1 : 0)
                    : cc.bcRead.getAccountStatus(address),
                lowLimit ?? cc.bcRead.getCmLimitBelow(address),
                highLimit ?? cc.bcRead.getCmLimitAbove(address),
            ])

        const clearWallet = await this.fromUserAccount.unlockWallet()

        const jsonData = await jsc3l.bcTransaction.setAccountParam(
            clearWallet, address,
            statusInt, accountTypeInt, resolvedHighLimit, resolvedLowLimit,
        )

        if (!/^0x[a-fA-F0-9]{64}$/.test(jsonData.toString())) {
            console.error(
                'Unexpected response to setAccountParam (not a transaction id): ',
                jsonData,
            )
            throw new Error('Transaction ID has invalid format')
        }

        const transactionInfo = await this.waitForTransaction(
            jsonData,
            (info) => !!(info.transaction as any)?.blockHash,
        )

        return transactionInfo.transaction
    }

    /**
     * Ask the comchain API about the submitted transaction ``hash``
     * until ``isConfirmed(info)`` holds, and return that info.
     *
     * Gives up with ``PaymentConfirmationMissing`` after 10 s of
     * failing requests, or when the transaction is still not
     * confirmed after a minute: the chain can accept a transaction
     * and never apply it, for instance a pledge refused by its
     * contract.
     */
    private async waitForTransaction (
        hash: any,
        isConfirmed: (info: t.JsonData) => boolean,
    ): Promise<t.JsonData> {
        const jsc3l = this.parent.jsc3l
        const wait = () => new Promise(
            (resolve) => setTimeout(resolve, CONFIRMATION_POLL_MS)
        )
        const deadline = Date.now() + CONFIRMATION_TIMEOUT_MS
        let failingTime = 0
        while (true) {
            let transactionInfo: t.JsonData
            try {
                transactionInfo = await jsc3l.ajaxReq.getTransactionInfo(hash)
            } catch (err) {
                failingTime += CONFIRMATION_POLL_MS
                if (failingTime >= CONFIRMATION_ERROR_TIMEOUT_MS) {
                    console.error('Timeout or Confirmation Missing', err)
                    throw new e.PaymentConfirmationMissing(
                        "Couldn't get information on last accepted transaction within 10 seconds.",
                    )
                }
                await wait()
                continue
            }
            if (isConfirmed(transactionInfo)) return transactionInfo
            if (Date.now() >= deadline) {
                console.error('Transaction not confirmed', hash, transactionInfo)
                throw new e.PaymentConfirmationMissing(
                    'The last accepted transaction was not confirmed within a minute.',
                )
            }
            await wait()
        }
    }

    async prepareTransfer(
        amount: string,
        senderMemo: string,
        recipientMemo: string = senderMemo,
        signal: AbortSignal,
    ): Promise<t.ITransaction[]> {

        let transactions = []

        // The planned transactions are signed by the wallet they were
        // prepared for, whatever happens to this recipient meanwhile.
        const source = this.fromUserAccount

        // A person can pay their other wallets, never the wallet paying
        const sourceAddress = (source as any)?.address
        if (
            sourceAddress &&
            isSameAddress(sourceAddress, this.jsonData.comchain.address)
        ) {
            throw new e.PrepareTransferError(
                'A wallet can not be paid from itself',
            )
        }

        signal.throwIfAborted()

        const {split, symbol} = await this._prepareSplitting(amount, signal)

        signal.throwIfAborted()

        const jsc3l = this.parent.jsc3l
        const bcTransaction = jsc3l.bcTransaction
        if (strAmount2intCents(split.cm) > 0) {
            const transferCm = bcTransaction.transferCM.bind(bcTransaction)
            const cmTx = new PlannedTransaction({
                amount: -split.cm,
                description: senderMemo,
                currency: symbol.cm,
                related: this.name,
                tags: ["barter"],
                executeData: {
                    fn: this.transferFn.bind(this),
                    args: [
                        source,
                        transferCm,
                        split.cm,
                        senderMemo,
                        recipientMemo,
                    ]
                }
            })
            transactions.push(cmTx)
        }
        if (strAmount2intCents(split.nant) > 0) {
            const transferNant = bcTransaction.transferNant.bind(bcTransaction)
            const nantTx = new PlannedTransaction({
                amount: -split.nant,
                description: senderMemo,
                currency: symbol.nant,
                related: this.name,
                tags: ["collateralized"],
                executeData: {
                    fn: this.transferFn.bind(this),
                    args: [
                        source,
                        transferNant,
                        split.nant,
                        senderMemo,
                        recipientMemo,
                    ]
                }
            })
            transactions.push(nantTx)
        }
        return transactions
    }

    public async preparePledge(amount: number, senderMemo: string) {
        const jsc3l = this.parent.jsc3l
        const bcTransaction = jsc3l.bcTransaction
        const pledgeFn = bcTransaction.pledgeAccount.bind(bcTransaction)
        // The issuing wallet, which signs the pledge
        const source = this.fromUserAccount
        // The chain accepts a pledge signed by a wallet without that
        // right and silently ignores it: refuse before signing.
        if (!(await source.hasCreditRequestValidationRights())) {
            throw new e.PermissionDenied(
                'This wallet is not allowed to credit accounts'
            )
        }

        const moneyAccounts = await source.getAccounts()
        const nantAccount = moneyAccounts.find((acc) => acc.type === 'Nant')

        return [
            new PlannedTransaction(
                {
                    amount,
                    description: senderMemo,
                    currency: nantAccount.getSymbol(),
                    related: "Admin",
                    tags: ["collateralized"],
                    executeData: {
                        fn: this.transferFn.bind(this),
                        args: [
                            source,
                            pledgeFn,
                            amount,
                            senderMemo,
                            null
                        ]
                    }
                }
            )
        ]
    }

    private async transferFn (
        source,
        fn: (
            clearWallet: any,
            destAddress: string,
            amount: number,
            data: any,
        ) => any,
        amount: number,
        senderMemo: string,
        recipientMemo: string | null = senderMemo,
    ) {
        // XXXvlab: yuck, there need to be a clean up and rationalisation
        //   of these backends and jsonData link madness
        const jsc3l = this.parent.jsc3l
        const wallet = source.jsonData.wallet
        const destAddress = this.jsonData.comchain.address
        const messageKey = await jsc3l.ajaxReq.getMessageKey(
            `0x${destAddress}`,
            false,
        )
        if (amount < 0) {
            throw new e.NegativeAmount(
                `Negative amounts for transfer are invalid (amount: ${amount})`,
            )
        }
        if (amount == 0) {
            throw new e.NullAmount('Null amount for transfer is invalid')
        }
        const data = jsc3l.memo.getTxMemoCipheredData(
            wallet.message_key.pub,
            messageKey.public_message_key,
            senderMemo,
            recipientMemo,
        )
        const clearWallet = await source.unlockWallet()

        let jsonData: t.JsonData
        try {
            jsonData = await fn(clearWallet, destAddress, amount, data)
        } catch (err) {
            if (err instanceof APIError) {
                if (err.message === 'Incompatible_Amount') {
                    if (err.data === 'InsufficientNantBalance') {
                        throw new e.InsufficientBalance(
                            'Insufficient fund to afford transfer',
                        )
                    }
                    throw new e.RefusedAmount(
                        `Amount refused by backend (given reason: ${err.data})`,
                    )
                }
                if (err.message === 'Account_Locked_Error') {
                    throw new e.InactiveAccount(
                        "You can't transfer from/to an inactive account.",
                    )
                }
            }
            throw err
        }

        if (!/^0x[a-fA-F0-9]{64}$/.test(jsonData.toString())) {
            console.error(
                'Unexpected response to transferFn (not a transaction id): ',
                jsonData,
            )
            throw new Error('Transaction ID has invalid format')
        }

        const transactionInfo = await this.waitForTransaction(
            jsonData,
            (info) => !!info.add1,
        )

        let reconversionStatusResolve = {}
        reconversionStatusResolve[`${this.backendId}/tx/${transactionInfo.hash}`] = false
        return new ComchainTransaction(
            {
                ...this.backends,
                ...{ comchain: jsc3l },
            },
            this,
            {
                comchain: Object.assign({}, transactionInfo, {
                    amount: -transactionInfo.sent,
                }),
                odoo: {
                    // Like the contacts Odoo gives for past transactions
                    addressResolve: Object.fromEntries([
                        [destAddress, {
                            ...this.jsonData.odoo,
                            wallet_label: this.walletLabel || '',
                            wallet_has_siblings: this.hasSiblingWallets,
                        }],
                    ]),
                    reconversionStatusResolve,
                },
            },
        )
    }

    /**
     * Validate the creation of this recipient's comchain account by
     * activating it on both the financial backend (on-chain) and
     * the administrative backend (Odoo).
     *
     * comchain-only
     *
     * Requires the caller to hold user-account validation rights
     * (typically an admin); throws ``PermissionDenied`` otherwise.
     *
     * The on-chain status is read first and
     * ``updateAccountForFinancialBackend({ status: true })`` is
     * only invoked when the account is not already active, avoiding
     * a redundant blockchain transaction. The administrative
     * backend is then notified via
     * ``updateAccountForAdministrativeBackend({ status: true })``
     * to mirror the active state.
     */
    public async validateCreation () {
        if (!(await this.fromUserAccount.hasUserAccountValidationRights())) {
            throw new e.PermissionDenied(
                'You need to be admin to validate creation of wallet',
            )
        }
        const address = this.jsonData.comchain.address
        const cc = await this.fromUserAccount.getCurrencyMgr()
        const status = await cc.bcRead.getAccountStatus(address)
        if (status !== 1) {
            await this.updateAccountForFinancialBackend({ status: true })
        }
        await this.updateAccountForAdministrativeBackend({ status: true })
    }

    get internalId () {
        return `${this.parent.uri}/${this.jsonData.comchain.address}`
    }

    get ident () {
        return this.jsonData.comchain.address
    }

    /**
     * Discard creation request for this recipient
     *
     * @throws {RequestFailed, APIRequestFailed, InvalidCredentials, InvalidJson}
     *
     * @returns Object
     */
    public async discardCreateRequest (): Promise<void> {
        if (!(await this.fromUserAccount.hasUserAccountValidationRights())) {
            throw new e.PermissionDenied('This wallet cannot discard account creation')
        }
        await this.fromUserAccount.lccApi.$post(
            `/wallet/${this.ident}/discard`, null, 'wallet/0',
        )
    }

    @ttlcache({ttl: 15})
    public async isBusinessForFinanceBackend () {
        const type = await this.parent.jsc3l.bcRead.getAccountType(this.jsonData.comchain.address)
        return type === 1
    }


    /**
     * Returns the target account's type label by reading from the
     * blockchain and mapping the int value to a label.
     */
    private async getTargetAccountTypeLabel (): Promise<string> {
        const typeInt = await this.parent.jsc3l.bcRead.getAccountType(
            this.jsonData.comchain.address
        )
        for (const [label, value] of Object.entries(
            this.parent.accountTypeToInt
        )) {
            if (value === typeInt) {
                return label
            }
        }
        return 'unknown'
    }


    /**
     * Returns per-field edit capabilities for inspecting this
     * recipient's account.
     *
     * Combines:
     *   - Contract version restrictions (old vs v2)
     *   - Target account's current type (admin accounts have limits locked)
     *   - Caller's permissions (can they manage this account type?)
     */
    public async getAccountEditCapabilities (): Promise<{
        accountType: { editable: boolean, warnings: string[] },
        limits: { editable: boolean },
        status: { editable: boolean },
    }> {
        if (!(await this.fromUserAccount.canSetPermissions())) {
            return {
                accountType: { editable: false, warnings: [] },
                limits: { editable: false },
                status: { editable: false },
            }
        }

        const [version, targetType, editableTypes] = await Promise.all([
            this.parent.getContractVersion(),
            this.getTargetAccountTypeLabel(),
            this.fromUserAccount.getEditableAccountTypeLabels(),
        ])
        const isAdmin = targetType === 'admin'
        const canManageThisType = editableTypes.includes(targetType)
        const callerHasSetAdmin = editableTypes.includes('admin')

        if (!version) {
            // Old contract: admin accounts are fully locked
            return {
                accountType: {
                    editable: !isAdmin && canManageThisType,
                    warnings: isAdmin ? [] : ['set-admin-irreversible'],
                },
                limits: { editable: !isAdmin },
                status: { editable: callerHasSetAdmin || (!isAdmin && canManageThisType) },
            }
        }
        const currencyMgr = await this.fromUserAccount.getCurrencyMgr()
        const hasCm = currencyMgr.customization.hasCM()

        // v2.0+: admin type is changeable, limits remain locked
        // Admin callers can manage other admins' type and status
        return {
            accountType: {
                editable: canManageThisType,
                warnings: [
                    ...hasCm ? ['set-admin-locks-limits'] : []
                ],
            },
            limits: { editable: !isAdmin },
            status: { editable: canManageThisType },
        }
    }


    /**
     * Archive this recipient on the administrative backend, after
     * ensuring its comchain account is disabled on-chain.
     *
     * The administrative backend's archive flow assumes the
     * underlying wallet has already been disabled on the financial
     * backend. This override enforces that invariant: the
     * on-chain status is read first, and ``super.archive()`` is
     * only called once the account is disabled (``status === 0``).
     *
     * When the account is still active, ``updateAccountForFinancialBackend``
     * is invoked to disable it and the on-chain status is re-read.
     * The loop is retried up to three times to absorb transient
     * propagation delays between transaction submission and the
     * status becoming visible on-chain; an ``Error`` is thrown if
     * the account is still active after the final attempt.
     */
    public async archive (): Promise<boolean> {
        const address = this.jsonData.comchain.address
        const cc = await this.fromUserAccount.getCurrencyMgr()
        let currentStatus = await cc.bcRead.getAccountStatus(address)

        for (let attempt = 0; attempt < 3; attempt++) {
            if (currentStatus === 0) {
                return super.archive()
            }

            await this.updateAccountForFinancialBackend({ status: false })
            currentStatus = await cc.bcRead.getAccountStatus(address)
        }

        throw new Error(
            'Failed to disable account on the financial backend after 3 attempts'
        )
    }
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest

    const TX_HASH = '0x' + 'a'.repeat(64)

    /** Comchain user account that unlocks to its ``clearWallet``. */
    function makeWallet (address: string) {
        const clearWallet = { address }
        return {
            address,
            internalId: `comchain:${address}`,
            jsonData: { wallet: { address, message_key: { pub: `pub-${address}` } } },
            clearWallet,
            unlockWallet: vi.fn(async () => clearWallet),
            hasCreditRequestValidationRights: vi.fn(async () => true),
            getAccounts: vi.fn(async () => [
                { type: 'Nant', getSymbol: async () => 'LEM' },
            ]),
        }
    }

    /**
     * Recipient bound to ``source`` whose split always is a single
     * collateralized transfer, on a backend whose comchain library
     * records the transfers it is asked to sign.
     */
    function makeRecipient (source: any) {
        const bcTransaction = {
            transferNant: vi.fn(async (..._args: any[]): Promise<string> => TX_HASH),
            transferCM: vi.fn(async (..._args: any[]): Promise<string> => TX_HASH),
            pledgeAccount: vi.fn(async (..._args: any[]): Promise<string> => TX_HASH),
        }
        const jsc3l = {
            bcTransaction,
            ajaxReq: {
                getMessageKey: vi.fn(async () => ({ public_message_key: 'dest-pub' })),
                getTransactionInfo: vi.fn(async () => ({
                    add1: 'dest', hash: TX_HASH, sent: 500, status: 0,
                    time: 0, addr_from: '0xaaaa', addr_to: '0xbbbb',
                    direction: 2, type: 'transfer',
                })),
            },
            memo: {
                getTxMemoCipheredData: vi.fn((senderPub: string) => ({ senderPub })),
            },
        }
        const backend = {
            internalId: 'comchain:Test', uri: 'comchain://Test', jsc3l, jsonData: {},
        }
        const recipient: any = new ComchainRecipient(
            { comchain: source, odoo: {} },
            backend,
            { odoo: { name: 'Bob' }, comchain: { address: 'bbbb' } },
        )
        recipient._prepareSplitting = vi.fn(async () => ({
            split: { cm: '0.00', nant: '5.00' },
            symbol: { nant: 'LEM' },
        }))
        return { recipient, bcTransaction, jsc3l }
    }

    async function prepareTransfer (recipient: any) {
        return recipient.prepareTransfer(
            '5.00', 'memo', 'memo', new AbortController().signal,
        )
    }

    describe('ComchainRecipient source wallet', () => {

        it('signs with the wallet the transfer was prepared for', async () => {
            const walletA = makeWallet('aaaa')
            const walletB = makeWallet('cccc')
            const { recipient, bcTransaction, jsc3l } = makeRecipient(walletA)

            const [transaction] = await prepareTransfer(recipient)
            recipient.backends.comchain = walletB
            await transaction.execute()

            expect(walletA.unlockWallet).toHaveBeenCalledTimes(1)
            expect(walletB.unlockWallet).not.toHaveBeenCalled()
            expect(bcTransaction.transferNant.mock.calls[0][0]).toBe(walletA.clearWallet)
            expect(jsc3l.memo.getTxMemoCipheredData.mock.calls[0][0]).toBe('pub-aaaa')
        })

        it('describes the paid wallet in the transaction it returns', async () => {
            const { recipient, jsc3l } = makeRecipient(makeWallet('aaaa'))
            // Bob has two wallets in this currency; the one paid is "Shop"
            recipient.jsonData.odoo = {
                public_name: 'Bob',
                monujo_backends: { 'comchain:Test': ['bbbb', 'dddd'] },
                wallet_labels: { 'comchain:Test': { bbbb: 'Shop' } },
            }
            jsc3l.ajaxReq.getTransactionInfo.mockResolvedValue({
                add1: 'dest', hash: TX_HASH, sent: 500, status: 0,
                time: 0, addr_from: '0xaaaa', addr_to: '0xbbbb',
                direction: 1, type: 'transfer',
            })

            const [transaction] = await prepareTransfer(recipient)
            const payment = await transaction.execute()

            expect(payment.related).toBe('Bob')
            expect(payment.relatedWalletLabel).toBe('Shop')
            expect(payment.relatedWalletHasSiblings).toBe(true)
        })

        it('refuses to pay the wallet it pays from', async () => {
            // The recipient is wallet ``bbbb``
            const { recipient } = makeRecipient(makeWallet('0xBBBB'))

            await expect(prepareTransfer(recipient)).rejects.toThrow(
                'can not be paid from itself',
            )
            expect(recipient._prepareSplitting).not.toHaveBeenCalled()
        })

        it('does not sign when the source wallet refuses to unlock', async () => {
            const source = makeWallet('aaaa')
            source.unlockWallet.mockRejectedValue(
                new Error('Unlocked key 0xcccc does not belong to wallet 0xaaaa'),
            )
            const { recipient, bcTransaction } = makeRecipient(source)

            const [transaction] = await prepareTransfer(recipient)

            await expect(transaction.execute()).rejects.toThrow(
                'does not belong to wallet',
            )
            expect(bcTransaction.transferNant).not.toHaveBeenCalled()
        })

        it('signs a pledge with the issuing wallet it was prepared for', async () => {
            const issuer = makeWallet('aaaa')
            const other = makeWallet('cccc')
            const { recipient, bcTransaction } = makeRecipient(issuer)

            const [pledge] = await recipient.preparePledge(5, 'memo')
            recipient.backends.comchain = other
            await pledge.execute()

            expect(other.unlockWallet).not.toHaveBeenCalled()
            expect(bcTransaction.pledgeAccount.mock.calls[0][0]).toBe(issuer.clearWallet)
        })

        it('refuses a pledge from a wallet that may not credit accounts', async () => {
            const issuer = makeWallet('aaaa')
            issuer.hasCreditRequestValidationRights.mockResolvedValue(false)
            const { recipient, bcTransaction } = makeRecipient(issuer)

            await expect(recipient.preparePledge(5, 'memo')).rejects.toMatchObject({
                name: 'PermissionDenied',
            })
            expect(issuer.unlockWallet).not.toHaveBeenCalled()
            expect(bcTransaction.pledgeAccount).not.toHaveBeenCalled()
        })
    })

    describe('ComchainRecipient transaction confirmation', () => {

        /** Execute ``transaction`` while time passes for ``ms``. */
        async function executeDuring (transaction: any, ms: number) {
            vi.useFakeTimers()
            try {
                const outcome = transaction.execute().then(
                    (result: any) => ({ result }),
                    (error: any) => ({ error }),
                )
                await vi.advanceTimersByTimeAsync(ms)
                return await outcome
            } finally {
                vi.useRealTimers()
            }
        }

        it('waits for a transaction the API does not know yet', async () => {
            const { recipient, jsc3l } = makeRecipient(makeWallet('aaaa'))
            const confirmed = await jsc3l.ajaxReq.getTransactionInfo()
            jsc3l.ajaxReq.getTransactionInfo
                .mockResolvedValueOnce({ transaction: {} } as any)
                .mockResolvedValueOnce({ transaction: {} } as any)
                .mockResolvedValue(confirmed)

            const [transaction] = await prepareTransfer(recipient)
            const { result, error }: any = await executeDuring(transaction, 2000)

            expect(error).toBeUndefined()
            expect(result.jsonData.comchain.hash).toBe(TX_HASH)
        })

        it('gives up on a transaction the chain accepted but never applied', async () => {
            const { recipient, jsc3l } = makeRecipient(makeWallet('aaaa'))
            jsc3l.ajaxReq.getTransactionInfo.mockResolvedValue(
                { transaction: { blockHash: '0x1' } } as any
            )

            const [pledge] = await recipient.preparePledge(5, 'memo')
            const { error }: any = await executeDuring(pledge, 61000)

            expect(error).toMatchObject({ name: 'PaymentConfirmationMissing' })
        })

        it('gives up after 10 seconds of failing requests', async () => {
            const { recipient, jsc3l } = makeRecipient(makeWallet('aaaa'))
            jsc3l.ajaxReq.getTransactionInfo.mockRejectedValue(new Error('down'))

            const [transaction] = await prepareTransfer(recipient)
            const { error }: any = await executeDuring(transaction, 10000)

            expect(error).toMatchObject({ name: 'PaymentConfirmationMissing' })
            expect(jsc3l.ajaxReq.getTransactionInfo).toHaveBeenCalledTimes(20)
        })
    })

    describe('ComchainRecipient wallet designation', () => {

        it('accepts its address with a 0x prefix and in any case', () => {
            const { recipient } = makeRecipient(makeWallet('aaaa'))

            expect(recipient.isWalletDesignatedBy('comchain:0xBBBB')).toBe(true)
            expect(recipient.isWalletDesignatedBy('comchain://Test/wallet/BBBB')).toBe(true)
        })

        it('refuses another address', () => {
            const { recipient } = makeRecipient(makeWallet('aaaa'))

            expect(recipient.isWalletDesignatedBy('comchain:cccc')).toBe(false)
        })
    })
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest

    describe('ComchainRecipient administration rights', () => {

        /**
         * Recipient bound to an administrator wallet without any right,
         * in a backend where another wallet of the user has them all.
         */
        function makeRecipient () {
            const source = {
                hasUserAccountValidationRights: vi.fn(async () => false),
                canSetPermissions: vi.fn(async () => false),
                lccApi: { $post: vi.fn(async () => true) },
                getCurrencyMgr: vi.fn(async () => ({
                    bcRead: { getAccountStatus: async () => 1 },
                })),
            }
            const backend = {
                hasUserAccountValidationRights: async () => true,
                userAccounts: { other: { active: true } },
            }
            const recipient = new ComchainRecipient(
                { comchain: source },
                backend,
                { comchain: { address: 'bbbb' }, odoo: { id: 1 } },
            )
            return { source, recipient }
        }

        it('does not borrow activation rights from another wallet', async () => {
            const { source, recipient } = makeRecipient()

            await expect(recipient.validateCreation()).rejects.toThrow('admin')
            expect(source.getCurrencyMgr).not.toHaveBeenCalled()
            await expect(recipient.discardCreateRequest()).rejects.toThrow(
                'cannot discard',
            )
            expect(source.lccApi.$post).not.toHaveBeenCalled()
        })

        it('discards a pending wallet through the selected wallet', async () => {
            const { source, recipient } = makeRecipient()
            source.hasUserAccountValidationRights.mockResolvedValue(true)

            await recipient.discardCreateRequest()

            expect(source.lccApi.$post).toHaveBeenCalledWith(
                '/wallet/bbbb/discard', null, 'wallet/0',
            )
        })

        it('does not offer edition based on the rights of another wallet', async () => {
            const { recipient } = makeRecipient()

            expect(await recipient.getAccountEditCapabilities()).toEqual({
                accountType: { editable: false, warnings: [] },
                limits: { editable: false },
                status: { editable: false },
            })
        })
    })
}
