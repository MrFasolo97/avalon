// == R28: a stale pending request must not veto the recovery watchdog ==
// node test/recover-stale-pending.js
//
// `refresh()` decides whether to nudge recovery with:
//
//     const inFlight = pendingRequests && pendingRequests.size > 0
//     const abandoned = !!recovering && !inFlight && !_recoverTicking
//     if (recovering && !force && !recoveryStalled && !abandoned) return
//
// A pending request for a height at or below the head is never cleared:
// `oldestStalledRequest()` skips it (`if (height <= head) continue`), so
// `recoveryStalled` stays false, while its presence keeps `inFlight` true and
// therefore `abandoned` false. Every branch says "nothing to do", the watchdog
// returns, and `recover()` is never called again.
//
// Observed on the 2026-12-09 local matrix run: bootstrap frozen at height 246
// with three peers at 247, ZERO `query block` lines in 30 minutes and no
// "Catching up with network" at all — the stall the whole drill suite cascaded
// on. The node had applied 246 but still held a pending entry for it.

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

let headId = 246
const peerHead = 247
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

function reset() {
    headId = 246
    sent.length = 0
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p.sockets = [fakeSocket(peerHead)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p.recoverAttempt = 0
    p2p._recoverTicking = false
    // A truthy timestamp far in the past: 0 would be falsy and the code's
    // `(headChangedAt || Date.now())` would treat the node as freshly active.
    p2p.headChangedAt = Date.now() - 120000
    p2p.lastRefreshHead = headId
}

console.log('=== R28: stale pending request vs watchdog ===\n')

test('a pending entry at the head does not block the watchdog', () => {
    reset()
    p2p.recovering = headId
    // A request recorded for the height we already applied.
    p2p.pendingRequests = new Map([[headId, Date.now()]])

    p2p.refresh()
    assert.ok(p2p.recovering > headId,
        'the watchdog must resume recovery instead of returning forever')
})

test('a pending entry above the head is still honoured as in-flight', () => {
    reset()
    p2p.recovering = headId
    // Fresh request for head+1: recovery is genuinely working, leave it alone.
    p2p.pendingRequests = new Map([[headId + 1, Date.now()]])
    p2p._recoverTicking = true

    const before = p2p.recovering
    p2p.refresh()
    assert.strictEqual(p2p.recovering, before,
        'an in-flight request must not be trampled by the watchdog')
})

test('recover() prunes pending entries at or below the head', () => {
    reset()
    p2p.recovering = headId
    p2p.pendingRequests = new Map([[headId - 3, Date.now()], [headId, Date.now()]])

    p2p.recover()
    assert.ok(!p2p.pendingRequests || !p2p.pendingRequests.has(headId),
        'an entry for an applied height must be pruned')
})

test('the observed 246/247 stall now recovers', () => {
    reset()
    // Exact shape from the drill run: head 246, peer at 247, recovering=246,
    // a stale entry for 246, nothing ticking. In production ONLY the watchdog
    // calls recover(), so the test must not call it directly — doing so would
    // hide the deadlock.
    p2p.recovering = 246
    p2p.pendingRequests = new Map([[246, Date.now() - 60000]])
    p2p._recoverTicking = false

    p2p.refresh()
    assert.ok(p2p.recovering >= 247,
        'the watchdog must advance recovery past the stalled height')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
