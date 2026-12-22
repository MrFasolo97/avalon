// == R42: malformed P2P messages must not crash the node ==
// node test/p2p-malformed-messages.js
//
// Every inbound message type is fed a malformed payload. The handler must
// catch/validate it, close the peer socket cleanly, and never throw. The test
// also pins the two lower-level validators: an unknown transaction type (the
// null slot 9) is rejected before accessing properties or verifying a
// signature, and a wrong-length signature makes verifySignature return false
// instead of throwing out of secp256k1.

const assert = require('assert')
const crypto = require('crypto')
const secp256k1 = require('secp256k1')
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const bs58 = require('base-x')(B58)

process.env.P2P_MSG_RATE_MAX = '1000'
process.env.P2P_FF_MSG_RATE_MAX = '1000'
process.env.P2P_FF_RELAY_RATE_MAX = '1000'

let MINER_PRIV
do MINER_PRIV = crypto.randomBytes(32)
while (!secp256k1.privateKeyVerify(MINER_PRIV))
const MINER_PUB = bs58.encode(secp256k1.publicKeyCreate(MINER_PRIV))
const LOCAL_PRIV = bs58.encode(crypto.randomBytes(32))
const LOCAL_PUB = bs58.encode(secp256k1.publicKeyCreate(bs58.decode(LOCAL_PRIV)))

const logs = []
global.config = {
    b58Alphabet: B58,
    originHash: 'origin-hash',
    leaders: 2,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    consensusSigVersion: 2,
    forceFinalize: true,
    forceFinalizeFallback: false,
    quorumMin: 3,
    accountMaxLength: 20,
    accountMinLength: 1,
    allowedUsernameChars: 'abcdefghijklmnopqrstuvwxyz0123456789',
    allowedUsernameCharsOnlyMiddle: '-',
    txExpirationTime: 1000000,
    txExpirationMax: 600000,
    txLimits: {},
    masterName: 'dtube',
    masterDao: false,
    masterDaoTxs: [],
    multisig: false,
    read: () => global.config
}
global.logr = {
    info() {}, warn: (m) => logs.push(String(m)), debug() {}, error: (m) => logs.push(String(m)),
    cons: (m) => logs.push(String(m)), trace() {}, fatal() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }
global.validate = require('../src/validate')

global.chain = {
    recentBlocks: [{ _id: 100, hash: 'head-hash', phash: 'parent-hash', timestamp: Date.now() }],
    recentTxs: {},
    schedule: { shuffle: [{ name: 'miner1', pub_leader: MINER_PUB }] },
    getLatestBlock: () => ({ _id: 100, hash: 'head-hash', phash: 'parent-hash', timestamp: Date.now() }),
    leaderLadder: () => ['miner1'],
    getNewKeyPair: () => ({ pub: LOCAL_PUB, priv: LOCAL_PRIV }),
    validateAndAddBlock: (b, r, cb) => cb(null, b),
    readBlockHashAt: (h, cb) => cb(null, 'hash-' + h)
}
global.cache = {
    rollback() {}, accounts: {}, contents: {}, distributed: {}, proposals: {},
    playlists: {}, masterdao: {}, state: {}, copy: {},
    keyByCollection: () => 'name'
}
global.dao = { resetID() {}, nextBlock() {} }
global.daoMaster = { resetID() {}, nextBlock() {} }
global.events = { emit() {}, list: () => [] }
global.blocks = { isOpen: false }
global.p2p = { recovering: false, broadcast() {}, broadcastNotSent() {}, sockets: [] }
global.consensus = require('../src/consensus')
global.transaction = require('../src/transaction')
require.cache[require.resolve('../src/events')] = { exports: global.events }

const p2p = require('../src/p2p')
global.p2p = p2p
p2p.nodeId = { pub: LOCAL_PUB, priv: LOCAL_PRIV }
p2p.sockets = []
p2p.recovering = false

function peer(name) {
    const sent = []
    let onMessage = null
    return {
        name,
        sent,
        closed: false,
        challengeHash: 'challenge',
        node_status: undefined,
        sentUs: [],
        send(data) { sent.push(JSON.parse(data)) },
        close() { this.closed = true },
        _socket: { remoteAddress: '127.0.0.1' },
        on(event, fn) { if (event === 'message') onMessage = fn },
        deliver(frame) { if (onMessage) onMessage(JSON.stringify(frame)) },
        deliverRaw(data) { if (onMessage) onMessage(data) }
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

function freshPeer() {
    p2p.sockets = []
    p2p.ffFetchRelayed = new Map()
    p2p.ffBlockRelayed = new Map()
    p2p.ffProposalHashes = new Map()
    p2p.recoverAttempt = 0
    p2p.recoveredBlocks = {}
    p2p.recoveringBlocks = []
    const ws = peer('attacker')
    p2p.messageHandler(ws)
    p2p.sockets = [ws]
    return ws
}

function assertMalformed(name, frame, setup) {
    const ws = freshPeer()
    if (setup) setup(ws)
    assert.doesNotThrow(() => ws.deliver(frame), name + ' must not throw')
    assert.strictEqual(ws.closed, true, name + ' must disconnect the peer')
}

console.log('=== R42: malformed P2P messages ===\n')

test('non-JSON and unknown/malformed envelopes disconnect without throwing', () => {
    const ws = freshPeer()
    assert.doesNotThrow(() => ws.deliverRaw('{not json'), 'non-JSON must not throw')
    assert.strictEqual(ws.closed, true, 'non-JSON must disconnect')
    assertMalformed('missing type', { d: {} })
    assertMalformed('unknown type', { t: 10, d: {} })
    assertMalformed('missing payload', { t: 0 })
})

test('t:0 QUERY_NODE_STATUS rejects a random that is not exactly 32 bytes', () => {
    for (const random of ['00', 'a'.repeat(62), 'b'.repeat(66), 'z'.repeat(64)]) 
        assertMalformed('QUERY_NODE_STATUS random=' + random.length + ' ' + random.slice(0, 4),
            { t: 0, d: { nodeId: 'peer', random } })
    
})

test('t:1 NODE_STATUS before QUERY_NODE_STATUS does not read undefined status', () => {
    assertMalformed('NODE_STATUS before query',
        { t: 1, d: { nodeId: 'peer', sign: '00', origin_block: global.config.originHash } })
})

test('t:1 NODE_STATUS with a malformed signature disconnects cleanly', () => {
    assertMalformed('NODE_STATUS bad signature',
        { t: 1, d: { nodeId: 'peer', sign: '00', origin_block: global.config.originHash } },
        (ws) => { ws.node_status = { nodeId: 'peer' } })
})

test('t:2 QUERY_BLOCK rejects a malformed height payload', () => {
    assertMalformed('QUERY_BLOCK object payload', { t: 2, d: { height: 1 } })
    assertMalformed('QUERY_BLOCK negative', { t: 2, d: -5 })
})

test('t:3 BLOCK rejects a non-block payload', () => {
    assertMalformed('BLOCK string payload', { t: 3, d: 'not-a-block' })
    assertMalformed('BLOCK missing id', { t: 3, d: {} })
})

test('t:4 NEW_BLOCK rejects a non-block payload before handleNewBlock', () => {
    assertMalformed('NEW_BLOCK string payload', { t: 4, d: 'not-a-block' })
    assertMalformed('NEW_BLOCK array payload', { t: 4, d: [] })
})

test('t:5 NEW_TX rejects the unused transaction type 9 before signature checks', () => {
    assertMalformed('NEW_TX type 9',
        { t: 5, d: { type: 9, sender: 'alice', ts: Date.now(), hash: 'h', signature: 's', data: {} } })
})

test('t:6 BLOCK_CONF_ROUND with a wrong-length signature returns false and disconnects', () => {
    assertMalformed('BLOCK_CONF_ROUND bad signature',
        { t: 6, s: { n: 'miner1', s: '00' }, d: { ts: Date.now(), b: { hash: 'h' } } })
})

test('t:7 FORCE_FINALIZE with a wrong-length signature returns false and disconnects', () => {
    assertMalformed('FORCE_FINALIZE bad signature',
        { t: 7, s: { n: 'miner1', s: '00' }, d: { height: 100, hashes: ['h'] } })
})

test('t:8 FF_FETCH rejects malformed requests', () => {
    assertMalformed('FF_FETCH bad height', { t: 8, d: { height: 'bad', hashes: ['aa'] } })
    assertMalformed('FF_FETCH no hashes', { t: 8, d: { height: 101, hashes: [] } })
})

test('t:9 FF_BLOCK rejects malformed blocks', () => {
    assertMalformed('FF_BLOCK no hash', { t: 9, d: { _id: 101 } })
    assertMalformed('FF_BLOCK bad signature', { t: 9, d: { _id: 101, hash: 'h', signature: '00', miner: 'miner1', txs: [] } })
})

test('transaction.isValid rejects type 9 immediately without throwing', () => {
    let result = null
    assert.doesNotThrow(() => global.transaction.isValid(
        { type: 9, sender: 'alice', ts: Date.now(), hash: 'h', signature: 's', data: {} },
        Date.now(), (ok, error) => { result = { ok, error } }))
    assert.strictEqual(result.ok, false)
    assert.ok(/unknown transaction type/.test(String(result.error)), String(result.error))
})

test('consensus.verifySignature returns false for a wrong-length signature', () => {
    let result = null
    assert.doesNotThrow(() => global.consensus.verifySignature(
        { s: { n: 'miner1', s: '00' }, d: { height: 100 } },
        (ok) => { result = ok }))
    assert.strictEqual(result, false)
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
