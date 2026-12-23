import {assert} from 'chai'
import {ChainDefinition} from '@wharfkit/session'
import {ResolvedSigningRequest} from '@wharfkit/signing-request'
import {APIClient, PermissionLevel, PrivateKey} from '@wharfkit/antelope'
import * as buoy from '@greymass/buoy'
import * as protocol from '@wharfkit/protocol-esr'
import sinon from 'sinon'
import * as zlib from 'pako'

import {NativeTransport} from '$lib/transports/native'
import {mockCallbackPayload, mockSigningRequest} from '$test/utils/mock-esr'
import {makeMockUI} from '$test/utils/mock-ui'

const jungle4 = ChainDefinition.from({
    id: '73e4385a2708e6d7048834fbc1079f2fabb17b3c125b146af438971e90716c4d',
    url: 'https://jungle4.greymass.com',
})

const sessionKey = PrivateKey.generate('K1')
const walletKey = PrivateKey.generate('K1')

const HANDOFF_KEY = 'wharfkit:anchor-transaction-handoff'
const PAGE_URL = 'http://localhost/page'
const RETURN_URL = `${PAGE_URL}#RETURN01`
const TXID = 'f0e5f6f0a4d5c9c8e7b6a5948382716059483726150493827160594837261504'

function makeSameDeviceData() {
    return {
        sameDevice: true,
        launchUrl: 'anchor://launch',
        channelUrl: 'https://cb.anchor.link/channel-test',
        channelName: 'phone',
        privateKey: String(sessionKey),
        signerKey: String(walletKey.toPublic()),
    }
}

function makeTransport(overrides: Record<string, any> = {}) {
    return new NativeTransport({
        id: 'anchor',
        buoyUrl: 'https://cb.anchor.link',
        ...overrides,
    })
}

function makeResolved(): ResolvedSigningRequest {
    const expiration = new Date(Date.now() + 60 * 60 * 1000)
    return {
        transaction: {
            expiration: {toDate: () => expiration},
            id: TXID,
        },
    } as unknown as ResolvedSigningRequest
}

function makeTransactContext(ui: any) {
    return {
        chain: jungle4,
        ui,
        fetch: global.fetch,
        hooks: {},
        appName: 'unittest',
        accountName: 'wharfkit1131',
        permissionName: 'test',
        permissionLevel: PermissionLevel.from('wharfkit1131@test'),
        walletPlugins: [],
        arbitrary: {},
        uiRequirements: {},
        addHook: () => {},
        getClient: () => new APIClient({url: jungle4.url}),
        createRequest: async () => ({
            setInfoKey: () => undefined,
            setCallback: () => undefined,
            clone: () => ({
                setInfoKey: () => undefined,
                setCallback: () => undefined,
                encode: () => 'esr-same-device',
            }),
            encode: () => 'esr-encoded-request',
        }),
        esrOptions: {zlib},
    } as any
}

function settle(ms = 50) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function simulatePageReturn() {
    window.dispatchEvent(new (window as any).Event('pagehide'))
    window.dispatchEvent(new (window as any).Event('pageshow'))
}

suite('native signing handoff', function () {
    this.timeout(10 * 1000)

    setup(function () {
        window.localStorage.removeItem(HANDOFF_KEY)
        window.location.href = PAGE_URL
    })

    teardown(function () {
        sinon.restore()
        window.localStorage.removeItem(HANDOFF_KEY)
    })

    test('same-device delivery reaches buoy before the app is launched', async function () {
        let resolveSend: () => void = () => undefined
        const sendStub = sinon.stub().returns(
            new Promise((resolve) => {
                resolveSend = () => resolve(undefined as any)
            })
        )
        const transport = makeTransport({send: sendStub})
        transport
            .sign(makeSameDeviceData(), makeResolved(), makeTransactContext(makeMockUI()))
            .catch(() => undefined)
        await settle()

        assert.equal(sendStub.callCount, 1, 'the sealed request was sent')
        assert.equal(window.location.href, PAGE_URL, 'no launch until delivery settles')

        resolveSend()
        await settle(10)
        assert.equal(window.location.href, 'anchor://launch', 'launched after delivery')
    })

    test('a same-page return defers the callback connection and stores a handoff', async function () {
        const sendStub = sinon.stub().resolves(undefined as any)
        const returnUrlStub = sinon.stub().returns(RETURN_URL)
        let resolveCallback: (payload: any) => void = () => undefined
        const callbackStub = sinon.stub().returns(
            new Promise((resolve) => {
                resolveCallback = resolve
            })
        )

        const transport = makeTransport({
            send: sendStub,
            generateReturnUrl: returnUrlStub,
            waitForCallback: callbackStub,
        })
        const signing = transport
            .sign(makeSameDeviceData(), makeResolved(), makeTransactContext(makeMockUI()))
            .catch(() => undefined)
        await settle()

        assert.equal(callbackStub.callCount, 0, 'no websocket while the page is handed off')
        const stored = JSON.parse(window.localStorage.getItem(HANDOFF_KEY)!)
        assert.equal(stored.version, 1)
        assert.equal(stored.returnUrl, RETURN_URL)
        assert.equal(stored.transactionId, TXID)
        assert.equal(stored.chainId, String(jungle4.id))
        assert.equal(stored.actor, 'wharfkit1131')
        assert.equal(stored.permission, 'test')
        assert.isTrue(stored.allowModify)
        assert.isString(stored.expiresAt)
        assert.equal(stored.callback.service, 'https://cb.anchor.link')
        assert.isString(stored.callback.channel)

        simulatePageReturn()
        await settle(10)
        assert.equal(callbackStub.callCount, 1, 'connected once the page returned')

        resolveCallback(mockCallbackPayload)
        await signing
        assert.isNull(window.localStorage.getItem(HANDOFF_KEY), 'cleared after completion')
    })

    test('the stored handoff records that modification is disallowed', async function () {
        const context = makeTransactContext(makeMockUI())
        context.allowModify = false
        makeTransport({
            send: sinon.stub().resolves(undefined as any),
            generateReturnUrl: sinon.stub().returns(RETURN_URL),
            waitForCallback: sinon.stub().returns(new Promise(() => {})),
        })
            .sign(makeSameDeviceData(), makeResolved(), context)
            .catch(() => undefined)
        await settle()

        assert.isFalse(JSON.parse(window.localStorage.getItem(HANDOFF_KEY)!).allowModify)
    })

    test('a cross-page return keeps the immediate callback connection', async function () {
        const sendStub = sinon.stub().resolves(undefined as any)
        const returnUrlStub = sinon.stub().returns('googlechrome://')
        const callbackStub = sinon.stub().returns(new Promise(() => {}))

        const transport = makeTransport({
            send: sendStub,
            generateReturnUrl: returnUrlStub,
            waitForCallback: callbackStub,
        })
        transport
            .sign(makeSameDeviceData(), makeResolved(), makeTransactContext(makeMockUI()))
            .catch(() => undefined)
        await settle()

        assert.equal(callbackStub.callCount, 1, 'connects right away')
        assert.isNull(window.localStorage.getItem(HANDOFF_KEY), 'no handoff record')
    })

    test('a cross-device session keeps the immediate callback connection', async function () {
        const sendStub = sinon.stub().resolves(undefined as any)
        const returnUrlStub = sinon.stub().returns(RETURN_URL)
        const callbackStub = sinon.stub().returns(new Promise(() => {}))

        const data = {...makeSameDeviceData(), sameDevice: false}
        const transport = makeTransport({
            send: sendStub,
            generateReturnUrl: returnUrlStub,
            waitForCallback: callbackStub,
        })
        transport
            .sign(data, makeResolved(), makeTransactContext(makeMockUI()))
            .catch(() => undefined)
        await settle()

        assert.equal(callbackStub.callCount, 1, 'connects right away')
        assert.isNull(window.localStorage.getItem(HANDOFF_KEY), 'no handoff record')
        assert.equal(window.location.href, PAGE_URL, 'no launch attempt')
    })

    test('a delivery failure cancels the prompt and rethrows', async function () {
        const sendStub = sinon.stub().rejects(new Error('buoy unavailable'))
        const ui = makeMockUI()
        let cancelCount = 0
        const originalPrompt = ui.prompt.bind(ui)
        ui.prompt = ((args: any) => {
            const pending = originalPrompt(args)
            const originalCancel = pending.cancel.bind(pending)
            pending.cancel = ((reason?: string) => {
                cancelCount += 1
                return originalCancel(reason)
            }) as typeof pending.cancel
            return pending
        }) as typeof ui.prompt

        const transport = makeTransport({send: sendStub})
        let message = ''
        await transport
            .sign(makeSameDeviceData(), makeResolved(), makeTransactContext(ui))
            .catch((error) => {
                message = error.message
            })

        assert.equal(message, 'buoy unavailable', 'the delivery error surfaces')
        assert.equal(cancelCount, 1, 'the prompt was cancelled')
        assert.equal(window.location.href, PAGE_URL, 'the app was never launched')
    })
})

suite('native signing request', function () {
    this.timeout(10 * 1000)

    setup(function () {
        window.location.href = PAGE_URL
    })

    teardown(function () {
        sinon.restore()
        window.localStorage.removeItem(HANDOFF_KEY)
    })

    async function requestsSentWith(allowModify?: boolean) {
        const request = mockSigningRequest.clone()
        const clone = sinon.spy(request, 'clone')
        const context = makeTransactContext(makeMockUI())
        context.createRequest = async () => request
        if (allowModify !== undefined) {
            context.allowModify = allowModify
        }
        makeTransport({send: sinon.stub().resolves(undefined as any)})
            .sign(makeSameDeviceData(), makeResolved(), context)
            .catch(() => undefined)
        await settle()
        return [request, clone.returnValues[0]]
    }

    async function signWithCallbackTx(tx: (id: string) => string) {
        const resolved = await ResolvedSigningRequest.fromPayload(mockCallbackPayload, {zlib})
        const payload = {...mockCallbackPayload, tx: tx(String(resolved.transaction.id))}
        return makeTransport({
            send: sinon.stub().resolves(undefined as any),
            waitForCallback: sinon.stub().resolves(payload),
        }).sign(
            {...makeSameDeviceData(), sameDevice: false},
            makeResolved(),
            makeTransactContext(makeMockUI())
        )
    }

    test('accepts a callback whose transaction id matches the returned request', async function () {
        for (const tx of [(id: string) => id, (id: string) => id.toUpperCase()]) {
            const response = await signWithCallbackTx(tx)
            assert.lengthOf(response.signatures, 1)
        }
    })

    test('rejects a callback whose transaction id differs from the returned request', async function () {
        let message = ''
        try {
            await signWithCallbackTx(() => TXID)
        } catch (error: any) {
            message = error.message
        }
        assert.include(message, 'does not match')
    })

    test('tells the wallet not to modify when modification is disallowed', async function () {
        for (const request of await requestsSentWith(false)) {
            assert.isTrue(request.getInfoKey('no_modify', 'bool'))
        }
    })

    test('leaves the request unmarked when modification is allowed', async function () {
        for (const allowModify of [true, undefined]) {
            for (const request of await requestsSentWith(allowModify)) {
                assert.isUndefined(request.getRawInfoKey('no_modify'))
            }
        }
    })
})
