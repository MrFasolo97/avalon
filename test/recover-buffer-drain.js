// == R32: a full replay buffer must DRAIN, not just retry ==
// node test/recover-buffer-drain.js
//
// The buffer-full branch used to return after arming a retry. That is not a
// recovery: with the buffer full, `recover()` exits BEFORE advancing the cursor,
// so `head+1` is never requested, so it never arrives, so nothing is ever
// applied — and the buffer can never shrink. The node sits on its head forever
// while the network advances.
//
// Measured on miner5 in the 2026-12-09 drill run: frozen at 103 while the network
// reached 260, 41 "Recovery buffer full (100)" retries, and `query block #104`
// never logged even once. R27 (which armed the retry) had removed the silence but
// not the deadlock.
//
// The fix: when the buffer is full and we already hold `head+1`, apply it. The
// apply path chains into the next contiguous block, so one call drains the run.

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

let headId = 103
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

let applied = []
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
    headId = 103
    applied = []
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p._drainAt = null
    p2p.sockets = [fakeSocket(260)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p.recoverAttempt = 0
    p2p._recoverTicking = false
    p2p.headChangedAt = Date.now() - 120000
    p2p.addRecursive = (block) => { applied.push(block._id) }
}

function fillBuffer(from, count) {
    for (let h = from; h < from + count; h++) p2p.recoveredBlocks[h] = { _id: h, hash: 'h' + h }
}

console.log('=== R32: replay buffer drain ===\n')

test('a full buffer with head+1 present drains it instead of waiting', () => {
    reset()
    p2p.recovering = headId
    // Exactly the observed shape: 120 entries, and the one we need is among them.
    fillBuffer(104, 120)

    p2p.recover()
    assert.deepStrictEqual(applied, [104],
        'recover() must apply head+1 when it is already in the buffer')
})

test('a full buffer WITHOUT head+1 still arms a retry (R27 behaviour kept)', () => {
    reset()
    p2p.recovering = headId
    // Gap at 104: the run starts at 105.
    fillBuffer(105, 120)

    p2p.recover()
    assert.deepStrictEqual(applied, [], 'nothing contiguous to apply')
    assert.ok(p2p.recoverRetryTimeout, 'the retry must still be armed')
})

test('the drain is rate-limited, so recover() cannot spin on the same block', () => {
    reset()
    p2p.recovering = headId
    fillBuffer(104, 120)

    p2p.recover()
    p2p.recover()
    p2p.recover()
    assert.deepStrictEqual(applied, [104],
        'one drain per second at most, no tight loop')
})

test('below the cap, recovery behaves exactly as before', () => {
    reset()
    p2p.recovering = headId
    fillBuffer(104, 10)

    p2p.recover()
    assert.deepStrictEqual(applied, [], 'the drain branch must not fire under the cap')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
