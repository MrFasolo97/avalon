// == R30: a caught-up node must clear `recovering` ==
// node test/recover-caught-up.js
//
// `recover()` clears `p2p.recovering` when no peer is ahead, but `refresh()` is
// the only thing that could call it, and `refresh()` only does so when a peer IS
// ahead. After a catch-up the two conditions contradict each other: the node is
// level with its peers, so refresh does nothing, so `recovering` keeps the stale
// height value. Both gates that produce blocks then refuse:
//
//   main.js   : if (stale && !p2p.recovering && !chain.workerPending) minerWorker()
//   chain.js  : minerWorker: if (p2p.recovering) return
//
// The node goes completely silent — no mining, no watchdog, no log line — until
// it is restarted. Observed on the 2026-12-09 run: miner1/miner3/miner4 stopped
// logging at 11:46 with the chain frozen at 321, and `docker restart miner1`
// immediately resumed production (321 -> 325).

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

let headId = 321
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

function fakeSocket(headBlock) {
    return {
        node_status: { head_block: headBlock, origin_block: global.config.originHash },
        challengeHash: 'c',
        send() {},
        close() {},
        _socket: { remoteAddress: '127.0.0.1' }
    }
}

let passed = 0
let failed = 0
function test(name, fn) {
    try {
        fn()
        console.log('  PASS: ' + name)
        passed++
    } catch (e) {
        console.log('  FAIL: ' + name + ' — ' + e.message)
        failed++
    }
}

function reset(peerHead) {
    headId = 321
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p.sockets = [fakeSocket(peerHead)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p.recoverAttempt = 0
    p2p._recoverTicking = false
    p2p.headChangedAt = Date.now() - 120000
    p2p.lastRefreshHead = headId
}

console.log('=== R30: recovering must clear once caught up ===\n')

test('a node level with its peers clears a stale `recovering` marker', () => {
    reset(321)
    // Stale marker left behind by an earlier catch-up.
    p2p.recovering = 320

    p2p.refresh()
    assert.strictEqual(p2p.recovering, false,
        'a caught-up node must not keep a truthy recovering flag')
})

test('while a peer is ahead, recovering is not cleared', () => {
    reset(330)
    p2p.recovering = 321

    p2p.refresh()
    assert.ok(p2p.recovering, 'a real catch-up must keep recovering set')
})

test('a behind node with a live recovery is left alone', () => {
    reset(330)
    p2p.recovering = 321
    p2p.pendingRequests = new Map([[322, Date.now()]])
    p2p._recoverTicking = true

    p2p.refresh()
    assert.ok(p2p.recovering, 'an in-flight recovery must not be trampled')
})

test('the exact observed shape recovers without a restart', () => {
    reset(321)
    p2p.recovering = 321
    p2p.pendingRequests = null
    p2p._recoverTicking = false

    p2p.refresh()
    assert.strictEqual(p2p.recovering, false,
        'the silent-node deadlock must clear on the next watchdog tick')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
