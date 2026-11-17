import Jsc3lAbstract from '@com-chain/jsc3l'
import * as Jsc3lException from '@com-chain/jsc3l/build/exception'

import { t, e, walletLabel } from '@lokavaluto/lokapi'
import { mux } from '@lokavaluto/lokapi/build/generator'
import { makePasswordChecker } from '@lokavaluto/lokapi/build/backend/utils'
import { BackendAbstract } from '@lokavaluto/lokapi/build/backend'
import UserAccount from '@lokavaluto/lokapi/build/backend/odoo/userAccount'
import { parseUri } from '@lokavaluto/lokapi/build/uri'
import { e as httpRequestExc } from '@0k/types-request'

import { ComchainAccount } from './account'
import { ComchainRecipient } from './recipient'
import { ComchainTransaction, isReconversion } from './transaction'
import { ComchainCreditRequest } from './creditRequest'
import {
    intCents2strAmount,
    strAmount2intCents,
    normalizeAddress,
    isSameAddress,
} from './helpers'
import { ttlcache, singleton } from './cache'

interface IJsonDataWithAddress extends t.JsonData {
    address: string
}

export default abstract class ComchainBackendAbstract extends BackendAbstract {

    splitMemoSupport = true

    accountTypeToInt = {
        personal: 0,
        professional: 1,
        admin: 2,
        pledgeAdmin: 3,
        propertyAdmin: 4,
    }

    /**
     * Maps each account type to the permission required to set it.
     *
     * comchain-only
     *
     * This exists because the comchain smart contract represents
     * account capabilities as a single mutually-exclusive integer
     * type (e.g., a user cannot be both professional and admin).
     *
     * This mapping is temporary. Once the smart contract moves to
     * independent bit flags for each capability, permissions will
     * be settable independently and this mapping will no longer be
     * needed.
     */
    accountTypePermission: Record<string, string> = {
        personal: 'setProperty',
        professional: 'setProperty',
        admin: 'setAdmin',
        pledgeAdmin: 'setAdmin',
        propertyAdmin: 'setAdmin',
    }

    public getAccountTypeLabels (): string[] {
        return Object.keys(this.accountTypeToInt)
    }

    /**
     * Return the comchain smart contract version string
     *
     * Example: ``"2.0"`` or ``""``` for legacy contracts
     *
     */
    @singleton
    public async getContractVersion (): Promise<string> {
        const { currencyIdent } = parseUri(this.uri)
        const currencyMgr = await this.jsc3l.getCurrencyMgr(currencyIdent)
        return await currencyMgr.bcRead.getVersion()
    }

    @singleton
    get jsc3l () {
        const { httpRequest, persistentStore } = this
        class Jsc3l extends Jsc3lAbstract {
            persistentStore = persistentStore
            httpRequest = async (opts) => {
                if (opts.method === 'POST') {
                    opts.headers = opts.header || {}
                    opts.headers['Content-Type'] =
                        'application/x-www-form-urlencoded'
                }
                const data = await httpRequest(opts)
                try {
                    return JSON.parse(<string>data)
                } catch (e) {
                    return data
                }
            }
        }
        return new Jsc3l()
    }

    @singleton({key: (x) => x.args[1]})
    private getSubBackend (
        jsc3l: Jsc3lAbstract,
        jsonData: t.JsonData,
    ) {
        return new ComchainUserAccount(
            {
                comchain: jsc3l,
                ...this.backends,
            },
            this,
            jsonData
        )
    }

    public getCurrencyName () {
        if (Object.keys(this.userAccounts).length === 0) {
            throw new Error(
                'Current user has no account in comchain. Unsupported yet.'
            )
        }
        if (Object.keys(this.userAccounts).length > 1) {
            // We will need to select one of the source userAccount of the
            // current logged in user
            throw new Error(
                'Current user has more than one account in comchain. ' +
                    'Unsupported yet.'
            )
        }

        return this.userAccounts[0].getCurrencyName()
    }

    @singleton({key: (x) => x.instance.jsonData.accounts})
    public get userAccounts () {
        return Object.fromEntries(
            this.jsonData.accounts.map(
                (bankAccountData: IJsonDataWithAddress) => {
                    const comchainUserAccount = this.getSubBackend(
                        this.jsc3l,
                        bankAccountData
                    )
                    return [comchainUserAccount.internalId,
                            comchainUserAccount]
                }
            )
        )
    }

    async isUnconfigured() {
        const accounts = await this.getAccounts()
        return accounts.length === 0
    }

    public getUserAccountsFromWalletIdent (currencyIdent: string, walletIdent: string): ComchainUserAccount {
        return this.getSubBackend(this.jsc3l, {
            active: true,
            wallet: {
                address: `${walletIdent}`,
                server: { name: currencyIdent },
            },
        })
    }

    public async getAccounts (): Promise<any> {
        const backendBankAccounts = []
        for (const id in this.userAccounts) {
            const userAccount = this.userAccounts[id]
            const bankAccounts = await userAccount.getAccounts()
            bankAccounts.forEach((bankAccount: any) => {
                backendBankAccounts.push(bankAccount)
            })
        }
        return backendBankAccounts
    }

    /**
     * Return the user account of this backend recipients are paid from.
     *
     * An explicit ``fromUserAccount`` must designate an active user
     * account of this backend, and this backend's own instance of it
     * is returned. Without it, the user's only active account is
     * used.
     */
    private getSourceUserAccount (fromUserAccount?: UserAccount): ComchainUserAccount {
        const userAccounts = Object.values(this.userAccounts) as ComchainUserAccount[]
        if (userAccounts.length === 0) {
            throw new Error(
                'Current user has no account in comchain. Unsupported yet.'
            )
        }
        if (fromUserAccount) {
            const source = this.userAccounts[fromUserAccount.internalId] as ComchainUserAccount
            if (!source || (fromUserAccount as any).parent?.internalId !== this.internalId) {
                throw new Error(
                    `Source wallet ${fromUserAccount.internalId} is not a ` +
                        `wallet of the current user in ${this.internalId}`
                )
            }
            if (!source.active) {
                throw new e.InactiveAccount(
                    `Source wallet ${source.internalId} is not active`
                )
            }
            return source
        }
        const activeUserAccounts = userAccounts.filter((u) => u.active)
        if (activeUserAccounts.length === 1) {
            return activeUserAccounts[0]
        }
        throw new Error(
            `Current user has ${activeUserAccounts.length} active accounts ` +
                'in comchain: the source wallet must be specified.'
        )
    }

    public makeRecipients (
        jsonData: t.JsonData,
        fromUserAccount?: UserAccount,
    ): t.IRecipient[] {
        // The source is checked on every call, cached recipients
        // included, as wallets can change state between calls.
        return this.makeRecipientsFrom(
            jsonData, this.getSourceUserAccount(fromUserAccount),
        )
    }

    @singleton({
        key: ({ args: [jsonData, source] }) => [
            jsonData, source.internalId, source.jsonData,
        ],
    })
    private makeRecipientsFrom (
        jsonData: t.JsonData,
        source: ComchainUserAccount,
    ): t.IRecipient[] {
        const recipients = []
        if (Object.keys(jsonData.monujo_backends).length === 0) {
            throw new Error(
                'Target recipient has no account in comchain.'
            )
        }
        jsonData.monujo_backends[this.internalId].forEach((address: string) => {
            recipients.push(
                new ComchainRecipient(
                    {
                        comchain: source,
                        ...this.backends,
                    },
                    this,
                    {
                        odoo: jsonData,
                        comchain: { address },
                    }
                )
            )
        })
        return recipients
    }

    public makeCreditRequest (
        jsonData: t.JsonData, issuer?: UserAccount,
    ): Promise<t.ICreditRequest> {
        const source = this.getSourceUserAccount(issuer)
        if (jsonData.monujo_backend[0] !== this.internalId) {
            throw new e.PermissionDenied('Credit request belongs to another currency')
        }
        return source.makeCreditRequest(jsonData)
    }

    public async * getTransactions (opts: any): AsyncGenerator {
        yield * ComchainTransaction.mux(
            Object.values(this.userAccounts).map((u: ComchainUserAccount) =>
                u.getTransactions(opts)
            ),
            opts?.order || ['-date']
        )
    }

    isPasswordStrongEnoughSync = makePasswordChecker([
        'tooShort:8',
        'noUpperCase',
        'noLowerCase',
        'noDigit',
        // "noSymbol",
    ])

    public async isPasswordStrongEnough (
        password: string
    ): Promise<Array<string>> {
        return this.isPasswordStrongEnoughSync(password)
    }

    private async _registerWallet (
        cipheredWallet: t.JsonData,
        messageKey: string,
        active: boolean,
        label?: string,
    ) {

        let res
        try {
            res = await this.backends.odoo.$post('/comchain/register', {
                address: cipheredWallet.address,
                wallet: JSON.stringify(cipheredWallet),
                message_key: messageKey,
                active,
                ...(label !== undefined && { label }),
            })
        } catch (err) {
            // e.g. a name already used by another wallet of the person
            const reason = walletLabel.walletLabelErrorFromResponse(err)
            if (reason) throw new e.InvalidWalletLabel(reason, err.data)
            throw err
        }
        if (res.error) {
            console.error(`Failed to create user account: ${res.error}`)
            if (res.error === 'account already exists') {
                throw new e.UserAccountAlreadyExists(res.error)
            }
            const walletCurrency = (cipheredWallet as any)?.server?.name
            if (walletCurrency && res.error.includes(walletCurrency) && res.error.includes('not found')) {
                throw new e.CurrencyNotAvailable(walletCurrency, res.error)
            }
            throw new Error(res.error)
        }
        if (typeof cipheredWallet.address !== 'string') {
            throw new Error("Unexpected type for 'address' in ciphered wallet")
        }
        return this.getSubBackend(this.jsc3l, {
            active,
            address: cipheredWallet.address,
            wallet: cipheredWallet,
            message_key: messageKey,
            ...(label !== undefined && { label }),
        })
    }

    public async registerWallet (cipheredWallet): Promise<ComchainUserAccount> {
        const { currencyIdent: backendCurrency } = parseUri(this.uri)
        const walletCurrency = (cipheredWallet as any)?.server?.name
        if (walletCurrency && walletCurrency !== backendCurrency) {
            throw new e.CurrencyMismatch(walletCurrency)
        }
        const currencyMgr = await this.jsc3l.getCurrencyMgr(backendCurrency)
        const userAccount = this.getSubBackend(this.jsc3l, {
            active: false,
            address: cipheredWallet.address,
            wallet: cipheredWallet,
            message_key: null,
        })

        const wallet = await userAccount.unlockWallet()
        await wallet.ensureWalletMessageKey()
        const active = await userAccount.isActiveAccount()
        const messageKey = wallet.messageKeysFromWallet()
        return await this._registerWallet(cipheredWallet, messageKey, active)
    }

    public async createUserAccount ({
        password,
        label,
    }: { password: string, label?: string }): Promise<ComchainUserAccount> {
        // Check the name before generating keys; Odoo checks it again,
        // with the uniqueness among the person's wallets.
        if (label !== undefined) {
            const reason = walletLabel.checkWalletLabelFormat(label)
            if (reason) throw new e.InvalidWalletLabel(reason)
            label = walletLabel.normalizeWalletLabel(label)
        }
        const { currencyIdent } = parseUri(this.uri)
        const currencyMgr = await this.jsc3l.getCurrencyMgr(currencyIdent)
        const wallet = await currencyMgr.wallet.createWallet()
        const cipheredWallet = wallet.encryptWallet(password)
        const messageKey = wallet.messageKeysFromWallet()

        return await this._registerWallet(cipheredWallet, messageKey, false, label)

    }

    @ttlcache({ttl: 300})
    public get technicalAccountAddrs () {

        // Administrative backend's safe wallet

        const technicalAccounts = []
        const safeWalletRecipient = this.jsonData?.safe_wallet_recipient
        if (safeWalletRecipient) {
            const safeWalletAddrs = safeWalletRecipient.monujo_backends[this.internalId]
            for (const safeWalletAddr of safeWalletAddrs) {
                technicalAccounts.push('0x' + safeWalletAddr.toLowerCase())
            }
        }

        // Currency configuration's technical accounts

        const technicalAccountAddrs = (this.jsc3l.customization.cfg.server.technicalAccounts || [])
                                          .map((a: string) => a.toLowerCase())
        for (const technicalAccountAddr of technicalAccountAddrs) {
            if (technicalAccounts.includes(technicalAccountAddr)) continue
            technicalAccounts.push(technicalAccountAddr)
        }
        return technicalAccounts
    }
}


export class ComchainUserAccount extends UserAccount {

    address: string

    constructor (backends, parent, jsonData) {
        super(backends, parent, jsonData)
        this.address = jsonData.wallet.address
    }

    public get active () {
        return this.jsonData.active
    }

    public get status () {
        return this.jsonData.status
    }

    public async getSymbol () {
        const currencyMgr = await this.getCurrencyMgr()
        let currencies = currencyMgr.customization.getCurrencies()
        return currencies.CUR
    }

    public async getCurrencyName () {
        const currencyMgr = await this.getCurrencyMgr()
        let currencies = currencyMgr.customization.getCurrencies()
        return currencies.CUR_global
    }

    _errorsCache = new Map<Error, Error>
    @singleton
    private async getCurrencyMgr () {
        try {
            // This will trigger the discovery of master servers and load
            // the server conf of the currency.
            return await this.backends.comchain.getCurrencyMgr(
                this.jsonData.wallet.server.name
            )
        } catch(err: any) {
            if (err instanceof Jsc3lException.NoEndpointAvailable) {
                if (!this._errorsCache.has(err)) {
                    this._errorsCache.set(
                        err,
                        new e.BackendUnavailableTransient(
                            "Comchain backend is unavailable due to lack of available endpoint"
                        )
                    )
                }
                throw this._errorsCache.get(err)
            }
            throw err
        }
    }


    /**
     * getBalance on the User Account sums all the balances of user
     * accounts
     */
    public async getBalance (blockNb: string | number = 'pending'): Promise<string> {
        const bankAccounts = await this.getAccounts()
        const balances = await Promise.all(
            bankAccounts.map((bankAccount: any) => bankAccount.getBalance(blockNb))
        )
        return intCents2strAmount(balances
                .map((a: string) => strAmount2intCents(a))
            .reduce((s: bigint, a: bigint) => s + a, 0n)
        )
    }


    /**
     * getPendingTopUp on the User Account gets pending top ups in the
     * only creditable bank account
     */
    public async getPendingTopUp (): Promise<Array<any>> {
        const bankAccounts = await this.getAccounts()
        const creditableAccounts = bankAccounts.filter(
            (bankAccount) => bankAccount.creditable
        )
        if (creditableAccounts.length > 1) {
            throw new Error(
                'Unsupported retrieval of pending top ups on multiple ' +
                    'creditable sub-accounts'
            )
        }
        if (creditableAccounts.length === 0) {
            return []
        }
        return await creditableAccounts[0].getPendingTopUp()
    }

    @ttlcache({ttl: 5})
    public async getType () {
        const currencyMgr = await this.getCurrencyMgr()
        return await currencyMgr.bcRead.getAccountType(this.address)
    }

    /**
     * Return administrative backend's stored copy of the
     * comchain-specific wallet state (account type, status, credit
     * limits).
     *
     * comchain-only
     *
     * Prefetched in ``backend_credentials`` — no HTTP call.
     * Compare with blockchain values to detect desync.
     *
     * ``accountType`` is converted from Odoo's integer to the
     * string label used on the JS side.
     */
    get comchainMirroredState (): {
        accountType: string,
        status: boolean,
        lowLimit: number,
        highLimit: number,
    } {
        const raw = this.jsonData.comchain
        const accountTypeInt = raw.accountType
        let accountType: string | undefined
        for (const [label, value] of Object.entries(this.parent.accountTypeToInt)) {
            if (value === accountTypeInt) {
                accountType = label
                break
            }
        }
        if (accountType === undefined) {
            throw new Error(`Unknown account type value: ${accountTypeInt}`)
        }
        return {
            accountType,
            status: raw.status === "active",
            lowLimit: raw.lowLimit,
            highLimit: raw.highLimit,
        }
    }

    public async getTypeLabel (): Promise<string> {
        const accountType = await this.getType()
        for (const [label, value] of Object.entries(this.parent.accountTypeToInt)) {
            if (value === accountType) {
                return label
            }
        }
        throw new Error(`Unknown account type value: ${accountType}`)
    }


    /**
     * Returns account type labels that this user account is allowed
     * to set, based on its own permissions.
     *
     * comchain-only
     *
     * This is a temporary measure tied to the legacy single-integer
     * account type system in the comchain smart contract. When the
     * contract moves to independent bit flags, each capability
     * will be settable independently and this method will become
     * unnecessary.
     */
    public async getEditableAccountTypeLabels (): Promise<string[]> {
        const version = await this.parent.getContractVersion()
        const perms = new Set(
            this.jsonData.auth_context?.comchain_perms || []
        )
        const permissions = {
            setAdmin: perms.has("set_admin"),
            setProperty: perms.has("set_property"),
        }
        /**
         * Account types that only exist on v2.0+ contracts.
         * The old contract only supports: personal, professional, admin.
         */
        const v2AccountTypes = ['pledgeAdmin', 'propertyAdmin']
        return this.parent.getAccountTypeLabels().filter((type: string) => {
            if (!version && v2AccountTypes.includes(type)) return false
            const requiredPermission = this.parent.accountTypePermission[type]
            if (!requiredPermission) return true
            return permissions[requiredPermission]
        })
    }


    @ttlcache({ttl: 5})
    private async getStatus () {
        const currencyMgr = await this.getCurrencyMgr()
        return await currencyMgr.bcRead.getAccountStatus(this.address)
    }


    public async hasUserAccountValidationRightsForFinancialBackend () {
        let accountType = await this.getType()
        return accountType == 2 || accountType == 4
    }


    public async hasCreditRequestValidationRightsForFinancialBackend () {
        let accountType = await this.getType()
        return accountType == 2 || accountType == 3
    }


    public async canSetPermissionsForFinancialBackend () {
        let accountType = await this.getType()
        return accountType == 2 || accountType == 4
    }

    @ttlcache({ttl: 5})
    public async isBusinessForFinanceBackend () {
        return (await this.getType()) == 1
    }

    public async isActiveAccount () {
        return (await this.getStatus()) == 1
    }

    public async requiresUnlock () {
        return true
    }

    /**
     * Use `requestLocalPassword` that is provided by the GUI to
     * return the decrypted wallet. You can override this global setting
     * by providing an async function as first argument.
     *
     * The decrypted key must be the key of this wallet, so that
     * nothing is ever signed by another one.
     */
    public async unlockWallet (requestCredentialsFromUserFn?: any) {
        let [_password, wallet] = await this._unlockWallet(
            requestCredentialsFromUserFn
        )
        if (!isSameAddress(wallet.getAddressString(), this.address)) {
            throw new Error(
                `Unlocked key 0x${normalizeAddress(wallet.getAddressString())} ` +
                    `does not belong to wallet 0x${normalizeAddress(this.address)}`
            )
        }
        return wallet
    }

    /**
     * Use `requestLocalPassword` that is provided by the GUI to
     * return the decrypted wallet. You can override this global setting
     * by providing an async function as first argument.
     */
    public async requestCredentials (requestCredentialsFromUserFn?: any) {
        let [password, _wallet] = await this._unlockWallet(
            requestCredentialsFromUserFn
        )
        return password
    }

    /**
     * Use `requestLocalPassword` that is provided by the GUI to
     * return the decrypted wallet. You can override this global setting
     * by providing an async function as first argument.
     */
    private async _unlockWallet (requestCredentialsFromUserFn?: any) {
        let password
        let state = 'firstTry'
        requestCredentialsFromUserFn =
            requestCredentialsFromUserFn || this.parent.requestLocalPassword
        // The wallet of the comchain library is only usable once a
        // server endpoint was acquired, which ``getCurrencyMgr()``
        // does on first call. Nothing else is guaranteed to have
        // done it yet (no balance may have been loaded).
        const { wallet } = await this.getCurrencyMgr()
        while (true) {
            password = await requestCredentialsFromUserFn(state, this)
            try {
                return [
                    password,
                    wallet.getWalletFromPrivKeyFile(
                        JSON.stringify(this.jsonData.wallet),
                        password
                    ),
                ]
            } catch (e) {
                state = 'failedUnlock'
                console.log('Failed to unlock wallet', e)
            }
        }
    }


    /**
     * In the current implementation, a user is identified by its wallet, and as
     * such, it is also having only one account.
     *
     */
    @ttlcache({ttl: 3})
    async getAccountsByAddress (address: string) {

        const accounts = []
        const currencyMgr = await this.getCurrencyMgr()
        if (currencyMgr.customization.hasNant()) {
            accounts.push(
                await this.getAccount('Nant', address)
            )
        }
        if (currencyMgr.customization.hasCM()) {
            accounts.push(
                await this.getAccount('Cm', address)
            )
        }
        return accounts
    }

    async getAccounts () {
        return await this.getAccountsByAddress(this.jsonData.address)
    }

    @singleton
    private async getAccount(comchainType: 'Cm' | 'Nant', address: string) {
        const currencyMgr = await this.getCurrencyMgr()
        return new ComchainAccount(
            { comchain: currencyMgr, ...this.backends },
            this,
            {
                address,
                comchain: { type: comchainType },
            }
        )
    }

    get internalId () {
        return `comchain:${this.address}`
    }

    get ident () {
        return this.address
    }

    public async refresh (caller?: UserAccount): Promise<void> {
        await super.refresh(caller)
        ;(this as any).clearCaches()
    }

    public async * getTransactions (opts: any): AsyncGenerator {
        if (!opts?.showTxListForDisabledAccount && !this.active) return

        let dateBoundaries = false
        switch (
            [opts?.dateBegin, opts?.dateEnd]
                .map((x) => (x ? '1' : '0'))
                .join('')
        ) {
            case '10':
            case '01':
                throw new Error('Unsupported partial date boundaries')
            case '11':
                dateBoundaries = true
                break
        }

        const backend = this.parent
        const currencyMgr = await this.getCurrencyMgr()
        const myCurrency = this.jsonData.wallet.server.name
        const currencyListMap = await this.backends.comchain.connection.getCurrencyList()
        // contractToCurrency: "0xABC..." -> "Lokacoin"
        const contractToCurrency: Record<string, string> = {}
        for (const [contract, name] of Object.entries(currencyListMap)) {
            contractToCurrency[contract.toLowerCase()] = name as string
        }
        const knownCurrencies = new Set(Object.values(currencyListMap))

        const addressResolve = {}
        const reconversionStatusResolve = {}
        const limit = 30
        let offset = 0
        while (true) {
            let transactionsData = await (dateBoundaries
                ? currencyMgr.ajaxReq.getExportTransList(
                      `0x${this.address}`,
                      Math.round(opts.dateBegin.getTime() / 1000),
                      Math.round(opts.dateEnd.getTime() / 1000)
                  )
                : currencyMgr.ajaxReq.getTransList(
                      `0x${this.address}`,
                      limit,
                      offset
                  ))

            // Resolve null currencies by looking up the transactions
            // on chain to get contract addresses, then match against
            // the known currency list (batched, like contact resolution).
            const unresolvedHashes = transactionsData
                .filter((tx: any) => !tx.currency)
                .map((tx: any) => tx.hash)
                .filter(
                    (h: string, idx: number, self: string[]) =>
                        self.indexOf(h) === idx
                )
            if (unresolvedHashes.length > 0) {
                const hashToCurrency: Record<string, string> = {}
                const results = await Promise.all(
                    unresolvedHashes.map((hash: string) =>
                        currencyMgr.ajaxReq
                            .getTransactionInfo(hash)
                            .catch(() => null)
                    )
                )
                for (let i = 0; i < unresolvedHashes.length; i++) {
                    const contractAddr =
                        results[i]?.transaction?.to?.toLowerCase()
                    if (contractAddr && contractToCurrency[contractAddr]) {
                        hashToCurrency[unresolvedHashes[i]] =
                            contractToCurrency[contractAddr]
                    }
                }
                for (const tx of transactionsData) {
                    if (!tx.currency && hashToCurrency[tx.hash]) {
                        tx.currency = hashToCurrency[tx.hash]
                    }
                }
            }

            // Filter transactions by currency:
            // - tx.currency matches ours: keep
            // - tx.currency is another known currency: skip
            // - tx.currency is null (still unresolved) or unknown: keep but flag
            transactionsData = transactionsData.filter((tx: any) => {
                if (tx.currency === myCurrency) return true
                if (tx.currency && knownCurrencies.has(tx.currency)) return false
                return true  // still null or unknown: keep (will be flagged)
            })

            const uniqueAddresses = transactionsData
                .map((t: any) => t[t.direction === 2 ? 'addr_from' : 'addr_to'])
                .filter(
                    (t: any, idx: number, self) =>
                        self.indexOf(t) === idx &&
                        typeof addressResolve[t] === 'undefined' &&
                        t !== 'Admin'
                )
                .map((t: any) => t.substring(2))
            if (uniqueAddresses.length > 0) {
                const contacts = await this.backends.odoo.$post(
                    '/comchain/contact',
                    {
                        addresses: uniqueAddresses,
                    }
                )
                for (const k in contacts) {
                    addressResolve[k] = contacts[k]
                }
            }
            const uniqueReconversionAddresses = transactionsData
                .filter((txData: any) => isReconversion(txData, backend))
                .map((txData:any) => `${backend.uri}/tx/${txData.hash}`)
                .filter((txId: any, idx, self) => self.indexOf(txId) === idx &&
                    typeof reconversionStatusResolve[txId] === 'undefined')

            if (uniqueReconversionAddresses.length > 0) {
                let reconversions
                try {
                    reconversions = await this.backends.odoo.$post(
                        '/partner/reconversions',
                        {
                            transactions: uniqueReconversionAddresses,
                        }
                    )
                } catch (err) {
                    if (err instanceof httpRequestExc.HttpError && err.code === 404) {
                        // Remain compatible if API point doesn't exist
                        reconversions = {}
                    } else {
                        throw err
                    }
                }
                for (const t in reconversions) {
                    reconversionStatusResolve[t] = reconversions[t]
                }
            }
            for (let idx = 0; idx < transactionsData.length; idx++) {
                const transactionData = transactionsData[idx]
                const isUnknownCurrency =
                    transactionData.currency !== myCurrency
                if (transactionData.addr_to === `0x${this.address}`) {
                    yield new ComchainTransaction(
                        {
                            ...this.backends,
                            ...{ comchain: currencyMgr },
                        },
                        this,
                        {
                            comchain: Object.assign({}, transactionData, {
                                amount: transactionData.recieved,
                                isUnknownCurrency,
                            }),
                            odoo: {addressResolve, reconversionStatusResolve}
                        }
                    )
                }
                if (transactionData.addr_from === `0x${this.address}`) {
                    yield new ComchainTransaction(
                        {
                            ...this.backends,
                            ...{ comchain: currencyMgr },
                        },
                        this,
                        {
                            comchain: Object.assign({}, transactionData, {
                                amount: -transactionData.sent,
                                isUnknownCurrency,
                            }),
                            odoo: {addressResolve, reconversionStatusResolve}
                        }
                    )
                }
            }
            if (dateBoundaries) break
            if (transactionsData.length < limit) {
                return
            }
            offset += limit
        }
    }

    public async makeCreditRequest (
        jsonData: t.JsonData
    ): Promise<t.ICreditRequest> {
        const currencyMgr = await this.getCurrencyMgr()
        return new ComchainCreditRequest(
            {
                comchain: currencyMgr,
                ...this.backends,
            },
            this,
            {
                odoo: jsonData,
                comchain: { address: jsonData.monujo_backend[1] },
            }
        )
    }


    @ttlcache({ttl: 15})
    private async _getNantBalance (addr: string): Promise<number> {
        const currencyMgr = await this.getCurrencyMgr()
        return currencyMgr.bcRead.getNantBalance(addr)
    }

    @ttlcache({ttl: 86400})
    private async _getArchivedNantBalance (addr: string): Promise<number> {
        const currencyMgr = await this.getCurrencyMgr()
        return currencyMgr.bcRead.getNantBalance(addr)
    }

    @ttlcache({ttl: 3})
    public async getCurrencySupply () {
        const currencyMgr = await this.getCurrencyMgr()

        const [totalSupply, archivedAddresses] = await Promise.all([
            currencyMgr.bcRead.getCurrencySupply(),
            this.lccApi.$get('/wallet/archived', null, 'wallet/0'),
        ])

        // remove any technicalAccountAddrs from archivedAddresses
        const cleanedArchivedAddresses = archivedAddresses.map((a: string) => a.toLowerCase())
            .filter((a: string) => !this.parent.technicalAccountAddrs.includes(a))

        const [technicalBalances, archivedBalances] = await Promise.all([
            Promise.all(
                this.parent.technicalAccountAddrs.map(
                    (addr: string) => this._getNantBalance(addr)
                )
            ),
            Promise.all(
                cleanedArchivedAddresses.map(
                    (addr: string) => this._getArchivedNantBalance(addr)
                )
            ),
        ])

        const excludedCents = [...technicalBalances, ...archivedBalances]
            .map((a: string) => strAmount2intCents(a))
            .reduce((s: bigint, a: bigint) => s + a, 0n)
        return intCents2strAmount(strAmount2intCents(totalSupply) - excludedCents)
    }
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { it, expect, describe, vi } = import.meta.vitest

    /**
     * Build a minimal ComchainUserAccount-shaped object with a
     * mocked ``backends.comchain.getCurrencyMgr``.
     */
    function makeAccount (backendGetCurrencyMgr: (...args: any[]) => any) {
        return {
            backends: {
                comchain: {
                    getCurrencyMgr: backendGetCurrencyMgr,
                },
            },
            jsonData: { wallet: { server: { name: 'test-server' } } },
            _currencyMgrPromise: null as any,
            _errorsCache: new Map<Error, Error>(),
            getCurrencyMgr: ComchainUserAccount.prototype['getCurrencyMgr'],
        }
    }

    describe('ComchainUserAccount.getCurrencyMgr', () => {

        it('should cache the promise before resolution', async () => {
            let resolve: (v: any) => void
            const pending = new Promise(r => { resolve = r })
            const mock = vi.fn(() => pending)
            const account = makeAccount(mock)

            const p1 = account.getCurrencyMgr()
            const p2 = account.getCurrencyMgr()

            expect(mock).toHaveBeenCalledTimes(1)
            const fakeMgr = { fake: 'currencyMgr' }
            resolve!(fakeMgr)
            expect(await p1).toBe(fakeMgr)
            expect(await p2).toBe(fakeMgr)
        })

        it('should cache the promise after resolution', async () => {
            const fakeMgr = { fake: 'currencyMgr' }
            const mock = vi.fn(() => Promise.resolve(fakeMgr))
            const account = makeAccount(mock)

            const r1 = await account.getCurrencyMgr()
            const r2 = await account.getCurrencyMgr()

            expect(mock).toHaveBeenCalledTimes(1)
            expect(r1).toBe(fakeMgr)
            expect(r2).toBe(fakeMgr)
        })

        it('should allow retry after rejection', async () => {
            const fakeMgr = { fake: 'currencyMgr' }
            const mock = vi.fn()
                .mockRejectedValueOnce(new Error('network failure'))
                .mockResolvedValueOnce(fakeMgr)
            const account = makeAccount(mock)

            await expect(account.getCurrencyMgr()).rejects.toThrow('network failure')
            const result = await account.getCurrencyMgr()

            expect(mock).toHaveBeenCalledTimes(2)
            expect(result).toBe(fakeMgr)
        })

        it('should wrap NoEndpointAvailable into BackendUnavailableTransient', async () => {
            const noEndpoint = new Jsc3lException.NoEndpointAvailable('no server')
            const mock = vi.fn(() => Promise.reject(noEndpoint))
            const account = makeAccount(mock)

            await expect(account.getCurrencyMgr()).rejects.toBeInstanceOf(
                e.BackendUnavailableTransient
            )
        })

        it('should return identical error objects for the same NoEndpointAvailable instance', async () => {
            const noEndpoint = new Jsc3lException.NoEndpointAvailable('no server')
            const mock = vi.fn(() => Promise.reject(noEndpoint))
            const account = makeAccount(mock)

            const err1 = await account.getCurrencyMgr().catch((e: Error) => e)
            const err2 = await account.getCurrencyMgr().catch((e: Error) => e)

            expect(err1).toBe(err2)
        })

        it('should return different error objects for different NoEndpointAvailable instances', async () => {
            const noEndpoint1 = new Jsc3lException.NoEndpointAvailable('server A')
            const noEndpoint2 = new Jsc3lException.NoEndpointAvailable('server B')
            const mock = vi.fn()
                .mockRejectedValueOnce(noEndpoint1)
                .mockRejectedValueOnce(noEndpoint2)
            const account = makeAccount(mock)

            const err1 = await account.getCurrencyMgr().catch((e: Error) => e)
            const err2 = await account.getCurrencyMgr().catch((e: Error) => e)

            expect(err1).not.toBe(err2)
            expect(err1).toBeInstanceOf(e.BackendUnavailableTransient)
            expect(err2).toBeInstanceOf(e.BackendUnavailableTransient)
        })

        it('should pass server name to backend getCurrencyMgr', async () => {
            const mock = vi.fn(() => Promise.resolve({ fake: 'mgr' }))
            const account = makeAccount(mock)

            await account.getCurrencyMgr()

            expect(mock).toHaveBeenCalledWith('test-server')
        })
    })

    /**
     * Build a ComchainUserAccount-shaped object whose comchain
     * library mimics jsc3l: its ``wallet`` is only reachable once an
     * endpoint was acquired, which ``getCurrencyMgr()`` does. The key
     * it decrypts has address ``unlockedAddress``.
     */
    function makeAccountWithoutServer (unlockedAddress: string = '0xaaaa') {
        const clearWallet = { getAddressString: () => unlockedAddress }
        const wallet = {
            getWalletFromPrivKeyFile: vi.fn((_json: string, pwd: string) => {
                if (pwd !== 'good') {
                    throw new Error('Key derivation failed')
                }
                return clearWallet
            }),
        }
        const comchain: any = {
            connection: { endpoint: null as string | null },
            get wallet () {
                if (!this.connection.endpoint) {
                    throw new Error('An endpoint need to have been acquired.')
                }
                return wallet
            },
            getCurrencyMgr: vi.fn(async () => {
                comchain.connection.endpoint = 'https://node.example.com/'
                return { wallet }
            }),
        }
        return {
            clearWallet,
            address: 'aaaa',
            backends: { comchain },
            jsonData: { wallet: { server: { name: 'test-server' } } },
            _errorsCache: new Map<Error, Error>(),
            getCurrencyMgr: ComchainUserAccount.prototype['getCurrencyMgr'],
            _unlockWallet: ComchainUserAccount.prototype['_unlockWallet'],
            requestCredentials: ComchainUserAccount.prototype.requestCredentials,
            unlockWallet: ComchainUserAccount.prototype.unlockWallet,
        }
    }

    describe('ComchainUserAccount wallet unlock', () => {

        it('should accept the right password before any endpoint was acquired', async () => {
            const account = makeAccountWithoutServer()
            const askPassword = vi.fn()
                .mockResolvedValueOnce('good')
                .mockRejectedValue(new Error('password asked again'))

            expect(await account.requestCredentials(askPassword)).toBe('good')
            expect(askPassword).toHaveBeenCalledTimes(1)
        })

        it('should return the decrypted wallet before any endpoint was acquired', async () => {
            const account = makeAccountWithoutServer()
            const askPassword = vi.fn()
                .mockResolvedValueOnce('good')
                .mockRejectedValue(new Error('password asked again'))

            expect(await account.unlockWallet(askPassword)).toBe(
                account.clearWallet
            )
        })

        it('should refuse a decrypted key that is not the key of the wallet', async () => {
            const account = makeAccountWithoutServer('0xcccc')

            await expect(account.unlockWallet(async () => 'good')).rejects.toThrow(
                'Unlocked key 0xcccc does not belong to wallet 0xaaaa'
            )
        })

        it('should accept its key whatever the case and the 0x prefix', async () => {
            const account = makeAccountWithoutServer('0xAAAA')

            expect(await account.unlockWallet(async () => 'good')).toBe(
                account.clearWallet
            )
        })

        it('should ask again, flagging the failure, on a wrong password', async () => {
            const account = makeAccountWithoutServer()
            const askPassword = vi.fn()
                .mockResolvedValueOnce('bad')
                .mockResolvedValueOnce('good')

            expect(await account.requestCredentials(askPassword)).toBe('good')
            expect(askPassword.mock.calls.map((c: any[]) => c[0]))
                .toEqual(['firstTry', 'failedUnlock'])
        })
    })
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest

    /**
     * Backend ``comchain:Test`` whose current user has the given
     * wallets, keyed like ``userAccounts`` by internal id.
     */
    function makeBackend (wallets: { address: string, active: boolean }[]) {
        const backend: any = Object.create(ComchainBackendAbstract.prototype)
        let userAccounts: any
        // Like a refresh of the user's accounts, gives the backend new
        // user account instances.
        const setWallets = (newWallets: { address: string, active: boolean }[]) => {
            userAccounts = Object.fromEntries(newWallets.map(({ address, active }) => [
                `comchain:${address}`,
                {
                    internalId: `comchain:${address}`,
                    address,
                    jsonData: { wallet: { address }, active },
                    get active () { return this.jsonData.active },
                    parent: backend,
                },
            ]))
            return userAccounts
        }
        setWallets(wallets)
        Object.defineProperty(backend, 'internalId', { value: 'comchain:Test' })
        Object.defineProperty(backend, 'userAccounts', { get: () => userAccounts })
        backend.backends = { odoo: {} }
        return { backend, userAccounts, setWallets }
    }

    function partner (destinations = ['dddd']) {
        return { name: 'Bob', monujo_backends: { 'comchain:Test': destinations } }
    }

    describe('ComchainBackend.makeRecipients source wallet', () => {

        it('binds recipients to the explicit source wallet', () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: true },
            ])

            const recipients = backend.makeRecipients(
                partner(['dddd', 'eeee']), userAccounts['comchain:bbbb'],
            )

            expect(recipients.map((r: any) => r.fromUserAccount)).toEqual([
                userAccounts['comchain:bbbb'], userAccounts['comchain:bbbb'],
            ])
        })

        it("uses this backend's instance of an explicit source wallet", () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: true },
            ])
            const copy = { internalId: 'comchain:bbbb', active: true, parent: backend }

            const [recipient] = backend.makeRecipients(partner(), copy)

            expect(recipient.fromUserAccount).toBe(userAccounts['comchain:bbbb'])
        })

        it('refuses an inactive explicit source wallet', () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: false },
            ])

            expect(() => backend.makeRecipients(
                partner(), userAccounts['comchain:bbbb'],
            )).toThrow(e.InactiveAccount)
        })

        it('refuses an explicit source wallet the user does not have', () => {
            const { backend } = makeBackend([{ address: 'aaaa', active: true }])
            const unknown = { internalId: 'comchain:cccc', active: true, parent: backend }

            expect(() => backend.makeRecipients(partner(), unknown)).toThrow(
                'is not a wallet of the current user',
            )
        })

        it('refuses an explicit source wallet of another currency', () => {
            const { backend } = makeBackend([{ address: 'aaaa', active: true }])
            const other = {
                internalId: 'comchain:aaaa', active: true,
                parent: { internalId: 'comchain:Other' },
            }

            expect(() => backend.makeRecipients(partner(), other)).toThrow(
                'is not a wallet of the current user',
            )
        })

        it('uses the only active wallet when no source is given', () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: false },
                { address: 'bbbb', active: true },
            ])

            const [recipient] = backend.makeRecipients(partner())

            expect(recipient.fromUserAccount).toBe(userAccounts['comchain:bbbb'])
        })

        it("refuses the user's only wallet when it is inactive", () => {
            const { backend } = makeBackend([{ address: 'aaaa', active: false }])

            expect(() => backend.makeRecipients(partner())).toThrow(
                'the source wallet must be specified',
            )
        })

        it('refuses to choose between several active wallets', () => {
            const { backend } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: true },
            ])

            expect(() => backend.makeRecipients(partner())).toThrow(
                'the source wallet must be specified',
            )
        })

        it('caches recipients per source wallet', () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: true },
            ])
            const data = partner()

            const fromA = backend.makeRecipients(data, userAccounts['comchain:aaaa'])
            const fromB = backend.makeRecipients(data, userAccounts['comchain:bbbb'])

            expect(backend.makeRecipients(data, userAccounts['comchain:aaaa'])).toBe(fromA)
            expect(fromB).not.toBe(fromA)
            expect(fromB[0].fromUserAccount).toBe(userAccounts['comchain:bbbb'])
        })

        it('sets a favorite on one wallet of a recipient with several', async () => {
            const { backend, userAccounts } = makeBackend([{ address: 'aaaa', active: true }])
            const $post = vi.fn(async () => ({}))
            userAccounts['comchain:aaaa'].lccApi = { $post }
            const data = { ...partner(['dddd', 'eeee']), wallet_favorites: {} }

            const [first, second] = backend.makeRecipients(data, userAccounts['comchain:aaaa'])
            await first.toggleFavorite()

            expect($post).toHaveBeenCalledWith('/wallet/dddd/favorite/set', null, 'wallet/0')
            expect([first.is_favorite, second.is_favorite]).toEqual([true, false])
            expect(data.wallet_favorites).toEqual({ 'comchain:Test': ['dddd'] })
        })

        it('refuses an explicit source of another currency after a cached call', () => {
            const { backend, userAccounts } = makeBackend([{ address: 'aaaa', active: true }])
            const data = partner()
            backend.makeRecipients(data, userAccounts['comchain:aaaa'])
            const other = {
                internalId: 'comchain:aaaa', active: true,
                parent: { internalId: 'comchain:Other' },
            }

            expect(() => backend.makeRecipients(data, other)).toThrow(
                'is not a wallet of the current user',
            )
        })

        it('refuses an explicit source that became inactive after a cached call', () => {
            const { backend, userAccounts } = makeBackend([{ address: 'aaaa', active: true }])
            const data = partner()
            const walletA = userAccounts['comchain:aaaa']
            backend.makeRecipients(data, walletA)

            walletA.jsonData.active = false

            expect(() => backend.makeRecipients(data, walletA)).toThrow(e.InactiveAccount)
        })

        it('follows the active wallet when no source is given', () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: false },
            ])
            const data = partner()
            const fromA = backend.makeRecipients(data)

            userAccounts['comchain:aaaa'].jsonData.active = false
            userAccounts['comchain:bbbb'].jsonData.active = true
            const [recipient] = backend.makeRecipients(data)

            expect(recipient.fromUserAccount).toBe(userAccounts['comchain:bbbb'])
            expect(fromA[0].fromUserAccount).toBe(userAccounts['comchain:aaaa'])
        })

        it('refuses when a second wallet became active after a cached call', () => {
            const { backend, userAccounts } = makeBackend([
                { address: 'aaaa', active: true },
                { address: 'bbbb', active: false },
            ])
            const data = partner()
            backend.makeRecipients(data)

            userAccounts['comchain:bbbb'].jsonData.active = true

            expect(() => backend.makeRecipients(data)).toThrow(
                'the source wallet must be specified',
            )
        })

        it('binds to the current instance of a wallet after its accounts changed', () => {
            const { backend, userAccounts, setWallets } = makeBackend([
                { address: 'aaaa', active: true },
            ])
            const data = partner()
            const before = backend.makeRecipients(data, userAccounts['comchain:aaaa'])

            const refreshed = setWallets([{ address: 'aaaa', active: true }])
            refreshed['comchain:aaaa'].jsonData.refreshed = true
            const [recipient] = backend.makeRecipients(data, userAccounts['comchain:aaaa'])

            expect(recipient.fromUserAccount).toBe(refreshed['comchain:aaaa'])
            expect(before[0].fromUserAccount).toBe(userAccounts['comchain:aaaa'])
        })
    })
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest

    function registrationBackend () {
        const backend: any = Object.create(ComchainBackendAbstract.prototype)
        Object.defineProperty(backend, 'uri', { value: 'comchain://Test' })
        const cipheredWallet = { address: 'abcd', server: { name: 'Test' } }
        const createWallet = vi.fn(async () => ({
            encryptWallet: vi.fn(() => cipheredWallet),
            messageKeysFromWallet: vi.fn(() => 'message-key'),
        }))
        Object.defineProperty(backend, 'jsc3l', {
            value: { getCurrencyMgr: vi.fn(async () => ({ wallet: { createWallet } })) },
        })
        const post = vi.fn(async (_path: string, _body: any) => true)
        backend.backends = { odoo: { $post: post } }
        backend.getSubBackend = vi.fn((_jsc3l, data) => data)
        return { backend, post, createWallet }
    }

    describe('ComchainBackend wallet name at creation', () => {
        it('registers the trimmed name with the wallet and returns it immediately', async () => {
            const { backend, post } = registrationBackend()
            const wallet = await backend.createUserAccount({ password: 'secret', label: '  Shop  ' })
            expect(post).toHaveBeenCalledWith('/comchain/register', expect.objectContaining({
                address: 'abcd', label: 'Shop', active: false,
            }))
            expect(post).toHaveBeenCalledTimes(1)
            expect(wallet.label).toBe('Shop')
        })

        it.each([
            ['', 'required'],
            ['   ', 'required'],
            ['x'.repeat(31), 'too-long'],
            ['a/b', 'invalid-characters'],
            ["atelier'", 'invalid-characters'],
        ])('refuses the invalid name %j before generating keys', async (label, reason) => {
            const { backend, post, createWallet } = registrationBackend()
            await expect(backend.createUserAccount({ password: 'secret', label }))
                .rejects.toMatchObject({ name: 'InvalidWalletLabel', reason })
            expect(createWallet).not.toHaveBeenCalled()
            expect(post).not.toHaveBeenCalled()
        })

        it('sends the name as stored by Odoo', async () => {
            const { backend, post } = registrationBackend()
            await backend.createUserAccount({ password: 'secret', label: ' Shop   2 ' })
            expect(post.mock.calls[0][1]).toMatchObject({ label: 'Shop 2' })
        })

        it('reports a name refused by Odoo as InvalidWalletLabel', async () => {
            const { backend, post } = registrationBackend()
            post.mockRejectedValueOnce(new httpRequestExc.HttpError(
                400, 'BAD REQUEST',
                JSON.stringify({ code: 400, description: '<p>[label-not-unique] Taken.</p>' }),
                null,
            ))
            await expect(backend.createUserAccount({ password: 'secret', label: 'Shop' }))
                .rejects.toMatchObject({ name: 'InvalidWalletLabel', reason: 'not-unique' })
        })

        it('keeps the legacy registration payload when no name was provided', async () => {
            const { backend, post } = registrationBackend()
            await backend.createUserAccount({ password: 'secret' })
            expect(post.mock.calls[0][1]).not.toHaveProperty('label')
        })
    })
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest

    describe('ComchainBackend.makeCreditRequest issuing wallet', () => {

        /** Backend ``comchain:Test`` whose user has wallets ``aaaa`` and ``bbbb``. */
        function makeBackend () {
            const backend: any = Object.create(ComchainBackendAbstract.prototype)
            Object.defineProperty(backend, 'internalId', { value: 'comchain:Test' })
            const makeWallet = (address: string) => ({
                internalId: `comchain:${address}`,
                parent: backend,
                active: true,
                makeCreditRequest: vi.fn(async () => address),
            })
            const first = makeWallet('aaaa')
            const second = makeWallet('bbbb')
            Object.defineProperty(backend, 'userAccounts', {
                value: { [first.internalId]: first, [second.internalId]: second },
            })
            return { backend, first, second }
        }

        const data = { monujo_backend: ['comchain:Test', 'cccc'] }

        it('builds the credit request from the selected issuing wallet', async () => {
            const { backend, first, second } = makeBackend()

            expect(await backend.makeCreditRequest(data, second)).toBe('bbbb')
            expect(first.makeCreditRequest).not.toHaveBeenCalled()
            expect(second.makeCreditRequest).toHaveBeenCalledWith(data)
        })

        it('refuses to choose between several wallets', () => {
            const { backend } = makeBackend()

            expect(() => backend.makeCreditRequest(data)).toThrow(
                'source wallet must be specified',
            )
        })

        it('refuses an issuing wallet of another backend', () => {
            const { backend, second } = makeBackend()

            expect(() => backend.makeCreditRequest(
                data, { ...second, parent: {} },
            )).toThrow('is not a wallet of the current user')
        })

        it('refuses a credit request of another currency', () => {
            const { backend, second } = makeBackend()

            expect(() => backend.makeCreditRequest(
                { monujo_backend: ['comchain:Other', 'cccc'] }, second,
            )).toThrow('another currency')
        })
    })
}
