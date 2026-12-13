// == R39: interrupted apply on a REAL BSON block store ==
// node test/block-apply-bson-retry.js
//
// With BLOCKS_DIR enabled, addBlock appended the block (advancing the BSON
// height) and only then flushed the derived state. If the flush failed, the
// in-memory head stayed behind; retrying the same block called appendBlock()
// with a height that was already present, and its guard called process.exit(1).
//
// This suite uses a real blocks.bson/blocks.index pair in a temp directory:
//   1. first attempt: block is appended, state flush fails;
//   2. restart (close + init): the store head is 1 while the applied marker is 0;
//   3. retry from the verified pre-apply checkpoint: no crash, no duplicate
//      append, the block is applied exactly once;
//   4. a conflicting hash at the same height is an explicit error.
//
// The durable marker/reconcile helper is also pinned here.

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avalon-r39-bson-'))
process.env.BLOCKS_DIR = dir
process.env.PERSIST_MAX_MS = '1000'

global.logr = {
    info() {}, warn() {}, debug() {}, error() {}, trace() {}, cons() {}, fatal() {},
    econ() {}
}
global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 5000,
    ecoBlocks: 1000,
    ecoBlocksIncreasesSoon: false,
    maxTxPerBlock: 200,
    jsonMaxBytes: 60000
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

const genesis = {
    _id: 0, phash: '', timestamp: 0, txs: [], miner: 'dtube',
    dist: 0, burn: 0, hash: 'genesis'
}
// blocks.init() uses the global chain for the genesis block.
global.chain = {
    getGenesisBlock: () => genesis,
    recentBlocks: [genesis],
    restoredBlocks: 0,
    getLatestBlock: () => genesis
}
// blocks.init() calls mongo.initGenesis() when the BSON file does not exist.
require.cache[require.resolve('../src/mongo')] = {
    exports: {
        initGenesis: async () => {},
        lastBlock: async () => genesis,
        fillInMemoryBlocks: (cb) => { if (cb) cb() }
    }
}
// chain.js dependencies that are unrelated to the BSON path.
function stub(rel, exports) {
    require.cache[require.resolve(rel)] = { exports }
}
stub('../src/config.js', { read: () => ({}) })
stub('../src/dao', { nextBlock() {}, resetID() {} })
stub('../src/daoMaster', { nextBlock() {}, resetID() {} })
stub('../src/transaction.js', { removeFromPool() {}, eventConfirmation: { emit() {} } })
stub('../src/notifications.js', { processBlock() {} })
stub('../src/txHistory', { processBlock() {} })
stub('../src/leaderHealth', {
    processBlock() {},
    checkpointCollection: 'jailCheckpoint',
    persistCheckpoint: () => Promise.resolve(false),
    loadCheckpoint: () => Promise.resolve(null)
})

global.eco = { cleanHistory() {}, appendHistory() {}, nextBlock() {} }
global.leaderStats = { processBlock() {} }
global.p2p = { recovering: true, broadcastBlock() {}, addRecursive() {} }
global.db = {}

const blocks = require('../src/blocks')
const SerialQueue = require('../src/serialQueue')
const chain = require('../src/chain')

// Keep the apply path deterministic and focused on storage/head semantics.
chain.applyHardforkPostBlock = () => {}
chain.minerWorker = () => {}
chain.output = () => {}
chain.isValidNewBlock = (b, revalidate, checkTs, cb) => cb(true)

let flushFails = false
let flushHead = null
let flushCalls = 0
let executes = 0
let cache = null

function simCache() {
    return {
        accounts: { alice: { name: 'alice', balance: 100 } },
        contents: {}, distributed: {}, proposals: {}, playlists: {}, masterdao: {}, state: {},
        leaders: {}, leaderChanges: [],
        copy: { accounts: {} }, changes: [], inserts: [], pendingDerivedOps: [],
        keyByCollection: (c) => c === 'accounts' ? 'name' : '_id',
        writeToDisk(rebuild, cb, head) {
            flushCalls++
            flushHead = head
            if (flushFails) cb(new Error('state flush failed'))
            else cb(null)
        },
        clear() {},
        rollback() {
            for (const c in this.copy) {
                for (const k in this.copy[c]) this[c][k] = JSON.parse(JSON.stringify(this.copy[c][k]))
                this.copy[c] = {}
            }
            this.changes = []
            this.inserts = []
            this.leaderChanges = []
        }
    }
}

chain.executeBlockTransactions = (b, revalidate, cb) => {
    executes++
    if (!cache.copy.accounts) cache.copy.accounts = {}
    if (!cache.copy.accounts.alice)
        cache.copy.accounts.alice = JSON.parse(JSON.stringify(cache.accounts.alice))
    cache.accounts.alice.balance -= 10
    cache.changes.push({
        collection: 'accounts',
        query: { name: 'alice' },
        changes: { $inc: { balance: -10 } }
    })
    cb(b.txs || [], 0, 0)
}

function block(id, hash) {
    return {
        _id: id,
        phash: id === 1 ? 'genesis' : 'h' + (id - 1),
        timestamp: Date.now() + id,
        txs: [],
        miner: 'miner1',
        dist: 0,
        burn: 0,
        hash: hash || ('h' + id)
    }
}

function apply(b) {
    return new Promise(resolve => chain.validateAndAddBlock(b, true, (err, applied) => resolve({ err, applied })))
}

function reset(headOnly) {
    cache = simCache()
    global.cache = cache
    executes = 0
    flushCalls = 0
    flushHead = null
    chain.pendingApply = null
    chain.applyQueue = new SerialQueue()
    chain.recentTxs = {}
    chain.recentBlocks = [genesis]
    // A restart reloads only the canonical prefix that the applied marker
    // covers; the checkpoint is the pre-apply state.
    if (headOnly) chain.recentBlocks = [genesis]
}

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

async function main() {
    console.log('=== R39: BSON store retry ===\n')
    await blocks.init({})
    assert.strictEqual(blocks.height, 0, 'the store starts at genesis')

    await test('a failed state flush leaves the block in the store but the head uncommitted', async () => {
        reset()
        flushFails = true
        const r = await apply(block(1))
        assert.ok(r.err instanceof Error, 'the flush failure is reported')
        assert.strictEqual(blocks.height, 1, 'the BSON height advanced')
        assert.strictEqual(flushCalls, 1)
        assert.strictEqual(flushHead, 1, 'the flush was asked to commit height 1')
        assert.strictEqual(chain.recentBlocks.length, 1, 'the in-memory head did not advance')
        assert.ok(chain.pendingApply && chain.pendingApply.stored,
            'the interrupted apply knows the block is stored')
    })

    await test('a retry after a restart does not re-append or exit', async () => {
        // Simulate a restart: reopen the store from disk and reload only the
        // applied prefix (the pre-apply checkpoint for the derived state).
        blocks.close()
        await blocks.init({})
        assert.strictEqual(blocks.height, 1, 'the reopened store still has block #1')
        reset(true)
        flushFails = false

        const r = await apply(block(1))
        assert.ok(!r.err, 'the retry must succeed: ' + (r.err && r.err.message))
        assert.strictEqual(blocks.height, 1, 'the block was not appended twice')
        assert.strictEqual(flushCalls, 1, 'the state is flushed once')
        assert.strictEqual(flushHead, 1)
        assert.strictEqual(chain.recentBlocks.length, 2, 'the head advanced exactly once')
        assert.strictEqual(cache.accounts.alice.balance, 90, 'the block executed exactly once')
        assert.strictEqual(executes, 1)
        assert.strictEqual(chain.pendingApply, null, 'the journal is cleared')
    })

    await test('a conflicting hash at the stored height is an explicit error', async () => {
        reset(true)
        flushFails = false
        const r = await apply(block(1, 'other-hash'))
        assert.ok(r.err instanceof Error, 'a fork must be refused')
        assert.ok(/conflicting block/.test(r.err.message), r.err.message)
        assert.strictEqual(blocks.height, 1, 'the store was not modified')
        assert.strictEqual(chain.recentBlocks.length, 1, 'the head did not advance')
    })

    await test('reconcileIncompleteApply restores a checkpoint and replays', async () => {
        const calls = []
        const r = await chain.reconcileIncompleteApply({
            blockStoreHead: 5,
            appliedHead: 3,
            restoreSnapshot: async (h) => { calls.push(['restore', h]); return 2 },
            replay: async (from, to) => { calls.push(['replay', from, to]) }
        })
        assert.deepStrictEqual(calls, [['restore', 3], ['replay', 3, 5]])
        assert.deepStrictEqual(r, { action: 'replayed', from: 2, head: 5 })

        const none = await chain.reconcileIncompleteApply({
            blockStoreHead: 3, appliedHead: 3,
            restoreSnapshot: async () => 1, replay: async () => {}
        })
        assert.strictEqual(none.action, 'none', 'a level store needs no reconciliation')

        let failedClosed = null
        try {
            await chain.reconcileIncompleteApply({
                blockStoreHead: 5, appliedHead: 3,
                restoreSnapshot: async () => null, replay: async () => {}
            })
        } catch (e) { failedClosed = e }
        assert.ok(failedClosed && /checkpoint/.test(failedClosed.message),
            'a partial apply with no verified checkpoint must fail closed')
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    try { blocks.close() } catch (e) {}
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (e) {}
    process.exit(failed === 0 ? 0 : 1)
}

main().catch(e => {
    console.error(e)
    try { blocks.close() } catch (ignored) {}
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (ignored) {}
    process.exit(1)
})
