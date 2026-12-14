/* eslint-disable no-magic-numbers */
// == R39 end-to-end: a real transfer, a partially persisted flush, retry/restart ==
//
// The serialization fixture covers the write-set mechanics with a simulated
// cache. This fixture closes the remaining gap with the REAL cache, the REAL
// transfer validator/executor and a REAL block store:
//
//   * the block carries a signed alice -> bob transfer;
//   * the cache compresses the changes into full-document replaceOne writes;
//   * the injected failure lets alice's write land while bob's fails, i.e. a
//     genuinely partial flush (not "the flush failed before writing anything");
//   * a same-process retry resumes from the staged write set;
//   * a restart loses the journal, restores a verified pre-apply checkpoint and
//     replays the canonical block;
//   * balances, leader reward, jail/absence state, in-memory head, durable
//     marker and block store are compared with a clean application.
//
// Run one mode per process (see the two wrappers): 'bson' or 'mongo'.

const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const secp256k1 = require('secp256k1')
const { makeDb } = require('./fakeMongoDb')
const SerialQueue = require('../../src/serialQueue')

const NAMES = ['alice', 'bob', 'miner1']
const clone = (v) => JSON.parse(JSON.stringify(v))

const BASE_CONFIG = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    randomBytesLength: 32,
    accountMaxLength: 20,
    accountMinLength: 1,
    allowedUsernameChars: 'abcdefghijklmnopqrstuvwxyz0123456789',
    allowedUsernameCharsOnlyMiddle: '-',
    memoMaxLength: 100,
    txExpirationTime: 1000000,
    txExpirationMax: 600000,
    txLimits: {},
    masterName: 'dtube',
    masterDao: false,
    masterDaoTxs: [],
    multisig: false,
    leaders: 5,
    blockTime: 3000,
    maxDrift: 60000,
    ecoBlocks: 1000,
    ecoBlocksIncreasesSoon: false,
    leaderReward: 10,
    leaderRewardVT: 0,
    vtGrowth: 100000,
    bwGrowth: 100000,
    bwMax: 1000000,
    rewardPoolAmount: 1000,
    maxTxPerBlock: 200,
    jsonMaxBytes: 60000,
    jailEnabled: true,
    jailActivationHeight: 1,
    jailMissThreshold: 1,
    jailBlocks: 10,
    jailBackoffMax: 4,
    originHash: 'genesis'
}
BASE_CONFIG.read = () => BASE_CONFIG

function logger() {
    return {
        info() {}, warn() {}, error() {}, debug() {}, trace() {},
        fatal() {}, cons() {}, econ() {}, perf() {}
    }
}

function account(name, pub, balance) {
    return {
        name,
        pub,
        balance,
        bw: { v: 100000, t: 0 },
        vt: { v: 0, t: 0 },
        baseBwGrowth: 0,
        approves: [],
        follows: [],
        followers: [],
        keys: [],
        created: {}
    }
}

function buildTransfer(alice, ts) {
    const b58 = require('base-x')(global.config.b58Alphabet)
    const payload = {
        type: 3,
        sender: 'alice',
        data: { receiver: 'bob', amount: 10, memo: '' },
        ts
    }
    const hash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    const signature = secp256k1.ecdsaSign(Buffer.from(hash, 'hex'), b58.decode(alice.priv))
    return Object.assign({}, payload, {
        hash,
        signature: b58.encode(signature.signature)
    })
}

function makeFixtureDb(opts = {}) {
    let failBobOnce = Boolean(opts.failBob)
    let delayMinerOnce = Boolean(opts.delayMiner)
    const delayMs = Number.isInteger(opts.delayMs) ? opts.delayMs : 40
    const control = { delayedAt: 0, delayMs }
    const db = makeDb()
    db._control = control
    const rawCollection = db.collection.bind(db)
    db.collection = (name) => {
        const col = rawCollection(name)
        if (name !== 'accounts')
            return col
        return Object.assign({}, col, {
            replaceOne: async (query, doc, options) => {
                if (delayMinerOnce && query && query.name === 'miner1') {
                    delayMinerOnce = false
                    await new Promise(resolve => setTimeout(resolve, delayMs))
                    control.delayedAt = Date.now()
                    return col.replaceOne(query, doc, options)
                }
                if (failBobOnce && query && query.name === 'bob') {
                    failBobOnce = false
                    return Promise.reject(new Error('injected partial flush failure'))
                }
                return col.replaceOne(query, doc, options)
            }
        })
    }
    return db
}

function run(mode) {
    const isBson = mode === 'bson'
    process.env.AUTO_ROLLBACK = '1'
    if (isBson)
        process.env.BLOCKS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'avalon-partial-bson-'))
    else
        delete process.env.BLOCKS_DIR

    global.config = Object.assign({}, BASE_CONFIG)
    global.logr = logger()
    require.cache[require.resolve('../../src/logger')] = { exports: global.logr }
    require.cache[require.resolve('../../src/config.js')] = {
        exports: { read: () => global.config }
    }
    global.validate = require('../../src/validate')
    global.p2p = { recovering: true, broadcastBlock() {}, broadcast() {}, sockets: [] }
    global.events = { emit() {} }
    global.db = makeDb()

    if (isBson)
        // blocks.init() initializes genesis through mongo; the block store is
        // the only thing this fixture needs from it.
        require.cache[require.resolve('../../src/mongo')] = {
            exports: {
                initGenesis: async () => {},
                lastBlock: async () => null,
                fillInMemoryBlocks: (cb) => { if (cb) cb() }
            }
        }

    global.cache = require('../../src/cache')
    global.leaderHealth = require('../../src/leaderHealth')
    global.dao = require('../../src/dao')
    global.daoMaster = require('../../src/daoMaster')
    global.eco = require('../../src/economics')
    global.transaction = require('../../src/transaction')
    const chain = require('../../src/chain')
    global.chain = chain
    const blocks = require('../../src/blocks')
    const stateSnapshot = require('../../src/stateSnapshot')

    stateSnapshot.maybeSave = async () => false
    chain.isValidNewBlock = (block, revalidate, checkTs, cb) => cb(true)
    chain.cleanMemory = () => {}
    chain.applyHardfork = (block, cb) => cb(null, { executed: false, distributed: 0, burned: 0 })
    chain.applyHardforkPostBlock = () => {}
    chain.minerWorker = () => {}
    chain.output = () => {}
    chain.saveSchedule = () => {}
    chain.minerSchedule = () => ({ shuffle: [] })
    global.eco.appendHistory = () => {}
    global.eco.nextBlock = () => {}
    global.eco.cleanHistory = () => {}
    global.dao.nextBlock = () => {}
    global.daoMaster.nextBlock = () => {}
    global.dao.activeProposalIDs = {}
    global.leaderStats = { processBlock() {} }
    global.txHistory = { processBlock() {} }
    global.notifications = { processBlock() {} }
    global.leaderHealth.persistCheckpoint = () => Promise.resolve(false)
    global.leaderHealth.loadCheckpoint = () => Promise.resolve(null)

    let aliceKeys = null
    let seedAccounts = null

    function makeAccounts() {
        const alice = chain.getNewKeyPair()
        const bob = chain.getNewKeyPair()
        const miner = chain.getNewKeyPair()
        aliceKeys = alice
        seedAccounts = {
            alice: account('alice', alice.pub, 1000),
            bob: account('bob', bob.pub, 0),
            miner1: account('miner1', miner.pub, 0)
        }
    }
    makeAccounts()

    async function seedDb(db) {
        for (const name of NAMES)
            await db.collection('accounts').insertOne(clone(seedAccounts[name]))
        await db.collection('state').insertOne({ _id: 0, headBlock: 0, appliedHead: 0 })
    }

    function resetCache() {
        global.cache.accounts = clone(seedAccounts)
        global.cache.contents = {}
        global.cache.distributed = {}
        global.cache.proposals = {}
        global.cache.playlists = {}
        global.cache.masterdao = {}
        global.cache.state = {}
        global.cache.leaders = {}
        global.cache.copy = {
            accounts: {}, contents: {}, distributed: {}, proposals: {},
            playlists: {}, masterdao: {}, state: {}
        }
        global.cache.changes = []
        global.cache.inserts = []
        global.cache.leaderChanges = []
        global.cache.pendingDerivedOps = []
    }

    async function reset(opts) {
        const db = makeFixtureDb({
            failBob: Boolean(opts && opts.failBob),
            delayMiner: Boolean(opts && opts.delayMiner)
        })
        await seedDb(db)
        global.db = db

        const genesis = chain.getGenesisBlock()
        chain.recentBlocks = [genesis]
        chain.recentTxs = {}
        chain.restoredBlocks = 0
        chain.pendingApply = null
        chain.applyQueue = new SerialQueue()
        chain.schedule = {
            shuffle: ['miner1', 'miner2', 'miner3', 'miner4', 'miner5']
                .map(name => ({ name }))
        }
        global.leaderHealth.leaders = {}
        global.leaderHealth._checkpointSeq = 0
        resetCache()

        if (isBson) {
            try { blocks.close() } catch (e) {}
            const bsonPath = path.join(process.env.BLOCKS_DIR, 'blocks.bson')
            const indexPath = path.join(process.env.BLOCKS_DIR, 'blocks.index')
            try { fs.rmSync(bsonPath, { force: true }) } catch (e) {}
            try { fs.rmSync(indexPath, { force: true }) } catch (e) {}
            await blocks.init({})
        }
        // A verified pre-apply checkpoint at #0. The restart scenario restores
        // this through the production stateSnapshot.restore(), not a manual copy.
        assert.strictEqual(await stateSnapshot.save(0), true)
        return { db, genesis }
    }

    function buildBlock(genesis) {
        const ts = Date.now()
        return {
            _id: 1,
            phash: genesis.hash,
            timestamp: ts,
            txs: [buildTransfer(aliceKeys, ts)],
            miner: 'miner1',
            missedBy: 'miner2',
            skips: ['miner2'],
            dist: 10,
            burn: 0,
            hash: 'block-1',
            signature: 'sig'
        }
    }

    function apply(block) {
        return new Promise(resolve => {
            chain.validateAndAddBlock(block, true, (err, applied) => resolve({ err, applied }))
        })
    }

    async function snapshot(db, block) {
        const accounts = {}
        for (const name of NAMES)
            accounts[name] = await db.collection('accounts').findOne({ name })
        const state = await db.collection('state').findOne({ _id: 0 })
        const stored = isBson
            ? { height: blocks.height, block: blocks.read(1) }
            : {
                height: (await db.collection('blocks').findOne({ _id: 1 })) ? 1 : 0,
                block: await db.collection('blocks').findOne({ _id: 1 })
            }
        const head = chain.getLatestBlock()
        return {
            accounts,
            state,
            cacheAccounts: clone(global.cache.accounts),
            leader: clone(global.leaderHealth.snapshot(1)),
            head: { _id: head._id, hash: head.hash, recent: chain.recentBlocks.length },
            stored,
            blockHash: block.hash
        }
    }

    let passed = 0
    let failed = 0
    async function test(name, fn) {
        try {
            await fn()
            console.log('  PASS: ' + name)
            passed++
        } catch (e) {
            console.log('  FAIL: ' + name + ' -- ' + (e && e.stack ? e.stack : e))
            failed++
        }
    }

    async function main() {
        console.log('=== R39: real transfer + partial flush (' + mode + ') ===\n')

        let block = null
        let cleanState = null

        await test('clean application: real transfer, reward, jail and durable head', async () => {
            const { db, genesis } = await reset({ failBob: false })
            if (!block) block = buildBlock(genesis)
            const r = await apply(block)
            assert.ok(!r.err, 'clean apply failed: ' + (r.err && r.err.stack))
            cleanState = await snapshot(db, block)
            assert.strictEqual(cleanState.accounts.alice.balance, 990, 'alice debited once')
            assert.strictEqual(cleanState.accounts.bob.balance, 10, 'bob credited once')
            assert.strictEqual(cleanState.accounts.miner1.balance, 10, 'leader reward persisted')
            assert.strictEqual(cleanState.state.appliedHead, 1, 'durable marker advanced')
            assert.strictEqual(cleanState.head._id, 1, 'in-memory head advanced')
            assert.strictEqual(cleanState.stored.height, 1, 'block store advanced')
            assert.strictEqual(cleanState.stored.block.hash, block.hash)
            assert.ok(cleanState.leader.miner2, 'jail state for the skipped leader exists')
            assert.strictEqual(cleanState.leader.miner2.jailed, true,
                'the skipped scheduled leader is jailed')
            assert.ok(cleanState.leader.miner2.jailUntil > 1,
                'the jail window is persisted')
        })

        await test('partial flush: alice lands, bob fails; retry equals a clean application', async () => {
            const { db } = await reset({ failBob: true, delayMiner: true })
            const b = block
            const startedAt = Date.now()
            const first = await apply(b)
            const elapsed = Date.now() - startedAt
            assert.ok(first.err, 'the partial flush must be reported')
            assert.ok(db._control.delayedAt > 0,
                'the delayed account write must have been in flight')
            assert.ok(elapsed >= db._control.delayMs - 5,
                'the flush must wait for the delayed write before reporting')
            const mid = await snapshot(db, b)
            assert.strictEqual(mid.accounts.alice.balance, 990,
                'alice write landed before the flush failed')
            assert.strictEqual(mid.accounts.bob.balance, 0,
                'bob write did not land: the flush is genuinely partial')
            assert.strictEqual(mid.accounts.miner1.balance, 10,
                'the delayed leader-reward write must be awaited, not lost')
            assert.strictEqual(mid.state.appliedHead, 0,
                'the durable marker must not advance on a partial flush')
            assert.strictEqual(mid.head._id, 0, 'the in-memory head must not advance')
            assert.strictEqual(mid.stored.height, 1, 'the block itself was stored')

            global.cache.rollback()
            assert.strictEqual(global.cache.accounts.alice.balance, 1000,
                'the caller rollback restores the pre-apply state')

            const retry = await apply(b)
            assert.ok(!retry.err, 'the same-block retry failed: ' + (retry.err && retry.err.stack))
            const after = await snapshot(db, b)
            assert.deepStrictEqual(after, cleanState,
                'resumed state must equal the clean application')
        })

        await test('restart: a partial flush is discarded via a verified pre-apply restore', async () => {
            const { db, genesis } = await reset({ failBob: true, delayMiner: true })
            const b = block
            const first = await apply(b)
            assert.ok(first.err, 'the partial flush must be reported')

            // A restart loses the in-memory journal. The block store is ahead,
            // the durable marker is behind: the startup reconcile must restore a
            // verified pre-apply state and replay the canonical block.
            chain.pendingApply = null
            chain.recentBlocks = [genesis]
            chain.applyQueue = new SerialQueue()
            global.leaderHealth.leaders = {}
            if (isBson) {
                blocks.close()
                await blocks.init({})
                assert.strictEqual(blocks.height, 1, 'the reopened store still has block #1')
            }

            const storeHead = isBson
                ? blocks.height
                : ((await db.collection('blocks').findOne({ _id: 1 })) ? 1 : 0)
            assert.strictEqual(storeHead, 1, 'the block store head is #1 after the restart')

            const result = await chain.reconcileIncompleteApply({
                blockStoreHead: storeHead,
                appliedHead: 0,
                restoreSnapshot: async () => {
                    const restored = await stateSnapshot.restore(0)
                    assert.strictEqual(restored, 0, 'the verified pre-apply snapshot is restored')
                    chain.recentBlocks = [genesis]
                    chain.recentTxs = {}
                    chain.pendingApply = null
                    chain.applyQueue = new SerialQueue()
                    global.leaderHealth.leaders = {}
                    global.leaderHealth._checkpointSeq = 0
                    resetCache()
                    return restored
                },
                replay: async (from, to) => {
                    assert.strictEqual(from, 1)
                    assert.strictEqual(to, 1)
                    const replay = await apply(b)
                    if (replay.err) throw replay.err
                }
            })
            assert.deepStrictEqual(result, { action: 'replayed', from: 0, head: 1 })

            const after = await snapshot(db, b)
            assert.deepStrictEqual(after, cleanState,
                'the restarted/replayed state must equal the clean application')
        })

        console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
            + ' (' + passed + ' passed, ' + failed + ' failed)')
        if (isBson) {
            try { blocks.close() } catch (e) {}
            try { fs.rmSync(process.env.BLOCKS_DIR, { recursive: true, force: true }) } catch (e) {}
        }
        process.exit(failed === 0 ? 0 : 1)
    }

    main().catch(e => {
        console.error(e)
        if (isBson) {
            try { blocks.close() } catch (ignored) {}
            try { fs.rmSync(process.env.BLOCKS_DIR, { recursive: true, force: true }) } catch (ignored) {}
        }
        process.exit(1)
    })
}

module.exports = run
