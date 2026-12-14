// == R33: FF_FETCH / FF_BLOCK must be validated and rate limited ==
// node test/ff-message-validation.js
//
// The relay added by R26 forwards FF_FETCH (t:8) and FF_BLOCK (t:9) to every
// other socket, but neither type was validated before forwarding and neither was
// in `isRateLimited()`. One peer could therefore drive this node's outbound
// traffic without bound, and an FF_BLOCK was forwarded before anything about it
// was checked -- the same shape as R17 on NEW_BLOCK.
//
// The signed-block cases use real secp256k1 signatures, so the gate is exercised
// as it runs in production rather than through a stub.

const assert = require('assert')
const secp256k1 = require('secp256k1')
const crypto = require('crypto')

// Keep the per-socket budget small so the flooding case is a handful of frames.
process.env.P2P_MSG_RATE_MAX = '5'
// R40: the relay budget is exercised in test/ff-fetch-relay-budget.js. Keep it
// high here so these cases measure the validation/relay filter only.
process.env.P2P_FF_RELAY_RATE_MAX = '50'

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
global.config = {
    b58Alphabet: B58,
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => global.config
}
const bs58 = require('base-x')(B58)

let MINER_PRIV
do MINER_PRIV = crypto.randomBytes(32)
while (!secp256k1.privateKeyVerify(MINER_PRIV))
const MINER_PUB = bs58.encode(secp256k1.publicKeyCreate(MINER_PRIV))

let headId = 100
global.chain = {
    schedule: { shuffle: [{ name: 'miner1', pub_leader: MINER_PUB }, { name: 'miner2', pub_leader: MINER_PUB }] },
    recentBlocks: [],
    getLatestBlock: () => ({ _id: headId, hash: 'head-hash' }),
    leaderLadder: () => ['miner1', 'miner2'],
    calculateHashForBlock: (b, strip) => {
        const copy = Object.assign({}, b)
        if (strip) { delete copy.hash; delete copy.signature }
        return crypto.createHash('sha256').update(JSON.stringify(copy)).digest('hex')
    },
    markCatchUp: () => {},
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}

const logs = []
global.logr = {
    info() {}, warn: (m) => logs.push(String(m)), debug() {}, error: (m) => logs.push(String(m)),
    cons: (m) => logs.push(String(m)), trace() {}, fatal() {}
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

const rounds = []
global.consensus = {
    findPossBlockByHash: () => null,
    round: (r, block) => rounds.push(block),
    handleForceFinalizeProposal: () => {},
    verifySignature: (m, cb) => cb(true)
}

function peer(name) {
    const sent = []
    let onMessage = null
    return {
        name,
        sent,
        closed: false,
        node_status: { head_block: headId, origin_block: global.config.originHash },
        challengeHash: 'c',
        sentUs: [],
        send(data) { sent.push(JSON.parse(data)) },
        close() { this.closed = true },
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
    logs.length = 0
    rounds.length = 0
    p2p.ffFetchRelayed = new Map()
    p2p.ffBlockRelayed = new Map()
    p2p.ffProposalHashes = new Map()
    const sender = peer('attacker')
    const otherA = peer('peerA')
    const otherB = peer('peerB')
    for (const p of [sender, otherA, otherB]) p2p.messageHandler(p)
    p2p.sockets = [sender, otherA, otherB]
    p2p.recovering = false
    global.consensus.findPossBlockByHash = () => null
    return { sender, otherA, otherB }
}

function relaysToOthers(otherA, otherB, t) {
    return otherA.sent.concat(otherB.sent).filter(m => m.t === t).length
}

function fetchMsg(d) {
    return { t: 8, s: { n: 'attacker', s: 'sig', p: 'pubkey' }, d }
}

// R40: mark hashes as observed in a signed proposal for this height.
function observe(height, hashes) {
    p2p.noteForceFinalizeProposal({ d: { height, hashes } })
}

// A block whose header hash is the hash of its own body and which carries a real
// signature by the scheduled miner.
function signedBlock(overrides) {
    const b = Object.assign({
        _id: headId + 1,
        phash: 'head-hash',
        timestamp: Date.now(),
        txs: [],
        miner: 'miner1'
    }, overrides || {})
    if (!b.hash) b.hash = global.chain.calculateHashForBlock(b, true)
    if (!b.signature)
        b.signature = bs58.encode(secp256k1.ecdsaSign(Buffer.from(b.hash, 'hex'), MINER_PRIV).signature)
    return b
}

console.log('=== R33: FF message validation ===\n')

console.log('--- FF_FETCH: malformed or irrelevant requests are not relayed ---')

test('no height is rejected', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver(fetchMsg({ hashes: ['aa'] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 0)
})

test('a non-integer height is rejected', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver(fetchMsg({ height: '101', hashes: ['aa'] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 0)
})

test('a height we already applied is rejected', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver(fetchMsg({ height: headId, hashes: ['aa'] }))
    sender.deliver(fetchMsg({ height: headId - 5, hashes: ['aa'] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 0)
})

test('a far-future height is rejected', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver(fetchMsg({ height: headId + 50, hashes: ['aa'] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 0)
})

test('an empty or non-string hash list is rejected', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver(fetchMsg({ height: headId + 1, hashes: [] }))
    sender.deliver(fetchMsg({ height: headId + 1, hashes: [42] }))
    sender.deliver(fetchMsg({ height: headId + 1, hashes: [''] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 0)
})

test('a relevant request is relayed', () => {
    const { otherA, otherB, sender } = reset()
    observe(headId + 1, ['aa'])
    sender.deliver(fetchMsg({ height: headId + 1, hashes: ['aa'] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 2, 'one per other socket')
    assert.strictEqual(sender.sent.filter(m => m.t === 8).length, 0, 'never back to the sender')
})

test('an FF_FETCH is served from ffProposals when possBlocks lacks it', () => {
    const { sender } = reset()
    const block = signedBlock()
    global.consensus.ffBlockOf = (height, hash) =>
        height === block._id && hash === block.hash ? block : null
    try {
        sender.deliver(fetchMsg({ height: block._id, hashes: [block.hash] }))
        const replies = sender.sent.filter(m => m.t === 9)
        assert.strictEqual(replies.length, 1, 'the proposal-held candidate must be served')
        assert.strictEqual(replies[0].d.hash, block.hash)
    } finally {
        delete global.consensus.ffBlockOf
    }
})

test('an oversized hash list is capped before relaying', () => {
    const { otherA, sender } = reset()
    const many = []
    for (let i = 0; i < 500; i++) many.push('h' + i)
    observe(headId + 1, many)
    sender.deliver(fetchMsg({ height: headId + 1, hashes: many }))
    const relayed = otherA.sent.filter(m => m.t === 8)
    assert.strictEqual(relayed.length, 1)
    assert.ok(relayed[0].d.hashes.length <= (global.config.leaders * 2),
        'the relayed list must be capped, got ' + relayed[0].d.hashes.length)
})

console.log('\n--- FF_BLOCK: an unvalidated block is never forwarded ---')

test('a block with no hash is not forwarded and never reaches consensus', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver({ t: 9, d: { _id: headId + 1, miner: 'miner1' } })
    assert.strictEqual(relaysToOthers(otherA, otherB, 9), 0)
    assert.strictEqual(rounds.length, 0)
})

test('a block at the wrong height is not forwarded', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver({ t: 9, d: signedBlock({ _id: headId + 7 }) })
    assert.strictEqual(relaysToOthers(otherA, otherB, 9), 0)
    assert.strictEqual(rounds.length, 0)
})

test('an unsigned block is not forwarded', () => {
    const { otherA, otherB, sender } = reset()
    const b = signedBlock()
    delete b.signature
    sender.deliver({ t: 9, d: b })
    assert.strictEqual(relaysToOthers(otherA, otherB, 9), 0)
    assert.strictEqual(rounds.length, 0)
})

test('a block signed by the wrong key is not forwarded', () => {
    const { otherA, otherB, sender } = reset()
    const b = signedBlock()
    b.signature = bs58.encode(crypto.randomBytes(64))
    sender.deliver({ t: 9, d: b })
    assert.strictEqual(relaysToOthers(otherA, otherB, 9), 0)
    assert.strictEqual(rounds.length, 0)
})

test('a block from a miner with no turn at that height is not forwarded', () => {
    const { otherA, otherB, sender } = reset()
    global.chain.leaderLadder = () => ['miner2']
    try {
        sender.deliver({ t: 9, d: signedBlock({ miner: 'miner1' }) })
        assert.strictEqual(relaysToOthers(otherA, otherB, 9), 0)
        assert.strictEqual(rounds.length, 0)
    } finally {
        global.chain.leaderLadder = () => ['miner1', 'miner2']
    }
})

test('a block whose body does not match its hash is not forwarded', () => {
    const { otherA, otherB, sender } = reset()
    const b = signedBlock()
    // Corrupt the body AFTER signing: the header hash and signature still cover
    // the original body, which is exactly the R19 poison.
    b.txs = [{ hash: 'injected', type: 'transfer' }]
    sender.deliver({ t: 9, d: b })
    assert.strictEqual(relaysToOthers(otherA, otherB, 9), 0,
        'a corrupted body must never leave this node')
})

test('a fully valid block is forwarded and reaches consensus', () => {
    const { otherA, otherB, sender } = reset()
    sender.deliver({ t: 9, d: signedBlock() })
    assert.strictEqual(relaysToOthers(otherA, otherB, 9), 2, 'one per other socket')
    assert.strictEqual(sender.sent.filter(m => m.t === 9).length, 0, 'never back to the sender')
    assert.strictEqual(rounds.length, 1, 'consensus sees it exactly once')
})

console.log('\n--- rate limiting (t:8 and t:9 are now budgeted) ---')

test('flooding FF_FETCH closes the socket and bounds the outbound relay', () => {
    const { otherA, sender } = reset()
    const cap = 5 // P2P_MSG_RATE_MAX above
    const hashes = []
    for (let i = 0; i < cap * 4; i++) hashes.push('h' + i)
    observe(headId + 1, hashes)
    for (let i = 0; i < cap * 4; i++)
        sender.deliver(fetchMsg({ height: headId + 1, hashes: ['h' + i] }))
    assert.strictEqual(sender.closed, true, 'the flooding socket must be closed')
    const outbound = otherA.sent.filter(m => m.t === 8).length
    assert.ok(outbound <= cap,
        'outbound relays must be bounded by the socket budget, got ' + outbound)
})

test('flooding FF_BLOCK closes the socket', () => {
    const { sender } = reset()
    const cap = 5
    for (let i = 0; i < cap * 4; i++) sender.deliver({ t: 9, d: signedBlock() })
    assert.strictEqual(sender.closed, true, 'the flooding socket must be closed')
})

test('a throttled frame is not processed at all', () => {
    const { otherA, sender } = reset()
    const cap = 5
    const first = ['x0', 'x1', 'x2', 'x3', 'x4']
    observe(headId + 1, first)
    for (let i = 0; i < cap; i++) sender.deliver(fetchMsg({ height: headId + 1, hashes: [first[i]] }))
    const before = otherA.sent.filter(m => m.t === 8).length
    // Every further frame is dropped by the limiter before reaching the handler.
    for (let i = 0; i < 20; i++) sender.deliver(fetchMsg({ height: headId + 1, hashes: ['y' + i] }))
    assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, before,
        'no relay may happen after the budget is exhausted')
})

console.log('\n--- R40: relay filtering and rate-limit isolation ---')

test('unproposed hashes are neither relayed nor added to the dedupe', () => {
    const { otherA, otherB, sender } = reset()
    observe(headId + 1, ['proposed'])
    sender.deliver(fetchMsg({ height: headId + 1, hashes: ['arbitrary'] }))
    assert.strictEqual(relaysToOthers(otherA, otherB, 8), 0)
    assert.strictEqual(p2p.ffFetchRelayed.size, 0,
        'an unproposed hash must not consume the relay dedupe')
    sender.deliver(fetchMsg({ height: headId + 1, hashes: ['arbitrary', 'proposed'] }))
    const relayed = otherA.sent.filter(m => m.t === 8)
    assert.strictEqual(relayed.length, 1)
    assert.deepStrictEqual(relayed[0].d.hashes, ['proposed'],
        'only the observed hash may be forwarded')
})

test('FF relay traffic has a budget separate from consensus/block traffic', () => {
    const { sender } = reset()
    const cap = 5
    // Exhaust the general budget with block/consensus frames.
    for (let i = 0; i < cap; i++)
        assert.strictEqual(sender.isRateLimited(4), false, 'general frame ' + i)
    assert.strictEqual(sender.isRateLimited(4), true, 'general budget exhausted')
    // The FF counter is untouched and still admits its own budget.
    for (let i = 0; i < cap; i++)
        assert.strictEqual(sender.isRateLimited(8), false, 'FF frame ' + i)
    assert.strictEqual(sender.isRateLimited(8), true, 'FF budget exhausted')
})

test('a relayed fetch does not consume the destination socket budget', () => {
    const { otherA, sender } = reset()
    observe(headId + 1, ['aa'])
    sender.deliver(fetchMsg({ height: headId + 1, hashes: ['aa'] }))
    assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 1)
    // sendJSON() must never touch the destination's INBOUND counters.
    assert.strictEqual(otherA.ffCount || 0, 0, 'outbound relay must not touch the peer FF count')
    assert.strictEqual(otherA.msgCount || 0, 0, 'outbound relay must not touch the peer general count')
    for (let i = 0; i < 5; i++)
        assert.strictEqual(otherA.isRateLimited(8), false, 'destination FF budget still fresh')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
