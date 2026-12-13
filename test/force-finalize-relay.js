// == R25: the force-finalize proposal must not echo back to its sender ==
// node test/force-finalize-relay.js
//
// The FORCE_FINALIZE (t:7) branch relayed every accepted proposal with
// broadcastNotSent(), but never recorded the proposal's signature on the
// receiving socket. `sentUs` was therefore empty for t:7, broadcastNotSent()
// skipped nobody, and the proposal went back out to the very socket it had just
// arrived on. Two peers then relayed the same signed message to each other
// forever.
//
// Measured on G12: 23k-6k rate-limit hits per second on the hub for 69 s, mass
// socket closes, re-handshakes, and the flood repeating on every reconnect.
//
// The fix records the signature exactly as the t:6 branch already does, so the
// echo is suppressed while a byte-identical RETRY (the case R24 restored) is
// still processed and counted.

const assert = require('assert')

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    msg_rate_max: 1000,
    read: () => global.config
}
global.logr = { info() {}, warn() {}, debug() {}, error() {}, cons() {}, trace() {}, fatal() {} }
require.cache[require.resolve('../src/logger')] = { exports: global.logr }
global.events = { emit() {} }
global.blocks = { isOpen: false }
global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.transaction = { isPoolFull: () => false }
global.chain = {
    schedule: { shuffle: [] },
    recentBlocks: [],
    getLatestBlock: () => ({ _id: 100, hash: 'head-hash' }),
    leaderLadder: () => [],
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}

process.env.NODE_OWNER = 'me'
process.env.NODE_OWNER_PUB = 'pub'

const p2p = require('../src/p2p.js')

const handled = []
global.consensus = {
    verifySignature: (message, cb) => cb(true),
    handleForceFinalizeProposal: (message) => handled.push(message)
}

// A peer socket that records every send and exposes the message handler so the
// test can drive an inbound frame exactly like a real socket would.
function peer(name) {
    const sent = []
    let onMessage = null
    return {
        name,
        sent,
        node_status: { head_block: 100, origin_block: global.config.originHash },
        challengeHash: 'c',
        sentUs: [],
        send(data) { sent.push(JSON.parse(data)) },
        close() {},
        _socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) { if (event === 'message') onMessage = fn },
        deliver(frame) { onMessage(JSON.stringify(frame)) },
        get handlerReady() { return !!onMessage }
    }
}

const PROPOSAL = {
    t: 7,
    s: { n: 'miner1', s: 'sig-abc', p: 'pubkey' },
    d: { height: 101, hashes: ['hash-a'], timestamp: Date.now() }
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
    handled.length = 0
    // R26 relay dedupe is process-wide state: clear it so one test cannot make
    // the next one look amplified (or silent).
    p2p.ffFetchRelayed = new Map()
    p2p.ffBlockRelayed = new Map()
    p2p.ffProposalHashes = new Map()
    const sender = peer('miner1')
    const otherA = peer('miner2')
    const otherB = peer('miner3')
    for (const p of [sender, otherA, otherB]) p2p.messageHandler(p)
    p2p.sockets = [sender, otherA, otherB]
    p2p.recovering = false
    return { sender, otherA, otherB }
}

console.log('=== R25: FORCE_FINALIZE relay echo ===\n')

test('the proposal is never relayed back to the socket it arrived on', () => {
    const { sender, otherA, otherB } = reset()
    sender.deliver(PROPOSAL)
    assert.strictEqual(handled.length, 1, 'the proposal must still be processed')
    assert.strictEqual(sender.sent.length, 0, 'the sender must not receive its own proposal back')
    assert.strictEqual(otherA.sent.length, 1, 'other peers must still receive the relay')
    assert.strictEqual(otherB.sent.length, 1, 'other peers must still receive the relay')
})

test('a peer that already relayed this signature is not sent it again', () => {
    const { sender, otherA, otherB } = reset()
    sender.deliver(PROPOSAL)
    // otherA echoes the same signed proposal back to us.
    otherA.deliver(PROPOSAL)
    // The echo path is what has to close: neither the original sender nor the
    // peer that just sent it may receive it back. `broadcastNotSent` is a relay
    // guard keyed on "who already sent us this signature", not a global dedupe,
    // so a third peer holding no record may still be relayed once more — that is
    // the same contract the t:6 branch has always had.
    assert.strictEqual(sender.sent.length, 0, 'sender still must not receive it')
    assert.strictEqual(otherA.sent.length, 1, 'otherA must not receive its own echo')
    assert.strictEqual(handled.length, 2, 'both deliveries are still processed')
    assert.ok(otherB.sent.length >= 1, 'otherB is relayed the proposal at least once')
})

test('a byte-identical retry is still processed (R24 must keep working)', () => {
    const { sender } = reset()
    sender.deliver(PROPOSAL)
    sender.deliver(PROPOSAL)
    sender.deliver(PROPOSAL)
    assert.strictEqual(handled.length, 3, 'every retry must reach the consensus handler')
    assert.strictEqual(sender.sent.length, 0, 'and none of them may be echoed back')
})

test('the signature is recorded on the receiving socket so the sweeper can trim it', () => {
    const { sender } = reset()
    sender.deliver(PROPOSAL)
    assert.strictEqual(sender.sentUs.length, 1, 'sentUs must hold the seen signature')
    assert.strictEqual(sender.sentUs[0][0], 'sig-abc', 'keyed by the signature')
    assert.ok(Number.isFinite(sender.sentUs[0][1]), 'with a timestamp for cleanRoundConfHistory()')
})

// ---------------------------------------------------------------------------
// R26: candidate delivery in a star topology.
//
// FF_FETCH is broadcast by the requester, but a broadcast only reaches the
// requester's own sockets — in a star that is the hub alone. If the hub does not
// hold the block and the holder is a sibling, the request used to die at the hub
// and the round could never converge. Measured on the 2026-12-08 run: 1136
// `FF_FETCH_SERVE miss` for one height, `FF_BLOCK recv` = 0 on every node.
// ---------------------------------------------------------------------------

function fetchMsg(height, hashes) {
    return { t: 8, s: { n: 'miner2', s: 'sig-f', p: 'pubkey' }, d: { height, hashes } }
}

// R40: only hashes observed in a signed FORCE_FINALIZE proposal may be
// forwarded. Seed the observation exactly as the t:7 handler does.
function observe(height, hashes) {
    p2p.noteForceFinalizeProposal({ d: { height, hashes } })
}

console.log('\n--- R26: FF_FETCH / FF_BLOCK relay ---')

test('a hub that cannot serve a fetch relays it to its other sockets', () => {
    const { sender, otherA, otherB } = reset()
    // This node holds no candidate: findPossBlockByHash returns null.
    global.consensus.findPossBlockByHash = () => null
    global.consensus.handleForceFinalizeProposal = (m) => handled.push(m)
    observe(101, ['d035de7e'])
    sender.deliver(fetchMsg(101, ['d035de7e']))
    const relayed = otherA.sent.concat(otherB.sent).filter(m => m.t === 8)
    assert.strictEqual(relayed.length, 2, 'both other sockets must receive the relayed fetch')
    assert.deepStrictEqual(relayed[0].d.hashes, ['d035de7e'])
    assert.strictEqual(relayed[0].d.height, 101)
    assert.strictEqual(sender.sent.filter(m => m.t === 8).length, 0, 'never back to the requester')
})

test('a hub that CAN serve a fetch does not relay it', () => {
    const { sender, otherA, otherB } = reset()
    global.consensus.findPossBlockByHash = (h) => ({ block: { _id: 101, hash: h } })
    sender.deliver(fetchMsg(101, ['d035de7e']))
    assert.strictEqual(sender.sent.filter(m => m.t === 9).length, 1, 'the requester is served directly')
    assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 0, 'no relay when we could serve')
    assert.strictEqual(otherB.sent.filter(m => m.t === 8).length, 0, 'no relay when we could serve')
})

test('a duplicate fetch relay is not amplified', () => {
    const { sender, otherA } = reset()
    global.consensus.findPossBlockByHash = () => null
    observe(101, ['d035de7e'])
    sender.deliver(fetchMsg(101, ['d035de7e']))
    sender.deliver(fetchMsg(101, ['d035de7e']))
    sender.deliver(fetchMsg(101, ['d035de7e']))
    assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 1, 'relayed once per (height, hash)')
})

test('an FF_BLOCK is forwarded to the other sockets so it reaches the requester', () => {
    const { sender, otherA, otherB } = reset()
    global.consensus.round = () => {}
    // R33: an FF_BLOCK is only forwarded after validation, so this test pins the
    // relay mechanics with the crypto gate stubbed. The gate itself (signature,
    // scheduled miner, body hash) is exercised with real secp256k1 signatures in
    // test/ff-message-validation.js.
    p2p.verifyBlockSignature = () => true
    p2p.blockBodyMatchesHash = () => true
    global.chain.leaderLadder = () => ['miner1']
    sender.deliver({ t: 9, d: { _id: 101, hash: 'd035de7e', miner: 'miner1', signature: 'sig' } })
    const fwd = otherA.sent.concat(otherB.sent).filter(m => m.t === 9)
    assert.strictEqual(fwd.length, 2, 'both other sockets receive the candidate')
    assert.strictEqual(sender.sent.filter(m => m.t === 9).length, 0, 'not echoed to the source')
})

// A node that already finalised the height must not keep re-arming the round.
// Measured 2026-12-08: miner4 was at 141 while the fleet was at 139 and relayed
// `559e66aa@140` on every round; every receiver dropped it with "height 140 != 141"
// and the request became permanent noise.
test('a fetch for a height we already passed is not relayed', () => {
    const { sender, otherA, otherB } = reset()
    global.consensus.findPossBlockByHash = () => null
    const realLatest = global.chain.getLatestBlock
    global.chain.getLatestBlock = () => ({ _id: 139, hash: 'head' })
    try {
        observe(140, ['559e66aa'])
        sender.deliver(fetchMsg(139, ['559e66aa']))
        assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 0, 'not relayed at head')
        assert.strictEqual(otherB.sent.filter(m => m.t === 8).length, 0, 'not relayed at head')
        sender.deliver(fetchMsg(140, ['559e66aa']))
        assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 1, 'head+1 is still relayed')
    } finally {
        global.chain.getLatestBlock = realLatest
    }
})

// ---------------------------------------------------------------------------
// R40: only hashes observed in a signed FORCE_FINALIZE proposal may be
// forwarded. The signature covers the whole t:7 message, `d.hashes` included.
// ---------------------------------------------------------------------------

test('an unproposed hash is never relayed (and never fills the dedupe)', () => {
    const { sender, otherA, otherB } = reset()
    global.consensus.findPossBlockByHash = () => null
    observe(101, ['proposed-hash'])
    sender.deliver(fetchMsg(101, ['attacker-controlled-string']))
    assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 0, 'unproposed hash not relayed')
    assert.strictEqual(otherB.sent.filter(m => m.t === 8).length, 0, 'unproposed hash not relayed')
    assert.strictEqual(p2p.ffFetchRelayed.size, 0, 'an unproposed hash must not consume the dedupe map')
})

test('a mixed request forwards only the proposed hashes', () => {
    const { sender, otherA } = reset()
    global.consensus.findPossBlockByHash = () => null
    observe(101, ['proposed-a', 'proposed-b'])
    sender.deliver(fetchMsg(101, ['proposed-a', 'attacker-string', 'proposed-b']))
    const relayed = otherA.sent.filter(m => m.t === 8)
    assert.strictEqual(relayed.length, 1)
    assert.deepStrictEqual(relayed[0].d.hashes, ['proposed-a', 'proposed-b'])
})

test('a request at a height with no observed proposal is dropped', () => {
    const { sender, otherA, otherB } = reset()
    global.consensus.findPossBlockByHash = () => null
    observe(102, ['other-height-hash'])
    sender.deliver(fetchMsg(101, ['other-height-hash']))
    assert.strictEqual(otherA.sent.filter(m => m.t === 8).length, 0)
    assert.strictEqual(otherB.sent.filter(m => m.t === 8).length, 0)
})

test('a signed proposal observed through the t:7 handler enables the relay', () => {
    const { sender, otherA } = reset()
    global.consensus.findPossBlockByHash = () => null
    // The t:7 handler records the hashes after the signature check.
    sender.deliver({
        t: 7,
        s: { n: 'miner1', s: 'sig-abc', p: 'pubkey' },
        d: { height: 101, hashes: ['from-proposal'], timestamp: Date.now() }
    })
    sender.deliver(fetchMsg(101, ['from-proposal']))
    const relayed = otherA.sent.filter(m => m.t === 8)
    assert.strictEqual(relayed.length, 1)
    assert.deepStrictEqual(relayed[0].d.hashes, ['from-proposal'])
})

test('an FF_BLOCK below our head is not forwarded', () => {
    const { sender, otherA } = reset()
    global.consensus.round = () => {}
    const realLatest = global.chain.getLatestBlock
    global.chain.getLatestBlock = () => ({ _id: 141, hash: 'head' })
    try {
        sender.deliver({ t: 9, d: { _id: 140, hash: '559e66aa', miner: 'miner1' } })
        assert.strictEqual(otherA.sent.filter(m => m.t === 9).length, 0, 'stale candidate not forwarded')
    } finally {
        global.chain.getLatestBlock = realLatest
    }
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
