/* eslint-disable no-magic-numbers */
// == R20: mineBlock() must count PEER votes, and re-broadcast a kept proposal ==
// node test/mine-block-cap.js
//
// endRound() records the producer's own name in possBlock[round] the moment it
// broadcasts its vote, so a raw vote count is >= 1 almost immediately. The cap
// in mineBlock() therefore never fired: the leader kept its candidate even when
// nobody else had seen it. And when it did keep one, it returned silently,
// leaving peers that had restarted (and lost their in-memory candidates) with no
// way to learn about it.
//
// Two behaviours are pinned here:
//   1. only votes from OTHER nodes count toward "keep the candidate";
//   2. keeping it re-broadcasts it instead of returning without a word.

const assert = require('assert')

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5, blockTime: 3000, consensusRounds: 2,
    maxTxPerBlock: 200, jsonMaxBytes: 60000,
    read: () => global.config
}

global.logr = {
    info() {}, warn() {}, debug() {}, error() {},
    trace() {}, fatal() {}, cons() {}, econ() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

process.env.NODE_OWNER = 'miner1'

const broadcasts = []

global.chain = {
    worker: null,
    recentBlocks: [],
    shuttingDown: false,
    getLatestBlock: () => ({ _id: 100, hash: 'h100', timestamp: Date.now() }),
    leaderLadder: () => ['miner1', 'miner2', 'miner3', 'miner4', 'miner5'],
    // canMineBlock() pre-validates; mineBlock() then re-executes txs. Both are
    // stubbed so the test is about the cap, not about block production.
    isValidNewBlock: (b, a, c, cb) => cb(true),
    executeBlockTransactions: (b, v, cb) => cb([], 0, 0),
    hashAndSignBlock: (b) => Object.assign({}, b, { hash: 'h101', signature: 'sig' }),
    scheduleForceFinalize: () => {},
    addPendingBlock: () => {},
    isEarlyCheckSkipped: () => false,
    calculateHashForBlock: () => 'h101'
}

global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.leaderStats = { reset: () => {} }
global.leaderHealth = { processBlock: () => {}, persistCheckpoint: () => Promise.resolve(true) }
global.blocks = { isOpen: false }
global.transaction = { pool: [], removeFromPool: () => {} }

global.p2p = {
    recovering: false,
    broadcastBlock: (b) => broadcasts.push(b),
    addRecursive: () => {},
    recordBlockFailure: () => {}
}

// A fresh candidate for height 101 produced by THIS node.
function candidate() {
    return { _id: 101, miner: 'miner1', timestamp: Date.now() + 3000, txs: [], phash: 'h100' }
}

// chain.js resolves `consensus` as an implicit global that main.js assigns; the
// test must provide it BEFORE requiring chain.js.
global.consensus = {
    possBlocks: [],
    processed: [],
    queue: [],
    heightSeen: {},
    commitRetry: {},
    finalizing: false,
    activeLeaders: () => ['miner1', 'miner2', 'miner3', 'miner4', 'miner5'],
    eligibleLeaders: () => ['miner1', 'miner2', 'miner3', 'miner4', 'miner5'],
    isActive: () => true,
    scheduleForceFinalize: () => {},
    cancelForceFinalize: () => {},
    round: () => {},
    endRound: () => {},
    tryNextStep: () => {},
    pruneStaleCandidates: () => {}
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

// Drive the cap directly: put a candidate in possBlocks, then run one mine
// attempt and observe whether it was replaced and/or re-broadcast.
function mineWithOwnCandidate(voters) {
    broadcasts.length = 0
    const block = candidate()
    const possBlock = { block: block, 0: voters.slice(), 1: [] }
    consensus.possBlocks = [possBlock]

    const chain = require('../src/chain')
    chain.canMineBlock = (cb) => cb(null, candidate())

    let called = false
    chain.mineBlock(() => { called = true })
    return { block, possBlock, called }
}

console.log('=== R20: mineBlock self-proposal cap ===\n')

console.log('--- replace when only OUR OWN vote exists ---')

test('a candidate voted only by ourselves is replaced', () => {
    const before = consensus.possBlocks
    const { possBlock } = mineWithOwnCandidate(['miner1'])
    // Our own name alone must not keep it: it is dropped and a new one produced.
    assert.ok(!consensus.possBlocks.includes(possBlock),
        'the own-voted candidate must be replaced')
    assert.notStrictEqual(consensus.possBlocks, before)
    assert.strictEqual(broadcasts.length, 0,
        'replacing must not re-broadcast the discarded candidate')
})

test('a candidate with no votes at all is replaced', () => {
    const { possBlock } = mineWithOwnCandidate([])
    assert.ok(!consensus.possBlocks.includes(possBlock),
        'an unvoted candidate must be replaced')
})

console.log('\n--- keep and re-broadcast when a PEER voted ---')

test('a candidate with a peer vote is kept', () => {
    const { possBlock } = mineWithOwnCandidate(['miner1', 'miner2'])
    assert.ok(consensus.possBlocks.includes(possBlock),
        'a peer-voted candidate must be kept')
})

test('a kept candidate is re-broadcast to the network', () => {
    const { block } = mineWithOwnCandidate(['miner1', 'miner2'])
    assert.strictEqual(broadcasts.length, 1,
        'the kept candidate must be re-broadcast exactly once')
    assert.strictEqual(broadcasts[0], block,
        'the re-broadcast payload is the kept block')
})

test('a peer vote in the COMMIT round also keeps the candidate', () => {
    broadcasts.length = 0
    const block = candidate()
    const possBlock = { block: block, 0: ['miner1'], 1: ['miner3'] }
    consensus.possBlocks = [possBlock]
    const chain = require('../src/chain')
    chain.canMineBlock = (cb) => cb(null, candidate())
    chain.mineBlock(() => {})
    assert.ok(consensus.possBlocks.includes(possBlock),
        'a peer COMMIT vote counts too')
    assert.strictEqual(broadcasts.length, 1)
})

console.log('\n--- recovery and observers ---')

test('nothing is re-broadcast while recovering', () => {
    global.p2p.recovering = 500
    try {
        const { possBlock } = mineWithOwnCandidate(['miner1', 'miner2'])
        assert.strictEqual(broadcasts.length, 0,
            'a recovering node must not re-broadcast')
        assert.ok(consensus.possBlocks.includes(possBlock),
            'but the candidate is still kept')
    } finally {
        global.p2p.recovering = false
    }
})

test('a duplicate vote from the same peer is not counted twice', () => {
    // Two entries for the same peer still mean "a peer has seen it".
    const { possBlock } = mineWithOwnCandidate(['miner1', 'miner2', 'miner2'])
    assert.ok(consensus.possBlocks.includes(possBlock))
    assert.strictEqual(broadcasts.length, 1)
})

console.log('\n--- singleVote compatibility ---')

test('the cap is independent of the singleVote gate', () => {
    // castVote() may refuse our own vote under singleVote, in which case our
    // name never lands in possBlock[round]. The cap must still replace on zero
    // peer votes and keep on a peer vote — it only ever looks at OTHER names.
    const { possBlock } = mineWithOwnCandidate(['miner2'])
    assert.ok(consensus.possBlocks.includes(possBlock),
        'a peer vote keeps it even when our own vote was refused')
    assert.strictEqual(broadcasts.length, 1)

    const empty = mineWithOwnCandidate([])
    assert.ok(!consensus.possBlocks.includes(empty.possBlock),
        'no peer vote replaces it')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
