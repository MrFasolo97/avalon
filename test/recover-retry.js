// == Recovery must retry a QUERY_BLOCK whose reply never arrived ==
// node test/recover-retry.js
//
// `recover()` advanced its cursor when the request was SENT. If a reply was
// lost, the cursor ran ahead of the head: every later request asked for a height
// whose predecessor was missing, the blocks piled up in recoveredBlocks and were
// never applied, and the node stayed behind for good. Observed in the drill
// testnet as one miner stuck at 501 while the rest of the network was at 503.
//
// R18: the tracking is PER HEIGHT. A single "last request" slot hid the stall of
// an earlier height — recover() asks for head+1 every 80 ms, and receiving
// head+2/head+3 cleared the slot, so the timeout never fired for head+1.
//
// This exercises the real p2p.recover() with a stubbed transport.

const assert = require('assert')

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => global.config
}

let headId = 500
let peerHead = 600
global.chain = {
    getLatestBlock: () => ({ _id: headId, hash: 'h' + headId }),
    recentBlocks: [],
    markCatchUp: () => {},
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}

global.logr = { info() {}, warn() {}, debug() {}, error() {}, cons() {}, trace() {}, fatal() {} }
require.cache[require.resolve('../src/logger')] = { exports: global.logr }
global.events = { emit() {} }
global.blocks = { isOpen: false }
global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.transaction = { isPoolFull: () => false }

process.env.NODE_OWNER = 'me'
process.env.NODE_OWNER_PUB = 'pub'

const p2p = require('../src/p2p.js')

const sent = []
function fakeSocket(headBlock) {
    return {
        node_status: { head_block: headBlock, origin_block: global.config.originHash },
        challengeHash: 'c',
        send(data) { sent.push(JSON.parse(data)) },
        close() {},
        _socket: { remoteAddress: '127.0.0.1' }
    }
}

let passed = 0
let failed = 0
async function test(name, fn) {
    try {
        await fn()
        console.log('  PASS: ' + name)
        passed++
    } catch (e) {
        console.log('  FAIL: ' + name + ' — ' + e.message)
        failed++
    }
}

function reset() {
    headId = 500
    peerHead = 600
    p2p.sockets = [fakeSocket(peerHead)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p._recoverTicking = false
    p2p.recoverAttempt = 0
    sent.length = 0
}

// The QUERY_BLOCK send is scheduled with setTimeout, and the next pass too.
// Let those timers run, then clear the re-entrancy flag the same way the
// scheduled pass would.
const tick = () => new Promise(r => setTimeout(r, 10))
// Drain the sends an earlier pass scheduled, so a measurement only sees what
// this pass emitted.
const settle = async () => { await tick(); await tick(); await tick() }
function nextPass() { p2p._recoverTicking = false }

// Simulate a BLOCK reply for one height, exactly as the handler does.
function receive(height) {
    p2p.clearPendingRequest(height)
    p2p.recoveringBlocks = p2p.recoveringBlocks.filter(h => h !== height)
    p2p.recoveredBlocks[height] = { _id: height }
}
function ageAll(ms) {
    if (!p2p.pendingRequests) return
    for (const k of p2p.pendingRequests.keys()) p2p.pendingRequests.set(k, Date.now() - ms)
}

async function main() {
    console.log('=== Recovery retry after a lost block reply ===\n')

    await test('the in-flight height is tracked per height', async () => {
        reset()
        p2p.recover()
        assert.ok(p2p.pendingRequests instanceof Map, 'pending requests are a Map')
        assert.ok(p2p.pendingRequests.has(501), 'height 501 is pending')
        assert.ok(p2p.recoveringBlocks.includes(501), 'the request is listed')
        assert.strictEqual(p2p.recovering, 501)
        await tick()
    })

    await test('a stalled request rewinds to the real head and asks again', async () => {
        reset()
        p2p.recover()
        await tick()

        ageAll(60000) // the reply never arrived
        nextPass()
        sent.length = 0
        p2p.recover()
        await tick()

        assert.ok(p2p.pendingRequests.has(501), 'it retries the SAME height')
        assert.strictEqual(p2p.recovering, 501,
            'the cursor is rewound to the missing height, not left ahead')
        assert.deepStrictEqual(sent.map(m => m.d), [501],
            'exactly one retry for the missing height')
    })

    await test('an answered request lets recovery move on', async () => {
        reset()
        p2p.recover()
        await tick()
        receive(501)
        headId = 501
        nextPass()
        sent.length = 0

        p2p.recover()
        await tick()

        assert.ok(p2p.pendingRequests.has(502), 'it asks for the next height')
        assert.deepStrictEqual(sent.map(m => m.d), [502])
    })

    await test('a healthy recovery is not rewound', async () => {
        reset()
        p2p.recover()
        await tick()
        receive(501)
        headId = 501
        nextPass()
        sent.length = 0

        p2p.recover()
        await tick()

        assert.deepStrictEqual(sent.map(m => m.d), [502],
            'it does not re-ask an already applied height')
        assert.ok(!p2p.recoveringBlocks.includes(501),
            'the applied height is no longer pending')
    })

    console.log('\n--- R18: head+1 lost while head+2 and head+3 arrive ---')

    await test('a later reply does not mask the stall of an earlier height', async () => {
        reset()
        // Three consecutive requests while the head stays at 500.
        p2p.recover()
        await tick()
        nextPass()
        p2p.recover()
        await tick()
        nextPass()
        p2p.recover()
        await tick()

        assert.ok([501, 502, 503].every(h => p2p.pendingRequests.has(h)),
            'all three heights are pending, got ' + JSON.stringify([...p2p.pendingRequests.keys()]))

        // 502 and 503 arrive, 501 is dropped.
        receive(502)
        receive(503)

        ageAll(60000)
        nextPass()
        await settle()
        sent.length = 0
        p2p.recover()

        // The stall decision is what is under test: THIS pass must rewind and
        // ask the missing height first. The 80 ms follow-up then continues the
        // catch-up normally (it re-asks 502, 503), which is correct behaviour.
        assert.strictEqual(p2p.recovering, 501,
            'recovery rewinds to the missing 501, it does not skip past it')
        assert.ok(p2p.pendingRequests.has(501), 'the missing height is still pending')
        await settle()
        assert.strictEqual(sent[0] && sent[0].d, 501,
            'the first request of the retry is the missing height, got '
            + JSON.stringify(sent.map(m => m.d)))
        assert.ok(sent.map(m => m.d).includes(501),
            'the missing height is re-asked')
        assert.ok(![...new Set(sent.map(m => m.d))].every(h => h > 501),
            'it does not jump straight past the missing height')
    })

    await test('the catch-up completes once the missing block finally arrives', async () => {
        reset()
        peerHead = 502
        p2p.sockets = [fakeSocket(peerHead)]

        // 501 lost, 502 received: the node asks for both because the cursor ran on.
        p2p.recover()
        await tick()
        nextPass()
        p2p.recover()
        await tick()
        receive(502)

        ageAll(60000)
        nextPass()
        await settle()
        sent.length = 0
        p2p.recover()
        await settle()
        assert.ok(p2p.pendingRequests.has(501), 'it re-asks 501 (still pending)')

        // 501 finally arrives and the head reaches the peer: recovery is done.
        receive(501)
        headId = 501
        nextPass()
        p2p.recover()
        await tick()
        receive(502)
        headId = 502
        nextPass()
        p2p.recover()
        await tick()

        assert.strictEqual(p2p.recovering, false,
            'recovery finishes once the gap is filled')
        assert.strictEqual(p2p.pendingRequests, null,
            'no dangling pending request is left behind')
    })

    console.log('\n--- the stall helper ---')

    await test('oldestStalledRequest reports the OLDEST aged height', async () => {
        reset()
        p2p.markPendingRequest(501)
        p2p.markPendingRequest(502)
        p2p.markPendingRequest(503)
        p2p.pendingRequests.set(501, Date.now() - 90000)
        p2p.pendingRequests.set(502, Date.now() - 10000)
        p2p.pendingRequests.set(503, Date.now() - 1000)

        assert.strictEqual(p2p.oldestStalledRequest(500, 15000), 501,
            'the oldest stalled height is returned, not the newest')
    })

    await test('heights already applied are not a stall', async () => {
        reset()
        p2p.markPendingRequest(501)
        p2p.pendingRequests.set(501, Date.now() - 90000)
        assert.strictEqual(p2p.oldestStalledRequest(501, 15000), null,
            'a request at/below the head is not a stall any more')
    })

    await test('a fresh request is not a stall', async () => {
        reset()
        p2p.markPendingRequest(501)
        assert.strictEqual(p2p.oldestStalledRequest(500, 15000), null)
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main()
