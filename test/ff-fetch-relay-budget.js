// == R40: FF_FETCH relay whitelist and per-origin relay budget ==
// node test/ff-fetch-relay-budget.js
//
// R26 relays an FF_FETCH the hub cannot serve, so a sibling can answer. That
// made the hub an amplifier: any peer could send arbitrary hashes just under its
// per-socket limit and force the hub to forward fresh hashes on every link.
//
// R40 fixes two sides of that:
//   1. a forwarded FF_FETCH may only carry hashes observed in a
//      signature-verified FORCE_FINALIZE proposal for that height;
//   2. relaying somebody else's request has its own small per-origin budget.
//
// This file pins the budget. The hash whitelist is covered in
// test/ff-message-validation.js and test/force-finalize-relay.js.

const assert = require('assert')

// High inbound budgets: this file must measure the RELAY budget, not the
// per-socket inbound limiter.
process.env.P2P_MSG_RATE_MAX = '1000'
process.env.P2P_FF_MSG_RATE_MAX = '1000'
process.env.P2P_FF_RELAY_RATE_MAX = '3'

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => global.config
}
let headId = 100
global.chain = {
    schedule: { shuffle: [] },
    recentBlocks: [],
    getLatestBlock: () => ({ _id: headId, hash: 'head-hash' }),
    leaderLadder: () => [],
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

global.consensus = { findPossBlockByHash: () => null }

function peer(name) {
    const sent = []
    let onMessage = null
    return {
        name,
        sent,
        node_status: { head_block: headId, origin_block: global.config.originHash },
        challengeHash: 'c',
        sentUs: [],
        send(data) { sent.push(JSON.parse(data)) },
        close() {},
        _socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) { if (event === 'message') onMessage = fn },
        deliver(frame) { if (onMessage) onMessage(JSON.stringify(frame)) }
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
    headId = 100
    p2p.ffFetchRelayed = new Map()
    p2p.ffBlockRelayed = new Map()
    p2p.ffProposalHashes = new Map()
    global.consensus.findPossBlockByHash = () => null
    const originA = peer('originA')
    const originB = peer('originB')
    const dst1 = peer('dst1')
    const dst2 = peer('dst2')
    for (const p of [originA, originB, dst1, dst2]) p2p.messageHandler(p)
    p2p.sockets = [originA, originB, dst1, dst2]
    p2p.recovering = false
    return { originA, originB, dst1, dst2 }
}

function observe(height, hashes) {
    p2p.noteForceFinalizeProposal({ d: { height, hashes } })
}

function fetchMsg(height, hash) {
    return { t: 8, s: { n: 'x', s: 'sig', p: 'pubkey' }, d: { height, hashes: [hash] } }
}

function relaysTo(dst) {
    return dst.sent.filter(m => m.t === 8).length
}

console.log('=== R40: FF_FETCH relay budget ===\n')

test('one origin cannot exceed the per-origin relay budget', () => {
    const { originA, dst1 } = reset()
    const hashes = []
    for (let i = 0; i < 10; i++) hashes.push('a' + i)
    observe(headId + 1, hashes)
    for (let i = 0; i < 10; i++) originA.deliver(fetchMsg(headId + 1, 'a' + i))
    assert.strictEqual(relaysTo(dst1), 3,
        'only the relay budget may be forwarded, got ' + relaysTo(dst1))
})

test('a second origin has its own relay budget', () => {
    const { originA, originB, dst1 } = reset()
    observe(headId + 1, ['a0', 'a1', 'a2'])
    for (const h of ['a0', 'a1', 'a2']) originA.deliver(fetchMsg(headId + 1, h))
    assert.strictEqual(relaysTo(dst1), 3, 'first origin exhausts its own budget')

    observe(headId + 1, ['b0', 'b1', 'b2', 'b3'])
    for (const h of ['b0', 'b1', 'b2']) originB.deliver(fetchMsg(headId + 1, h))
    assert.strictEqual(relaysTo(dst1), 6,
        'a different origin must not be charged for the first one, got ' + relaysTo(dst1))
})

test('the relay budget resets after its window', () => {
    const { originA, dst1 } = reset()
    observe(headId + 1, ['c0', 'c1', 'c2', 'c3', 'c4'])
    const realNow = Date.now
    try {
        for (const h of ['c0', 'c1', 'c2', 'c3']) originA.deliver(fetchMsg(headId + 1, h))
        assert.strictEqual(relaysTo(dst1), 3, 'budget exhausted in the first window')
        Date.now = () => realNow() + 1500
        originA.deliver(fetchMsg(headId + 1, 'c3'))
        assert.strictEqual(relaysTo(dst1), 4, 'a fresh window allows one more relay')
    } finally {
        Date.now = realNow
    }
})

test('forwarded traffic does not consume the destination socket budget', () => {
    const { originA, dst1 } = reset()
    observe(headId + 1, ['d0', 'd1', 'd2'])
    for (const h of ['d0', 'd1', 'd2']) originA.deliver(fetchMsg(headId + 1, h))
    assert.strictEqual(relaysTo(dst1), 3)
    // sendJSON() is outbound: it must never advance the destination's INBOUND
    // counters (neither the FF one nor the general one).
    assert.strictEqual(dst1.ffCount, 0, 'relay must not touch the peer FF count')
    assert.strictEqual(dst1.msgCount, 0, 'relay must not touch the peer general count')
    assert.strictEqual(dst1.isRateLimited(8), false,
        'the destination still has its full inbound FF budget')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
