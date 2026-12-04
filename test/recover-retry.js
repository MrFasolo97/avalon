// == Recovery must retry a QUERY_BLOCK whose reply never arrived ==
// node test/recover-retry.js
//
// `recover()` advanced its cursor when the request was SENT. If the reply was
// lost, the cursor ran ahead of the head: every later request asked for a height
// whose predecessor was missing, the blocks piled up in recoveredBlocks and were
// never applied, and the node stayed behind for good. Observed in the drill
// testnet as one miner stuck at 501 while the rest of the network was at 503.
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
    p2p.sockets = [fakeSocket(600)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.recoverRequest = null
    p2p._recoverTicking = false
    p2p.recoverAttempt = 0
    sent.length = 0
}

// The QUERY_BLOCK send is scheduled with setTimeout, and the next pass too.
// Let those timers run, then clear the re-entrancy flag the same way the
// scheduled pass would.
const tick = () => new Promise(r => setTimeout(r, 10))
function nextPass() { p2p._recoverTicking = false }

async function main() {
    console.log('=== Recovery retry after a lost block reply ===\n')

    await test('the in-flight height is tracked synchronously', async () => {
        reset()
        headId = 500
        p2p.recover()
        assert.strictEqual(p2p.recoverRequest.height, 501, 'the in-flight height is tracked')
        assert.ok(p2p.recoveringBlocks.includes(501), 'the request is pending')
        assert.strictEqual(p2p.recovering, 501)
        await tick()
    })

    await test('a stalled request rewinds to the real head and asks again', async () => {
        reset()
        headId = 500
        p2p.recover()
        await tick()
        assert.strictEqual(p2p.recovering, 501)

        // The reply never arrived: age the request past the timeout while the
        // head has NOT advanced.
        nextPass()
        p2p.recoverRequest.at = Date.now() - 60000
        sent.length = 0

        p2p.recover()
        await tick()

        assert.strictEqual(p2p.recoverRequest.height, 501,
            'it retries the SAME height instead of skipping ahead')
        assert.strictEqual(p2p.recovering, 501,
            'the cursor is rewound to the missing height, not left ahead')
        assert.deepStrictEqual(sent.map(m => m.d), [501],
            'exactly one retry for the missing height')
    })

    await test('an answered request lets recovery move on', async () => {
        reset()
        headId = 500
        p2p.recover()
        await tick()
        assert.strictEqual(p2p.recoverRequest.height, 501)

        // The block arrived: the handler clears the marker and the head moves.
        p2p.recoverRequest = null
        nextPass()
        headId = 501
        sent.length = 0

        p2p.recover()
        await tick()

        assert.strictEqual(p2p.recoverRequest.height, 502, 'it asks for the next height')
        assert.deepStrictEqual(sent.map(m => m.d), [502])
    })

    await test('a healthy recovery is not rewound', async () => {
        reset()
        headId = 500
        p2p.recover()
        await tick()
        // The block arrived: the BLOCK handler clears the marker AND removes the
        // height from the pending list, then the head advances.
        p2p.recoverRequest = null
        p2p.recoveringBlocks = p2p.recoveringBlocks.filter(h => h !== 501)
        nextPass()
        headId = 501
        sent.length = 0

        p2p.recover()
        await tick()

        assert.strictEqual(p2p.recoverRequest.height, 502,
            'the new in-flight height replaces the old one')
        assert.deepStrictEqual(sent.map(m => m.d), [502],
            'it does not re-ask an already applied height')
        assert.ok(!p2p.recoveringBlocks.includes(501),
            'the applied height is no longer pending')
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main()
