// == R17: NEW_BLOCK must be validated BEFORE it is relayed or trusted ==
// node test/new-block-relay.js
//
// The handler used to relay every unsolicited block to all peers whose head was
// below `block._id`, and to store `block._id` into that peer's node_status,
// BEFORE any validation. One malicious peer could therefore send a block with
// _id 10^12 (or garbage) and make honest nodes flood each other — saturating the
// per-node rate limit until they disconnected each other — and could also move
// the peer's advertised head, poisoning recover().

const assert = require('assert')
const secp256k1 = require('secp256k1')

// --- globals required by p2p.js -------------------------------------------
global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => global.config
}
const bs58 = require('base-x')(global.config.b58Alphabet)

let MINER_PRIV
do MINER_PRIV = require('crypto').randomBytes(32)
while (!secp256k1.privateKeyVerify(MINER_PRIV))
const MINER_PUB = secp256k1.publicKeyCreate(MINER_PRIV)
const MINER_PUB_B58 = bs58.encode(MINER_PUB)

let headId = 100
// The body hash the node recomputes. `validBlock()` signs this exact value, so a
// test can corrupt the body while keeping a valid header hash+signature (R19).
const crypto = require('crypto')
function bodyHashOf(b) {
    const copy = Object.assign({}, b)
    delete copy.hash
    delete copy.signature
    return crypto.createHash('sha256').update(JSON.stringify(copy)).digest('hex')
}
global.chain = {
    schedule: { shuffle: [{ name: 'miner1', pub_leader: MINER_PUB_B58 }] },
    recentBlocks: [],
    getLatestBlock: () => ({ _id: headId, hash: 'head-hash' }),
    leaderLadder: () => ['miner1'],
    calculateHashForBlock: (b, strip) => {
        const copy = Object.assign({}, b)
        if (strip) { delete copy.hash; delete copy.signature }
        return crypto.createHash('sha256').update(JSON.stringify(copy)).digest('hex')
    },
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

// Capture what would leave this node and what consensus was asked to do.
const relayed = []
const rounds = []
function peer(headBlock) {
    return {
        node_status: { head_block: headBlock, origin_block: global.config.originHash },
        challengeHash: 'c',
        sentUs: [],
        send(data) { relayed.push({ head: headBlock, msg: JSON.parse(data) }) },
        close() {},
        _socket: { remoteAddress: '127.0.0.1' }
    }
}

// consensus.round is stubbed: this test is about the relay gate, not consensus.
// p2p.js resolves it as a global, like the other stubs above. It mirrors the real
// contract: it receives the block and reports acceptance through cb(1).
let roundAccepted = true
global.consensus = {
    round: function (round, block, cb) {
        rounds.push(block)
        if (cb) cb(roundAccepted ? 1 : -1)
    }
}

let sender = null
let otherA = null
let otherB = null

function reset() {
    headId = 100
    relayed.length = 0
    rounds.length = 0
    roundAccepted = true
    sender = peer(100)
    otherA = peer(50)
    otherB = peer(60)
    p2p.sockets = [sender, otherA, otherB]
    p2p.relayedBlocks = null
    p2p.blockSenders = {}
    p2p.recovering = false
}

function sign(block) {
    block.signature = bs58.encode(secp256k1.ecdsaSign(Buffer.from(block.hash, 'hex'), MINER_PRIV).signature)
    return block
}

// A block whose header hash is the real hash of its own body (so the R19
// body-vs-hash check passes), signed by the scheduled miner.
function validBlock(overrides) {
    const b = Object.assign({
        _id: headId + 1,
        phash: 'head-hash',
        timestamp: Date.now(),
        txs: [],
        miner: 'miner1'
    }, overrides || {})
    b.hash = bodyHashOf(b)
    return sign(b)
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

console.log('=== R17: NEW_BLOCK relay gate ===\n')

console.log('--- rejects malformed / out-of-window proposals ---')

test('a block without a hash is not relayed and does not move the peer head', () => {
    reset()
    const original = sender.node_status.head_block
    p2p.handleNewBlock(sender, { d: { _id: headId + 1, miner: 'miner1', signature: 'x' } })
    assert.strictEqual(relayed.length, 0, 'nothing may be relayed')
    assert.strictEqual(rounds.length, 0, 'consensus must not see it')
    assert.strictEqual(sender.node_status.head_block, original, 'the peer head must not move')
})

test('a non-integer _id is rejected', () => {
    reset()
    p2p.handleNewBlock(sender, { d: { _id: '1000000000', hash: 'b'.repeat(64), miner: 'miner1', signature: 'x' } })
    assert.strictEqual(relayed.length, 0)
    assert.strictEqual(sender.node_status.head_block, 100)
})

test('a block at _id 10^12 is rejected and cannot poison the peer head', () => {
    reset()
    const forged = validBlock({ _id: 1000000000000 })
    p2p.handleNewBlock(sender, { d: forged })
    assert.strictEqual(relayed.length, 0, 'an out-of-window height must not be relayed')
    assert.strictEqual(rounds.length, 0, 'consensus must not see it')
    assert.strictEqual(sender.node_status.head_block, 100,
        'a forged height must not raise the tracked head (recover() would chase it)')
})

test('a block far in the past is rejected', () => {
    reset()
    p2p.handleNewBlock(sender, { d: validBlock({ _id: headId - 50 }) })
    assert.strictEqual(relayed.length, 0)
})

test('an invalid signature is rejected', () => {
    reset()
    const bad = validBlock()
    bad.signature = bs58.encode(secp256k1.ecdsaSign(Buffer.from('c'.repeat(64), 'hex'), MINER_PRIV).signature)
    p2p.handleNewBlock(sender, { d: bad })
    assert.strictEqual(relayed.length, 0, 'a block whose signature does not match hash is not relayed')
    assert.strictEqual(sender.node_status.head_block, 100)
})

test('a block from an unscheduled miner is rejected', () => {
    reset()
    p2p.handleNewBlock(sender, { d: validBlock({ miner: 'stranger' }) })
    assert.strictEqual(relayed.length, 0, 'the miner must be scheduled for that height')
})

console.log('\n--- accepts a valid proposal ---')

test('a valid block is relayed to peers behind, and not to the sender', () => {
    reset()
    const block = validBlock()
    p2p.handleNewBlock(sender, { d: block })

    assert.strictEqual(rounds.length, 1, 'consensus receives the block once')
    assert.strictEqual(relayed.length, 2, 'both peers behind the height receive it')
    assert.ok(!relayed.some(r => r.head === 100 && r.msg.d === block && false))
    assert.deepStrictEqual(relayed.map(r => r.head).sort(), [50, 60])
    assert.strictEqual(sender.node_status.head_block, headId + 1, 'the peer head advances once validated')
})

test('the same block from several peers is relayed only once', () => {
    reset()
    const block = validBlock()
    p2p.handleNewBlock(sender, { d: block })
    const afterFirst = relayed.length

    // The same hash arrives from two other peers.
    p2p.handleNewBlock(otherA, { d: block })
    p2p.handleNewBlock(otherB, { d: block })

    assert.strictEqual(afterFirst, 2)
    assert.strictEqual(relayed.length, 2, 'a duplicate hash must not be amplified')
    // R19: the relay dedupe must NOT gate consensus. Every copy is handed to
    // consensus.round(), which has its own hash dedupe (it returns early on a
    // known possBlock). Swallowing the re-delivery here is what left a block
    // marked-seen but never applied.
    assert.strictEqual(rounds.length, 3,
        'every copy reaches consensus; it dedupes internally')
})

test('a peer already at the height is not sent the block again', () => {
    reset()
    otherA.node_status.head_block = headId + 1
    p2p.handleNewBlock(sender, { d: validBlock() })
    assert.deepStrictEqual(relayed.map(r => r.head), [60],
        'only the peer still behind receives the relay')
})

console.log('\n--- bounded relay cache ---')

test('the relayed-hash cache stays bounded', () => {
    reset()
    for (let i = 0; i < 5000; i++) p2p.markBlockRelayed('h' + i)
    assert.ok(p2p.relayedBlocks.size <= 2048, 'the cache must stay bounded, size=' + p2p.relayedBlocks.size)
})

console.log('\n--- R19: corrupted body must not poison the dedupe ---')

test('a tampered body is dropped and does not block the genuine copy', () => {
    reset()
    const genuine = validBlock({ txs: [{ id: 'real-tx' }] })

    // Same header hash and signature as `genuine`, but the transactions differ:
    // sha256(body) no longer equals the header hash.
    const tampered = Object.assign({}, genuine, { txs: [{ id: 'forged-tx' }] })

    p2p.handleNewBlock(sender, { d: tampered })

    assert.strictEqual(relayed.length, 0, 'a corrupted body must never be relayed')
    assert.strictEqual(rounds.length, 1,
        'consensus still sees it (it re-validates and rejects the hash itself)')
    assert.ok(!p2p.alreadyRelayed(genuine.hash),
        'the tampered copy must NOT mark the hash as seen')

    // The genuine copy now arrives: it must be accepted and relayed.
    p2p.handleNewBlock(sender, { d: genuine })
    assert.strictEqual(relayed.length, 2,
        'the genuine copy is relayed to both peers behind')
    assert.ok(p2p.alreadyRelayed(genuine.hash), 'the genuine hash is now marked')
    assert.strictEqual(rounds.length, 2, 'consensus received the genuine copy too')
})

console.log('\n--- R19: recovering must not consume the relay dedupe ---')

test('a block during recovery is not marked as relayed', () => {
    reset()
    p2p.recovering = 501
    const block = validBlock()

    p2p.handleNewBlock(sender, { d: block })

    assert.ok(!p2p.alreadyRelayed(block.hash),
        'a block received while recovering must not enter the relay dedupe')
    assert.strictEqual(relayed.length, 0, 'nothing is relayed while recovering')

    // Once recovery finishes, the same block must be accepted and relayed.
    p2p.recovering = false
    p2p.handleNewBlock(sender, { d: block })

    assert.ok(p2p.alreadyRelayed(block.hash), 'now it is marked as relayed')
    assert.strictEqual(relayed.length, 2, 'and it is relayed to both peers behind')
})

console.log('\n--- R19: only head+1 is accepted ---')

test('a block at head+2 is ignored (no window any more)', () => {
    reset()
    p2p.handleNewBlock(sender, { d: validBlock({ _id: headId + 2 }) })
    assert.strictEqual(relayed.length, 0, 'only head+1 may be relayed')
    assert.strictEqual(rounds.length, 0, 'consensus is not asked for a future height')
    assert.strictEqual(sender.node_status.head_block, 100, 'the peer head is untouched')
})

test('a block at head+1 during recovery still reaches consensus', () => {
    reset()
    p2p.recovering = 200
    const block = validBlock()
    p2p.handleNewBlock(sender, { d: block })
    assert.strictEqual(rounds.length, 1,
        'the relay dedupe must never gate consensus.round()')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
