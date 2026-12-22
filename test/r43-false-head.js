/* eslint-disable no-magic-numbers */
// == R43: a false peer head height must not stop mining/voting ==
// node test/r43-false-head.js
//
// A peer can sign a NODE_STATUS claiming any `head_block`. Previously
// refresh() trusted that number, set `p2p.recovering`, and recover() asked that
// peer for blocks forever. A silent peer therefore froze minerWorker and
// BLOCK_CONF_ROUND voting (both gate on `p2p.recovering`).
//
// R43 treats the announced head as an untrusted hint:
//   1. a height impossible for the elapsed time since our last valid block is
//      rejected at NODE_STATUS;
//   2. a plausible hint is probed for head+1 WITHOUT setting `recovering`, so
//      mining/voting continue until a valid block arrives;
//   3. a peer that ignores N block requests is disconnected and ignored.

const assert = require('assert')
const crypto = require('crypto')
const secp256k1 = require('secp256k1')
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const bs58 = require('base-x')(B58)

process.env.P2P_BLOCK_MISS_LIMIT = '2'
process.env.P2P_RECOVER_BLOCK_TIMEOUT = '40'
process.env.P2P_MSG_RATE_MAX = '1000'
process.env.P2P_FF_MSG_RATE_MAX = '1000'
process.env.P2P_FF_RELAY_RATE_MAX = '1000'

let PEER_PRIV
do PEER_PRIV = crypto.randomBytes(32)
while (!secp256k1.privateKeyVerify(PEER_PRIV))
const PEER_PUB = bs58.encode(secp256k1.publicKeyCreate(PEER_PRIV))

let LOCAL_PRIV
do LOCAL_PRIV = crypto.randomBytes(32)
while (!secp256k1.privateKeyVerify(LOCAL_PRIV))
const LOCAL_PUB = bs58.encode(secp256k1.publicKeyCreate(LOCAL_PRIV))

const logs = []
global.config = {
    b58Alphabet: B58,
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => global.config
}

let headId = 100
let headTimestamp = Date.now() - 1000
global.chain = {
    recentBlocks: [],
    schedule: null,
    worker: null,
    workerPending: false,
    getLatestBlock: () => ({
        _id: headId, hash: 'h' + headId, phash: 'h' + (headId - 1),
        timestamp: headTimestamp
    }),
    markCatchUp: () => {},
    getNewKeyPair: () => ({ pub: LOCAL_PUB, priv: LOCAL_PRIV })
}

global.logr = {
    info() {}, warn: (m) => logs.push(String(m)), debug() {}, error: (m) => logs.push(String(m)),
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
p2p.nodeId = { pub: LOCAL_PUB, priv: LOCAL_PRIV }

function peer(headBlock) {
    const sent = []
    const handlers = {}
    return {
        node_status: headBlock === undefined ? { nodeId: PEER_PUB }
            : { origin_block: global.config.originHash, head_block: headBlock },
        challengeHash: crypto.createHash('sha256').update('challenge').digest('hex'),
        sent,
        closed: false,
        sentUs: [],
        send(data) { sent.push(JSON.parse(data)) },
        close() { this.closed = true },
        _socket: { remoteAddress: '127.0.0.1' },
        on(ev, cb) { handlers[ev] = cb },
        deliver(frame) { if (handlers.message) handlers.message(JSON.stringify(frame)) }
    }
}

function reset(ws, options = {}) {
    headId = 100
    headTimestamp = options.headTimestamp || (Date.now() - 1000)
    if (!ws) ws = peer(options.headBlock)
    p2p.sockets = [ws]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p.applyingBlocks = null
    p2p._recoverTicking = false
    p2p._drainAt = null
    p2p.recoverAttempt = 0
    p2p.headChangedAt = Date.now() - 120000
    p2p.lastRefreshHead = headId
    p2p.messageHandler(ws)
    return ws
}

const wait = (ms) => new Promise(r => setTimeout(r, ms))

let passed = 0
let failed = 0
async function test(name, fn) {
    try {
        await fn()
        console.log('  PASS: ' + name)
        passed++
    } catch (e) {
        console.log('  FAIL: ' + name + ' — ' + e.message)
        failed++
    }
}

function signedStatus(headBlock) {
    const challenge = crypto.createHash('sha256').update('challenge').digest('hex')
    const sign = secp256k1.ecdsaSign(Buffer.from(challenge, 'hex'), PEER_PRIV)
    return {
        t: 1,
        d: {
            nodeId: PEER_PUB,
            origin_block: global.config.originHash,
            head_block: headBlock,
            head_block_hash: 'claimed-hash',
            head_block_timestamp: Date.now(),
            sign: bs58.encode(sign.signature)
        }
    }
}

async function main() {
    console.log('=== R43: false block height vs mining/voting ===\n')

    await test('an impossible head height is rejected by the time budget', async () => {
        assert.strictEqual(p2p.isPeerHeadPlausible({
            origin_block: global.config.originHash,
            head_block: headId + 50
        }), false, '50 blocks in 1s must be rejected')
        assert.strictEqual(p2p.isPeerHeadPlausible({
            origin_block: global.config.originHash,
            head_block: headId + 2
        }), true, 'a height within the elapsed-time margin is a hint, not a rejection')
    })

    await test('NODE_STATUS with an implausible head disconnects the peer and starts no recovery', async () => {
        const ws = peer()
        ws.node_status = { nodeId: PEER_PUB, origin_block: global.config.originHash }
        ws.challengeHash = crypto.createHash('sha256').update('challenge').digest('hex')
        reset(ws)
        ws.deliver(signedStatus(headId + 100000))
        assert.strictEqual(ws.closed, true, 'the peer must be disconnected')
        assert.ok(!p2p.sockets.includes(ws), 'the peer must be isolated from the socket list')
        assert.strictEqual(p2p.recovering, false, 'an implausible claim must not stop production')
        p2p.refresh()
        assert.strictEqual(ws.sent.filter(m => m.t === 2).length, 0,
            'no QUERY_BLOCK should be sent on an impossible height')
        assert.strictEqual(p2p.recovering, false)
    })

    await test('a plausible high peer that never answers is probed without stopping mining', async () => {
        // Head timestamp 2 minutes old: a +40 claim is time-plausible (40 slots).
        const ws = reset(null, { headBlock: 140, headTimestamp: Date.now() - 120000 })
        assert.strictEqual(p2p.isPeerHeadPlausible(ws.node_status), true)

        p2p.refresh()
        await wait(15)
        assert.strictEqual(p2p.recovering, false,
            'a bare NODE_STATUS hint must not set the recovery gate')
        assert.deepStrictEqual(ws.sent.filter(m => m.t === 2).map(m => m.d), [101],
            'the hint must probe head+1')

        // First timeout: one missing reply, one retry.
        await wait(60)
        p2p.refresh()
        await wait(15)
        assert.strictEqual(ws.closed, false, 'one miss must not disconnect yet')
        assert.strictEqual(p2p.recovering, false)
        assert.deepStrictEqual(ws.sent.filter(m => m.t === 2).map(m => m.d), [101, 101],
            'the probe must be retried after the timeout')

        // Second timeout reaches P2P_BLOCK_MISS_LIMIT=2: isolate the peer.
        await wait(60)
        p2p.refresh()
        assert.strictEqual(ws.closed, true, 'a peer that ignores N requests must be disconnected')
        assert.ok(!p2p.sockets.includes(ws), 'the silent peer must be removed from sockets')
        assert.strictEqual(p2p.recovering, false,
            'production/voting must remain unblocked after the peer is rejected')
    })

    await test('votes continue while a high-head peer is only a hint', async () => {
        reset(null, { headBlock: 140, headTimestamp: Date.now() - 120000 })
        const voter = peer(100)
        p2p.messageHandler(voter)
        p2p.sockets.push(voter)
        const rounds = []
        global.consensus = {
            processed: [], queue: [], maxQueueSize: 100,
            verifySignature: (m, cb) => cb(true),
            round: (r, b, cb) => { rounds.push(b); if (cb) cb(-1) }
        }

        p2p.refresh()
        await wait(15)
        assert.strictEqual(p2p.recovering, false)

        voter.deliver({
            t: 6,
            s: { n: 'miner1', s: 'signature' },
            d: { ts: Date.now(), b: { hash: 'head-hash' }, r: 0 }
        })
        assert.strictEqual(rounds.length, 1,
            'a vote must still reach consensus while a head hint is pending')
        assert.strictEqual(p2p.recovering, false)
    })

    await test('recovery is entered only after evidence, not from a hint', async () => {
        const ws = reset(null, { headBlock: 101 })
        p2p.recovering = false
        p2p.refresh()
        await wait(15)
        assert.strictEqual(p2p.recovering, false,
            'head_block=101 alone must be probed, not treated as recovery')
        // A valid next block arriving through BLOCK triggers the real apply path;
        // simulate the apply callback succeeding (as addRecursive would).
        p2p.addRecursive = () => { p2p.recovering = p2p.recovering || headId }
        ws.deliver({ t: 3, d: { _id: 101, hash: 'h101' } })
        assert.ok(p2p.recovering, 'valid block evidence may enter recovery')
    })

    await test('minerWorker keeps producing while a high-head peer is silent', async () => {
        global.p2p = p2p
        global.consensus = {
            possBlocks: [], observer: false, activeLeaders: () => ['me'],
            eligibleLeaders: () => ['me'], isActive: () => true
        }
        global.leaderStats = {
            loadIndex: () => Promise.resolve(), reset() {}, processBlock() {}
        }
        global.leaderHealth = {
            processBlock() {}, persistCheckpoint: () => Promise.resolve(true)
        }
        const chain = require('../src/chain.js')
        global.chain = chain

        const realHead = { _id: 100, hash: 'h100', phash: 'h99', timestamp: Date.now() - 120000 }
        chain.getLatestBlock = () => realHead
        chain.recentBlocks = []
        chain.schedule = { shuffle: [{ name: 'me' }] }
        chain.leaderLadder = () => ['me']
        chain.lastCatchUpAt = 0
        chain.worker = null
        chain.workerPending = false
        let mined = false
        chain.mineBlock = (cb) => { mined = true; cb(null, realHead) }

        const ws = peer(140)
        p2p.sockets = [ws]
        p2p.recovering = false
        p2p.messageHandler(ws)
        p2p.refresh()
        await wait(15)
        assert.strictEqual(p2p.recovering, false, 'the high-head hint must not gate mining')

        config.blockTime = 20
        realHead.timestamp = Date.now()
        // An implausible pending_head on the same status must not trigger the
        // post-catch-up yield in minerWorker either.
        ws.node_status.pending_head = 100000
        chain.lastCatchUpAt = Date.now()
        chain.minerWorker(realHead)
        assert.strictEqual(chain.workerPending, true, 'minerWorker must schedule a block')
        await wait(60)
        assert.strictEqual(mined, true, 'minerWorker must still call mineBlock')
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main()
