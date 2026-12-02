import { t, e } from '@lokavaluto/lokapi'
import CreditRequest from '@lokavaluto/lokapi/build/backend/odoo/creditRequest'

import { isSameAddress } from './helpers'


export class ComchainCreditRequest extends CreditRequest
    implements t.ICreditRequest {

    get currency () {
        return this.backends.comchain.customization.cfg.server.currencies.CUR
    }

    get id () {
        return this.jsonData.comchain.hash
    }

    private validationPromise?: Promise<void>
    private transactionHash?: string
    private validated = false

    public validate (): Promise<void> {
        if (this.validated) return Promise.resolve()
        if (this.validationPromise) return this.validationPromise
        this.validationPromise = this.validateOnce().finally(() => {
            this.validationPromise = undefined
        })
        return this.validationPromise
    }

    private async validateOnce (): Promise<void> {
        const issuer = this.parent
        if (!(await issuer.isActiveAccount())) {
            throw new e.InactiveAccount('The issuing wallet is inactive')
        }
        if (!(await issuer.hasCreditRequestValidationRights())) {
            throw new e.PermissionDenied('This wallet cannot validate credit requests')
        }
        // Keep the hash of a submitted issuance when its acknowledgement
        // by Odoo fails: retrying must not issue the currency a second time.
        if (!this.transactionHash) {
            await this.checkStillPending()
            this.transactionHash = await this.issue()
        }
        await this.acknowledge()
        this.validated = true
    }

    /** Address of the beneficiary wallet, with its ``0x`` prefix. */
    private get destAddress (): string {
        return `0x${this.jsonData.comchain.address.replace(/^0x/i, '')}`
    }

    /**
     * Refuse a request Odoo no longer lists as pending for the issuing
     * wallet, or whose amount or beneficiary changed since it was
     * listed. A server that does not bind requests to their issuer is
     * not asked.
     */
    private async checkStillPending (): Promise<void> {
        const issuer = this.parent
        const { amount, credit_id, explicit_issuer } = this.jsonData.odoo
        if (!explicit_issuer) return
        const pending = await issuer.lccApi.$get(
            '/credit-request/pending', null, 'credit-request/0',
        )
        const current = pending.find(row => row.credit_id === credit_id)
        if (
            !current ||
            Number(current.amount) !== Number(amount) ||
            current.monujo_backend[0] !== issuer.parent.internalId ||
            !isSameAddress(current.monujo_backend[1], this.destAddress)
        ) {
            throw new e.PermissionDenied(
                'Credit request is no longer pending or has changed'
            )
        }
    }

    /**
     * Issue the currency from the issuing wallet and return the hash
     * of the transaction.
     */
    private async issue (): Promise<string> {
        const issuer = this.parent
        const currency = await issuer.getCurrencyMgr()
        const messageKey = await currency.ajaxReq.getMessageKey(
            this.destAddress, false,
        )
        // The memo functions are on the library itself, not on its
        // currency manager.
        const data = currency.jsc3l.memo.getTxMemoCipheredData(
            null, messageKey.public_message_key, null, '',
        )
        // ``unlockWallet()`` refuses a key that is not the issuer's.
        const wallet = await issuer.unlockWallet()
        const hash = await currency.bcTransaction.pledgeAccount(
            wallet, this.destAddress, this.jsonData.odoo.amount, data,
        )
        if (typeof hash !== 'string' || !hash) {
            throw new Error('Credit issuance did not return a transaction hash')
        }
        return hash
    }

    /**
     * Tell Odoo the request was issued, with the transaction hash when
     * the server binds requests to their issuer.
     */
    private async acknowledge (): Promise<void> {
        const { credit_id, explicit_issuer } = this.jsonData.odoo
        const res = explicit_issuer
            ? await this.parent.lccApi.$post('/credit-request/validate', {
                ids: [credit_id], transaction_hash: this.transactionHash,
            }, 'credit-request/0')
            : await this.backends.odoo.$post(
                '/partner/validate-credit-request', { ids: [credit_id] },
            )
        if (!res) throw new Error('Admin backend refused credit acknowledgement')
    }
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest
    function requestFixture () {
        const row = { credit_id: 7, amount: 12, explicit_issuer: true,
            monujo_backend: ['comchain:Test', 'bbbb'], wallet_label: 'Shop' }
        const clearWallet = { address: 'aaaa' }
        // Same members as a currency manager of the comchain library.
        const currency = {
            ajaxReq: { getMessageKey: vi.fn(async () => ({public_message_key:'key'})) },
            jsc3l: { memo: { getTxMemoCipheredData: vi.fn(() => ({})) } },
            bcTransaction: { pledgeAccount: vi.fn(async () => '0xhash') },
        }
        const issuer = {
            ident: 'aaaa', parent: { internalId:'comchain:Test' },
            isActiveAccount: vi.fn(async () => true),
            hasCreditRequestValidationRights: vi.fn(async () => true),
            getCurrencyMgr: vi.fn(async () => currency),
            unlockWallet: vi.fn(async () => clearWallet),
            lccApi: {
                $get: vi.fn(async () => [row]),
                $post: vi.fn(async () => true),
            },
        }
        const odoo = { $post: vi.fn(async () => true) }
        const request = new ComchainCreditRequest({odoo}, issuer, {
            odoo: row, comchain: {address:'0xbbbb'},
        })
        return {request, issuer, currency, row, clearWallet, odoo}
    }
    /**
     * A currency manager built by the comchain library itself, without
     * network, so that a member the library does not provide is seen.
     */
    async function libraryCurrencyMgr () {
        const { default: Jsc3lAbstract } = await import('@com-chain/jsc3l')
        class Jsc3l extends (Jsc3lAbstract as any) {
            persistentStore = { get: () => null, set: () => {}, del: () => {} }
            httpRequest = async () => { throw new Error('No network in tests') }
            getConfig = async () => ({ server: { name: 'Test' } })
        }
        const currency = await new (Jsc3l as any)().getCurrencyMgr(
            'Test', 'https://node.test', 'https://repo.test',
        )
        currency.ajaxReq.getMessageKey = vi.fn(async () => ({public_message_key:'key'}))
        currency.bcTransaction.pledgeAccount = vi.fn(async () => '0xhash')
        return currency
    }
    describe('issuance with the comchain library', () => {
        it('issues and acknowledges with a currency manager of the library', async () => {
            const {request, issuer, clearWallet} = requestFixture()
            const currency = await libraryCurrencyMgr()
            issuer.getCurrencyMgr.mockResolvedValue(currency)
            await request.validate()
            expect(currency.bcTransaction.pledgeAccount).toHaveBeenCalledWith(clearWallet, '0xbbbb', 12, {})
            expect(issuer.lccApi.$post).toHaveBeenCalledWith('/credit-request/validate', {
                ids:[7], transaction_hash:'0xhash',
            }, 'credit-request/0')
        })
    })
    describe('explicit admin credit issuer', () => {
        it('signs with the selected wallet and records its transaction hash', async () => {
            const {request, issuer, currency, clearWallet, odoo} = requestFixture()
            await request.validate()
            expect(currency.bcTransaction.pledgeAccount).toHaveBeenCalledWith(clearWallet, '0xbbbb', 12, {})
            expect(issuer.lccApi.$post).toHaveBeenCalledWith('/credit-request/validate', {
                ids:[7], transaction_hash:'0xhash',
            }, 'credit-request/0')
            expect(odoo.$post).not.toHaveBeenCalled()
            expect(request.issuerWallet).toBe(issuer)
            expect(request.beneficiaryWallet.label).toBe('Shop')
        })
        it('rejects a wallet missing either permission before signing', async () => {
            const {request, issuer, currency} = requestFixture()
            issuer.hasCreditRequestValidationRights.mockResolvedValue(false)
            await expect(request.validate()).rejects.toThrow('cannot validate')
            expect(currency.bcTransaction.pledgeAccount).not.toHaveBeenCalled()
        })
        it('does not issue when the issuing wallet refuses to unlock', async () => {
            const {request, issuer, currency} = requestFixture()
            issuer.unlockWallet.mockRejectedValue(new Error('Unlocked key 0xcccc'))
            await expect(request.validate()).rejects.toThrow('Unlocked key')
            expect(currency.bcTransaction.pledgeAccount).not.toHaveBeenCalled()
        })
        it('does not issue a request already removed from the pending list', async () => {
            const {request, issuer, currency} = requestFixture()
            issuer.lccApi.$get.mockResolvedValue([])
            await expect(request.validate()).rejects.toThrow('no longer pending')
            expect(currency.bcTransaction.pledgeAccount).not.toHaveBeenCalled()
        })
        it('shares concurrent approval and does not issue again after success', async () => {
            const {request, currency} = requestFixture()
            await Promise.all([request.validate(), request.validate()])
            await request.validate()
            expect(currency.bcTransaction.pledgeAccount).toHaveBeenCalledTimes(1)
        })
        it('retries only acknowledgement after an Odoo failure, without legacy fallback', async () => {
            const {request, issuer, currency, odoo} = requestFixture()
            issuer.lccApi.$post.mockRejectedValueOnce(new Error('Disconnected'))
            await expect(request.validate()).rejects.toThrow('Disconnected')
            await request.validate()
            expect(currency.bcTransaction.pledgeAccount).toHaveBeenCalledTimes(1)
            expect(issuer.lccApi.$post).toHaveBeenCalledTimes(2)
            expect(odoo.$post).not.toHaveBeenCalled()
        })
    })
}
