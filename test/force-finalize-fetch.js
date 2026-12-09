// == Force-finalize block fetch (Layer S/H) ==
// node test/force-finalize-fetch.js

const assert = require('assert')

// Stub globals used by consensus.js
if (typeof global.config === 'undefined')
    global.config = { b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz' }
if (typeof global.chain === 'undefined')
    global.chain = { getLatestBlock: () => ({ _id: 0, hash: 'genesis' }) }
if (typeof global.logr === 'undefined')
    global.logr = { debug: () => {}, cons: () => {}, warn: () => {}, error: () => {}, info: () => {} }
if (typeof global.p2p === 'undefined')
    global.p2p = { broadcast: () => {} }

const consensus = require('../src/consensus')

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
    consensus.possBlocks = []
    consensus.ffProposals = null
    delete consensus._ffFetchAt
}

console.log('=== Force-finalize fetch ===\n')

test('findPossBlockByHash returns null when queue empty', () => {
    reset()
    assert.strictEqual(consensus.findPossBlockByHash('abc'), null)
})

test('findPossBlockByHash finds a block by hash', () => {
    reset()
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'aaa', miner: 'alice' } },
        { block: { _id: 1, hash: 'bbb', miner: 'bob' } }
    ]
    const found = consensus.findPossBlockByHash('bbb')
    assert.ok(found)
    assert.strictEqual(found.block.miner, 'bob')
})

test('requestForceFinalizeBlocks broadcasts only missing hashes', () => {
    reset()
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'aaa', miner: 'alice' } }
    ]
    let broadcasted = null
    global.p2p.broadcast = (msg) => { broadcasted = msg }
    consensus.requestForceFinalizeBlocks(1, ['aaa', 'bbb', 'ccc'])
    assert.ok(broadcasted)
    assert.strictEqual(broadcasted.t, 8)
    assert.deepStrictEqual(broadcasted.d.hashes, ['bbb', 'ccc'])
})

test('requestForceFinalizeBlocks does nothing when all hashes are local', () => {
    reset()
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'aaa', miner: 'alice' } }
    ]
    let broadcasted = null
    global.p2p.broadcast = (msg) => { broadcasted = msg }
    consensus.requestForceFinalizeBlocks(1, ['aaa'])
    assert.strictEqual(broadcasted, null)
})

// R25: in a star topology the hub receives the same proposal from every miner
// in the same millisecond, so N identical fetches used to fire at once and the
// resulting t:8 storm tripped the per-socket rate limiter (137k warnings and
// 23 socket closes in five minutes during G12).
test('requestForceFinalizeBlocks coalesces duplicate calls for one hash', () => {
    reset()
    let calls = 0
    global.p2p.broadcast = () => { calls++ }
    consensus.requestForceFinalizeBlocks(7, ['aaa'])
    consensus.requestForceFinalizeBlocks(7, ['aaa'])
    consensus.requestForceFinalizeBlocks(7, ['aaa'])
    assert.strictEqual(calls, 1)
})

// The window must NOT be keyed on the height alone: two producers at one height
// is precisely the case FF_FETCH exists for, and suppressing the second hash
// inside the same second is what froze G12 at height 125.
test('requestForceFinalizeBlocks still fetches a different hash at the same height', () => {
    reset()
    const fetched = []
    global.p2p.broadcast = (msg) => { fetched.push.apply(fetched, msg.d.hashes) }
    consensus.requestForceFinalizeBlocks(7, ['aaa'])
    consensus.requestForceFinalizeBlocks(7, ['bbb'])
    assert.deepStrictEqual(fetched, ['aaa', 'bbb'])
})

test('requestForceFinalizeBlocks still fetches a different height immediately', () => {
    reset()
    const heights = []
    global.p2p.broadcast = (msg) => { heights.push(msg.d.height) }
    consensus.requestForceFinalizeBlocks(7, ['aaa'])
    consensus.requestForceFinalizeBlocks(8, ['bbb'])
    assert.deepStrictEqual(heights, [7, 8])
})

test('requestForceFinalizeBlocks fetches again once the window expires', () => {
    reset()
    let calls = 0
    global.p2p.broadcast = () => { calls++ }
    const realNow = Date.now
    consensus.requestForceFinalizeBlocks(7, ['aaa'])
    try {
        // Move the clock past the 1000 ms window.
        Date.now = () => realNow() + 5000
        consensus.requestForceFinalizeBlocks(7, ['aaa'])
    } finally {
        Date.now = realNow
    }
    assert.strictEqual(calls, 2)
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
