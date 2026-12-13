// == R39: QUERY_BLOCK must never throw out of the Mongo lookup callback ==
// node test/query-block-errors.js
//
// The MongoDB branch of QUERY_BLOCK called `throw err` inside the async
// findOne() callback. That is outside the handler's synchronous switch, so a
// transient lookup error became an uncaught exception instead of a missing
// reply the requester's recovery already knows how to retry. The BSON branch
// has always been resilient (read failure -> log + no block); this pins the
// Mongo branch to the same behaviour and checks a healthy lookup still works.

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
const logs = []
global.logr = {
    info() {}, warn: (m) => logs.push(String(m)), debug: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)), cons() {}, trace() {}, fatal() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

// p2p.js requires ./blocks; control it directly instead of the real BSON store.
const fakeBlocks = { isOpen: false, height: 100, read: () => null }
require.cache[require.resolve('../src/blocks')] = { exports: fakeBlocks }

global.events = { emit() {} }
global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.transaction = { isPoolFull: () => false }
global.chain = {
    schedule: { shuffle: [] },
    recentBlocks: [{ _id: 100, hash: 'head' }],
    getLatestBlock: () => ({ _id: 100, hash: 'head' }),
    leaderLadder: () => [],
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}
// Mongo lookup is swapped per case.
let lookup = () => Promise.resolve(null)
global.db = {
    collection() {
        return { findOne: (query) => lookup(query) }
    }
}

process.env.NODE_OWNER = 'me'
process.env.NODE_OWNER_PUB = 'pub'

const p2p = require('../src/p2p.js')
global.consensus = { findPossBlockByHash: () => null }

function peer() {
    const sent = []
    let onMessage = null
    return {
        sent,
        send(data) { sent.push(JSON.parse(data)) },
        close() {},
        on(event, fn) { if (event === 'message') onMessage = fn },
        deliver(frame) { onMessage(JSON.stringify(frame)) }
    }
}

function makePeer() {
    const p = peer()
    p2p.messageHandler(p)
    p2p.sockets = [p]
    return p
}

function blocksSent(p) {
    return p.sent.filter(m => m.t === 3)
}

let passed = 0
let failed = 0
let queue = Promise.resolve()
function test(name, fn) {
    queue = queue.then(async () => {
        try {
            await fn()
            console.log('  PASS: ' + name)
            passed++
        } catch (e) {
            console.log('  FAIL: ' + name + ' — ' + e.message)
            failed++
        }
    })
}

console.log('=== R39: QUERY_BLOCK lookup errors ===\n')

console.log('--- MongoDB backend ---')

const tick = () => new Promise(resolve => setImmediate(resolve))

test('a lookup error sends no block and is never thrown', async () => {
    const p = makePeer()
    lookup = () => Promise.reject(new Error('mongo down'))
    p2p._queryBlockErrorAt = 0
    logs.length = 0
    assert.doesNotThrow(() => p.deliver({ t: 2, d: 1 }),
        'the lookup error must be handled inside the promise callback')
    await tick()
    assert.strictEqual(blocksSent(p).length, 0, 'no block may be sent on a lookup error')
    assert.ok(logs.some(l => /QUERY_BLOCK #1 lookup failed/.test(l)),
        'the error must be logged, got ' + JSON.stringify(logs))
})

test('a missing block sends nothing and does not throw', async () => {
    const p = makePeer()
    lookup = () => Promise.resolve(null)
    assert.doesNotThrow(() => p.deliver({ t: 2, d: 7 }))
    await tick()
    assert.strictEqual(blocksSent(p).length, 0)
})

test('a healthy lookup after an error is still answered', async () => {
    const p = makePeer()
    lookup = () => Promise.reject(new Error('mongo down'))
    p2p._queryBlockErrorAt = 0
    p.deliver({ t: 2, d: 1 })
    await tick()
    lookup = () => Promise.resolve({ _id: 1, hash: 'h1' })
    p.deliver({ t: 2, d: 1 })
    await tick()
    const sent = blocksSent(p)
    assert.strictEqual(sent.length, 1, 'the node must keep serving after a failed lookup')
    assert.strictEqual(sent[0].d.hash, 'h1')
})

console.log('\n--- BSON backend ---')

test('a readable BSON block is sent', () => {
    const p = makePeer()
    fakeBlocks.isOpen = true
    fakeBlocks.read = (id) => ({ _id: id, hash: 'b' + id })
    try {
        p.deliver({ t: 2, d: 3 })
        const sent = blocksSent(p)
        assert.strictEqual(sent.length, 1)
        assert.strictEqual(sent[0].d.hash, 'b3')
    } finally {
        fakeBlocks.isOpen = false
        fakeBlocks.read = () => null
    }
})

test('a BSON read failure sends nothing and is never thrown', () => {
    const p = makePeer()
    fakeBlocks.isOpen = true
    fakeBlocks.read = () => { throw new Error('block not found') }
    logs.length = 0
    try {
        assert.doesNotThrow(() => p.deliver({ t: 2, d: 9 }))
        assert.strictEqual(blocksSent(p).length, 0)
        assert.ok(logs.some(l => /QUERY_BLOCK #9 not readable/.test(l)),
            'the BSON failure must be logged, got ' + JSON.stringify(logs))
    } finally {
        fakeBlocks.isOpen = false
        fakeBlocks.read = () => null
    }
})

queue.then(() => {
    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
})
