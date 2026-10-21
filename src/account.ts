import { t } from '@lokavaluto/lokapi'

import { ComchainRecipient } from './recipient'

import Account from '@lokavaluto/lokapi/build/backend/odoo/account'

import { ttlcache, singleton } from './cache'


export class ComchainAccount extends Account implements t.IAccount {

    @singleton
    get creditable () {
        return this.type === 'Nant'
    }

    @singleton
    get type () {
        return this.jsonData.comchain.type
    }

    @singleton
    get isBarter() {
        return this.type === 'Cm'
    }

    @ttlcache({ttl: 1})
    async getBalance (blockNb: string | number = 'pending') {
        const cc = this.backends.comchain
        const wid = this.parent.jsonData.wallet.address
        return await cc.bcRead[`get${this.jsonData.comchain.type}Balance`](wid, blockNb)
    }

    public async getSymbol () {
        let currencies = this.backends.comchain.customization.getCurrencies()
        return currencies.CUR
    }

    @ttlcache({ttl: 30})
    public async getLowLimit (blockNb: string | number = 'pending') {
        if (this.type !== 'Cm') {
            return null
        }

        const cc = this.backends.comchain
        const wid = this.parent.jsonData.wallet.address
        return await cc.bcRead.getCmLimitBelow(wid, blockNb)
    }

    @ttlcache({ttl: 30})
    public async getHighLimit () {
        if (this.type !== 'Cm') {
            return null
        }

        const cc = this.backends.comchain
        const wid = this.parent.jsonData.wallet.address
        return await cc.bcRead.getCmLimitAbove(wid)
    }

    @singleton
    public async getCurrencyName () {
        let type = this.type
        let currencies = this.backends.comchain.customization.getCurrencies()
        if (type === 'Nant') {
            return currencies['CUR_nanti']
        } else if (type === 'Cm') {
            return currencies['CUR_credit_mut']
        } else {
            throw new Error(`Unexpected type ${this.type} for account`)
        }
    }

    @singleton
    get internalId () {
        return `${this.parent.uri}/${this.type}`
    }

    public async prepareTransfer (
        recipient: t.IRecipient,
        amount: string,
        senderMemo: string,
        recipientMemo: string = senderMemo,
        signal: AbortSignal,
    ) {
        // On comchain, account transfer is managed through the owner
        // account, which must be the wallet the recipient pays from.
        const source = (recipient as any).fromUserAccount
        if (
            source?.internalId !== this.parent.internalId ||
            (recipient as any).backendId !== this.parent.parent.internalId
        ) {
            throw new Error(
                `Recipient is bound to source wallet ${source?.internalId}, ` +
                    `not to ${this.parent.internalId}`,
            )
        }
        return await recipient.prepareTransfer(amount, senderMemo, recipientMemo, signal)
    }


    /**
     * get URL to Credit given amount on current account
     *
     * @throws {RequestFailed, APIRequestFailed, InvalidCredentials, InvalidJson}
     *
     * @returns Object
     */
    public async getCreditUrl (amount: number): Promise<string> {
        const wid = this.parent.jsonData.wallet.address
        if (amount >= 2**46 ) {
            throw new Error('Amount is exceeding limits for safe representation')
        }
        return this.backends.odoo.$post('/comchain/credit', {
            comchain_address: wid,
            amount,
        })
    }

    @ttlcache({ttl: 3})
    public async isBusinessForFinanceBackend () {
        return await this.parent.isBusinessForFinanceBackend()
    }

}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect, vi } = import.meta.vitest

    /**
     * Nant account of wallet ``comchain:aaaa`` in currency
     * ``comchain:Test``.
     */
    function makeAccount () {
        const wallet = {
            internalId: 'comchain:aaaa',
            parent: { internalId: 'comchain:Test' },
        }
        return new ComchainAccount({}, wallet, { comchain: { type: 'Nant' } })
    }

    function makeRecipient (sourceInternalId: string, backendId = 'comchain:Test') {
        return {
            fromUserAccount: { internalId: sourceInternalId },
            backendId,
            prepareTransfer: vi.fn(async () => ['planned']),
        }
    }

    async function prepareTransfer (recipient: any) {
        return makeAccount().prepareTransfer(
            recipient, '5.00', 'memo', 'memo', new AbortController().signal,
        )
    }

    describe('ComchainAccount.prepareTransfer', () => {

        it('delegates to a recipient bound to the account wallet', async () => {
            const recipient = makeRecipient('comchain:aaaa')

            expect(await prepareTransfer(recipient)).toEqual(['planned'])
        })

        it('refuses a recipient bound to another wallet', async () => {
            const recipient = makeRecipient('comchain:cccc')

            await expect(prepareTransfer(recipient)).rejects.toThrow(
                'is bound to source wallet comchain:cccc',
            )
            expect(recipient.prepareTransfer).not.toHaveBeenCalled()
        })

        it('refuses a recipient of another currency', async () => {
            const recipient = makeRecipient('comchain:aaaa', 'comchain:Other')

            await expect(prepareTransfer(recipient)).rejects.toThrow()
            expect(recipient.prepareTransfer).not.toHaveBeenCalled()
        })
    })
}
