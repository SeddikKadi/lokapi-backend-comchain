import { t, e } from '@lokavaluto/lokapi'
import { BridgeObject, Transaction } from '@lokavaluto/lokapi/build/backend'

import { normalizeAddress } from './helpers'


export function isReconversion(jsonData, backend) {
    if (jsonData.direction !== 1) return false
    if (jsonData.addr_from === 'Admin') return false

    const receiverAddr = jsonData['addr_to']
    return backend.technicalAccountAddrs.includes(receiverAddr)
}


let requiredKeys = new Set(["amount", "status", "time", "hash", "addr_from", "addr_to", "direction", "type"])


export class ComchainTransaction extends Transaction implements t.ITransaction {

    constructor (backends, parent, jsonData) {
        super(backends, parent, jsonData)
        const jsonDataKeys = new Set(Object.keys(jsonData.comchain))
        const diff = new Set([...requiredKeys].filter((key: string) => !jsonDataKeys.has(key)))
        if (diff.size !== 0) {
            console.error("Invalid json data for ComchainTransaction", jsonData.comchain)
            throw new e.InvalidJsonData(`Missing fields in provided json data: ${[...diff].join(", ")}`, jsonData.comchain)
        }
    }

    get amount () {
        return (this.jsonData.comchain.amount / 100.0).toString()
    }

    get currency () {
        if (this.jsonData.comchain.isUnknownCurrency) {
            return '???'
        }
        return this.backends.comchain.customization.cfg.server.currencies.CUR
    }

    get pending () {
        return this.jsonData.comchain.status !== 0
    }

    get date () {
        return new Date(this.jsonData.comchain.time * 1000)
    }

    get description () {
        if (this.parent.jsonData.message_key) {
            try {
                const data = this.backends.comchain.jsc3l.memo.getTransactionMemo(
                    this.jsonData.comchain,
                    `0x${this.parent.jsonData.wallet.address}`,
                    this.parent.jsonData.message_key
                )
                return data
            } catch (err) {
                console.error("Couldn't decipher transaction message.")
            }
        }
        return ''
    }

    get id () {
        return this.jsonData.comchain.hash
    }

    /** Address of the counterparty, or ``Admin`` for an administrative operation. */
    private get relatedAddress (): string {
        const direction = this.jsonData.comchain.direction === 2
        return this.jsonData.comchain[direction ? 'addr_from' : 'addr_to']
    }

    /** What Odoo knows about the counterparty's wallet, if anything. */
    private get relatedContact (): any {
        const add = this.relatedAddress
        if (add === 'Admin') return undefined
        return this.jsonData.odoo.addressResolve[add.substring(2)]
    }

    get related () {
        return this.relatedContact?.public_name || this.relatedAddress
    }

    /**
     * Public name of the counterparty's wallet: its owner can have
     * several. ``null`` for a wallet without name, an unknown address,
     * an administrative operation or an older server.
     */
    get relatedWalletLabel (): string | null {
        return this.relatedContact?.wallet_label || null
    }

    /**
     * Whether the owner of the counterparty's wallet has several wallets
     * in this currency: an application then names the wallet next to its
     * owner, and shows the owner alone otherwise. ``false`` when unknown.
     */
    get relatedWalletHasSiblings (): boolean {
        return this.relatedContact?.wallet_has_siblings === true
    }

    /**
     * Address of the counterparty's wallet, without ``0x`` and in lower
     * case, or ``null`` for an administrative operation.
     */
    get relatedIdent () {
        const direction = this.jsonData.comchain.direction === 2
        const add = this.jsonData.comchain[direction ? 'addr_from' : 'addr_to']
        if (add === 'Admin') return null
        return normalizeAddress(add)
    }

    get isTopUp () {
        if (this.jsonData.comchain.direction !== 2) return false

        const sender = this.jsonData.comchain['addr_from']
        if (sender === 'Admin') return true

        return this.parent.parent.technicalAccountAddrs.includes(sender)
    }

    get isReconversion () {
        const backend = this.parent.parent
        if (!isReconversion(this.jsonData.comchain, backend)) {
            return false
        }

        return this.jsonData.odoo.reconversionStatusResolve[`${backend.uri}/tx/${this.id}`] || true
    }


    get tags () {
        const tags = []
        if (this.jsonData.comchain.type === "Transfer") {
            tags.push("collateralized")
        }
        if (this.jsonData.comchain.type === "TransferCredit") {
            tags.push("barter")
        }
        if (this.jsonData.comchain.isUnknownCurrency) {
            tags.push("unknown-currency")
        }
        return tags
    }
}


/* @skip-prod-transpilation */
if (import.meta.vitest) {
    const { describe, it, expect } = import.meta.vitest

    function makeTransaction (
        direction: number, addrFrom: string, addrTo: string, addressResolve: any = {},
    ) {
        return new ComchainTransaction({}, {}, {
            comchain: {
                amount: 100, status: 0, time: 0, hash: '0x1', type: 'transfer',
                direction, addr_from: addrFrom, addr_to: addrTo,
            },
            odoo: { addressResolve },
        })
    }

    describe('ComchainTransaction.relatedWalletLabel', () => {

        const contacts = {
            bbbb: { public_name: 'Bob', wallet_label: 'Shop' },
            cccc: { public_name: 'Carol', wallet_label: '' },
            dddd: { public_name: 'Dave' },
        }

        it('is the name of the wallet of the other party', () => {
            expect(makeTransaction(2, '0xbbbb', '0xaaaa', contacts).relatedWalletLabel).toBe('Shop')
            expect(makeTransaction(1, '0xaaaa', '0xbbbb', contacts).relatedWalletLabel).toBe('Shop')
        })

        it('is null for an unnamed wallet, an older server or an unknown address', () => {
            expect(makeTransaction(2, '0xcccc', '0xaaaa', contacts).relatedWalletLabel).toBeNull()
            expect(makeTransaction(2, '0xdddd', '0xaaaa', contacts).relatedWalletLabel).toBeNull()
            expect(makeTransaction(2, '0xeeee', '0xaaaa', contacts).relatedWalletLabel).toBeNull()
        })

        it('is null for an administrative operation', () => {
            expect(makeTransaction(2, 'Admin', '0xaaaa', contacts).relatedWalletLabel).toBeNull()
        })
    })

    describe('ComchainTransaction.relatedWalletHasSiblings', () => {

        const contacts = {
            bbbb: { public_name: 'Bob', wallet_has_siblings: true },
            cccc: { public_name: 'Carol', wallet_has_siblings: false },
            dddd: { public_name: 'Dave' },
        }

        it('tells that the owner of the other wallet has several', () => {
            expect(makeTransaction(2, '0xbbbb', '0xaaaa', contacts).relatedWalletHasSiblings).toBe(true)
            expect(makeTransaction(1, '0xaaaa', '0xbbbb', contacts).relatedWalletHasSiblings).toBe(true)
        })

        it('is false for a single wallet, an older server or an unknown address', () => {
            expect(makeTransaction(2, '0xcccc', '0xaaaa', contacts).relatedWalletHasSiblings).toBe(false)
            expect(makeTransaction(2, '0xdddd', '0xaaaa', contacts).relatedWalletHasSiblings).toBe(false)
            expect(makeTransaction(2, '0xeeee', '0xaaaa', contacts).relatedWalletHasSiblings).toBe(false)
        })

        it('is false for an administrative operation', () => {
            expect(makeTransaction(2, 'Admin', '0xaaaa', contacts).relatedWalletHasSiblings).toBe(false)
        })
    })

    describe('ComchainTransaction.relatedIdent', () => {

        it('is the sender address of a received transaction', () => {
            expect(makeTransaction(2, '0xBBBB', '0xaaaa').relatedIdent).toBe('bbbb')
        })

        it('is the receiver address of a sent transaction', () => {
            expect(makeTransaction(1, '0xaaaa', '0xCCCC').relatedIdent).toBe('cccc')
        })

        it('is null for an administrative operation', () => {
            expect(makeTransaction(2, 'Admin', '0xaaaa').relatedIdent).toBeNull()
        })
    })
}
