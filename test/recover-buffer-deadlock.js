// == R27: recover() must not deadlock when the replay buffer is full ==
// node test/recover-buffer-deadlock.js
//
// `recover()` bails out when the replay buffer is saturated:
//
//     if (keys(recoveredBlocks).length + recoveringBlocks.length > max_blocks_buffer) return
//
// That return is a DEAD END. Nothing re-arms recovery afterwards: `refresh()`
// returns early while `p2p.recovering` is truthy and nothing is stalled, so the
// watchdog never kicks it again. Once the buffer fills, the node is stranded at
// its head forever while its peers keep advancing.
//
// Observed on the 2026-12-08 drill run: standby1 and standby2 sat at height 131
// while the network was at 361. Both had a live socket, a correct peer view
// (`/peers` showed the hub at 361) and one candidate sitting in possBlocks — they
// simply never asked for anything again.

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

let headId = 131
const peerHead = 361
global.chain = {
    getLatestBlock: () => ({ _id: headId, hash: 'h' + headId }),
    recentBlocks: [],
    markCatchUp: () => {},
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}

const warnings = []
global.logr = {
    info() {}, warn: (m) => warnings.push(m), debug() {}, error() {},
    cons() {}, trace() {}, fatal() {}
}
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
    headId = 131
    sent.length = 0
    warnings.length = 0
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p._drainAt = null
    // The R32 drain branch applies head+1 through addRecursive(); this harness
    // stubs the transport, so pin the call instead of exercising chain.js.
    p2p.addRecursive = (block) => { p2p.recoveredBlocks && delete p2p.recoveredBlocks[block._id] }
    p2p.sockets = [fakeSocket(peerHead)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p.recoverAttempt = 0
    p2p._recoverTicking = false
}

console.log('=== R27: recover() buffer deadlock ===\n')

test('a saturated buffer must not strand recovery permanently', () => {
    reset()
    // Fill the replay buffer past max_blocks_buffer (100), leaving a GAP at
    // head+1 so the R32 drain branch cannot apply anything: this test is about
    // the retry being armed, not about draining.
    for (let h = 133; h < 133 + 120; h++) p2p.recoveredBlocks[h] = { _id: h }
    p2p.recovering = headId

    p2p.recover()
    assert.strictEqual(sent.filter(m => m.t === 5).length, 0,
        'a full buffer correctly suppresses an immediate request')

    // The node must still schedule a retry: silence here is the deadlock.
    assert.ok(p2p.recoverRetryTimeout || p2p._recoverTicking,
        'recovery must be re-armed instead of abandoned')
})

test('once the buffer drains, recovery resumes by itself', () => {
    reset()
    for (let h = 132; h < 132 + 120; h++) p2p.recoveredBlocks[h] = { _id: h }
    p2p.recovering = headId
    p2p.recover()

    // Simulate the drain (blocks applied or discarded) AND stop the retry the
    // first call armed, so this test measures the drain path and not the timer.
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p.recoveredBlocks = {}
    p2p.recoveringBlocks = []
    p2p._recoverTicking = false
    p2p.recover()
    // recover() schedules the QUERY_BLOCK batch on setTimeout, so assert on the
    // cursor it advanced rather than on frames already flushed.
    assert.strictEqual(p2p.recovering, headId + 1, 'the cursor must advance to head+1')
    assert.ok(p2p._recoverTicking, 'a request batch must be in flight')
    assert.ok(p2p.pendingRequests && p2p.pendingRequests.has(headId + 1),
        'the request must be tracked so a lost reply can time out')
})

test('refresh() re-arms recovery when the previous attempt was abandoned', () => {
    reset()
    for (let h = 132; h < 132 + 120; h++) p2p.recoveredBlocks[h] = { _id: h }
    p2p.recovering = headId
    p2p.recover()
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p._recoverTicking = false
    const cursorBefore = p2p.recovering

    p2p.refresh()
    p2p.recoveredBlocks = {}
    p2p.recoveringBlocks = []
    p2p._recoverTicking = false
    p2p.recovering = headId
    p2p.refresh()
    assert.ok(p2p.recovering > cursorBefore,
        'the watchdog must resume recovery once the buffer is free')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
