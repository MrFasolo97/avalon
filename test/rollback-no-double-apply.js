/* eslint-disable no-magic-numbers */
// == R21: rollback must not re-execute the blocks the snapshot already covers ==
// node test/rollback-no-double-apply.js
//
// R15 made the rollback replay base min(snapshotHeight, jailCheckpoint). But
// chain.rebuildState() is a FULL state replay: it re-executes transactions, eco,
// dao AND leaderHealth. Starting it below the snapshot therefore ran every block
// between the checkpoint and the snapshot a SECOND time on a state that already
// contained it — doubled transfers, doubled votes, or an "Invalid tx(s)" crash
// once the balances no longer matched the block.
//
// The contract pinned here:
//   * the full replay always starts at snapshotHeight + 1;
//   * the jail fold runs separately (no transactions) over the window the
//     snapshot could not cover;
//   * the resulting derived state equals a clean reference node that never
//     forked — asserted on the BALANCE, not only on head/jail.

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { makeDb, stateSnapshotOf, stateHash } = require('./lib/fakeMongoDb')

process.env.REBUILD_NO_VALIDATE = '1'
delete process.env.NOTIFICATIONS
process.env.BLOCKS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'avalon-r21-'))

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    maxTxPerBlock: 200, jsonMaxBytes: 60000, leaders: 5, blockTime: 3000,
    ecoBlocks: 10, ecoBlocksIncreasesSoon: false, txExpirationTime: 1000000,
    originHash: 'origin', maxReorgDepth: 10,
    jailEnabled: true, read: () => global.config
}
global.logr = {
    info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
    trace: () => {}, fatal: () => {}, cons: () => {}, econ: () => {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

const originalDb = makeDb()
global.db = originalDb
global.cache = { rollback: () => {}, clear: () => {}, processRebuildOps: (cb) => cb() }

const blocks = require('../src/blocks')
const dao = require('../src/dao')
const daoMaster = require('../src/daoMaster')
const eco = require('../src/economics')
const notifications = require('../src/notifications')
const leaderHealth = require('../src/leaderHealth')
const leaderStats = require('../src/leaderStats')

global.dao = dao
global.daoMaster = daoMaster
global.eco = eco
global.leaderHealth = leaderHealth
global.leaderStats = leaderStats
for (const mod of [dao, daoMaster, eco]) mod.nextBlock = () => {}
eco.appendHistory = () => {}
eco.cleanHistory = () => {}
notifications.processBlock = () => {}
leaderStats.processBlock = () => {}

// Jail fold: count every block folded, so a double fold is visible.
const jailFolds = []
leaderHealth.processBlock = (block) => { jailFolds.push(block._id) }
global.leaderHealth.jailActivationHeight = () => 1
leaderHealth.jailActivationHeight = () => 1
leaderHealth.persistCheckpoint = () => Promise.resolve(true)

const chain = require('../src/chain')
global.chain = chain
chain.output = () => {}
chain.cleanMemory = () => {}
chain.saveSchedule = () => {}
chain.minerSchedule = () => ({ shuffle: [] })
chain.executeBlockTransactions = (block, revalidate, cb) => {
    void (async () => {
        for (const tx of block.txs) {
            const account = await global.db.collection('accounts').findOne({ name: 'alice' })
            const balance = (account ? account.balance : 0) + tx.data.delta
            await global.db.collection('accounts').updateOne({ name: 'alice' }, { $set: { balance } })
        }
        await global.db.collection('state').updateOne(
            { _id: 0 }, { $set: { headBlock: block._id } }, { upsert: true })
        cb(block.txs.slice(), 0, 0)
    })()
}

const SNAPSHOT_HEIGHT = 3
const ANCESTOR = 5

const canonBlock = (height, phash) => ({
    _id: height, phash, timestamp: 1600000000000 + height * 3000,
    txs: height === 0 ? [] : [{ hash: 'canon-tx-' + height, data: { delta: height } }],
    miner: 'miner1', dist: 0, burn: 0, hash: 'canon-' + height
})

const applyDeltas = async (database, blocksToApply) => {
    for (const block of blocksToApply)
        for (const tx of block.txs) {
            const account = await database.collection('accounts').findOne({ name: 'alice' })
            await database.collection('accounts').updateOne({ name: 'alice' },
                { $set: { balance: account.balance + tx.data.delta } })
        }
    await database.collection('state').updateOne({ _id: 0 },
        { $set: { headBlock: blocksToApply[blocksToApply.length - 1]._id } }, { upsert: true })
}

const initDb = async (database) => {
    await database.collection('accounts').insertOne({ name: 'alice', balance: 0 })
    await database.collection('state').insertOne({ _id: 0, headBlock: 0 })
}

// The real rebuild, pointed at `database`.
const rebuild = (database, from, end) => {
    const previousDb = global.db
    global.db = database
    chain.blocksToRebuild = []
    chain.recentBlocks = []
    return new Promise((rs, rj) => chain.rebuildState(from, end, (e, builtTo) => {
        if (e) return rj(e)
        rs(builtTo)
    })).finally(() => { global.db = previousDb })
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
        if (process.env.DEBUG_TESTS) console.error(e)
        failed++
    }
}

async function main() {
    console.log('=== R21: no double application of snapshot transactions ===\n')

    // Canonical chain in the real BSON store, up to the ancestor.
    blocks.touch()
    blocks.fd = fs.openSync(path.join(process.env.BLOCKS_DIR, 'blocks.bson'), 'a+')
    blocks.fdIndex = fs.openSync(path.join(process.env.BLOCKS_DIR, 'blocks.index'), 'a+')
    blocks.bsonSize = 0n
    blocks.height = -1
    blocks.isOpen = true
    let phash = '0'
    for (let h = 0; h <= ANCESTOR; h++) {
        const block = canonBlock(h, phash)
        blocks.appendBlock(block)
        phash = block.hash
    }

    // The canonical prefix that a snapshot at SNAPSHOT_HEIGHT already covers.
    const prefix = [canonBlock(0, '0')].concat(Array.from({ length: SNAPSHOT_HEIGHT },
        (_, i) => canonBlock(i + 1, 'canon-' + i)))
    const tail = Array.from({ length: ANCESTOR - SNAPSHOT_HEIGHT },
        (_, i) => canonBlock(SNAPSHOT_HEIGHT + i + 1, 'canon-' + (SNAPSHOT_HEIGHT + i)))
    const expectedBalance = prefix.concat(tail)
        .reduce((sum, b) => sum + b.txs.reduce((s, t) => s + t.data.delta, 0), 0)

    // A clean reference node: same blocks, replayed once from the snapshot.
    const referenceDb = makeDb()
    await initDb(referenceDb)
    await applyDeltas(referenceDb, prefix)
    await rebuild(referenceDb, SNAPSHOT_HEIGHT + 1, ANCESTOR)
    const reference = await stateSnapshotOf(referenceDb)
    assert.strictEqual(reference.accounts[0].balance, expectedBalance)

    await test('the full replay starts at snapshot+1, so nothing is applied twice', async () => {
        const db = makeDb()
        await initDb(db)
        await applyDeltas(db, prefix)          // the snapshot already covers 0..3
        global.db = db
        await rebuild(db, SNAPSHOT_HEIGHT + 1, ANCESTOR)
        const state = await stateSnapshotOf(db)
        assert.strictEqual(state.headBlock, ANCESTOR)
        assert.strictEqual(state.accounts[0].balance, expectedBalance,
            'the balance must match a single application of every transaction')
        assert.strictEqual(stateHash(state), stateHash(reference),
            'the whole derived state must equal the clean reference node')
    })

    await test('starting below the snapshot double-applies and is therefore rejected', async () => {
        const db = makeDb()
        await initDb(db)
        await applyDeltas(db, prefix)
        global.db = db
        // Simulate the R21 bug: replay from the checkpoint instead of the snapshot.
        await rebuild(db, 1, ANCESTOR)
        const state = await stateSnapshotOf(db)
        assert.notStrictEqual(state.accounts[0].balance, expectedBalance,
            'the pre-fix behaviour MUST double count, otherwise this test proves nothing')
        assert.ok(state.accounts[0].balance > expectedBalance)
    })

    await test('the jail fold covers restored+1..snapshot, disjoint from the replay', async () => {
        jailFolds.length = 0
        const db = makeDb()
        await initDb(db)
        await applyDeltas(db, prefix)
        global.db = db
        // The rollback caller refolds the missing jail window separately.
        await new Promise((rs, rj) => chain.rebuildLeaderHealth(
            (e) => e ? rj(e) : rs(), null, 2, SNAPSHOT_HEIGHT))
        const folded = jailFolds.slice().sort((a, b) => a - b)
        assert.deepStrictEqual(folded, [2, 3],
            'the jail window is restored+1..snapshot, got ' + JSON.stringify(folded))

        jailFolds.length = 0
        await rebuild(db, SNAPSHOT_HEIGHT + 1, ANCESTOR)
        const replayFolded = jailFolds.slice().sort((a, b) => a - b)
        assert.deepStrictEqual(replayFolded, [4, 5],
            'the full replay folds snapshot+1..ancestor, got ' + JSON.stringify(replayFolded))
        assert.ok(Math.max(...folded) < Math.min(...replayFolded),
            'the two folds must not overlap')
    })

    await test('rebuildLeaderHealth with an explicit endHeight stops at the ancestor', async () => {
        jailFolds.length = 0
        const db = makeDb()
        await initDb(db)
        await applyDeltas(db, prefix)
        global.db = db
        // The chain head is still the ancestor here; ask for a fold that stops
        // at snapshotHeight and confirm nothing above it was folded.
        await new Promise((rs, rj) => chain.rebuildLeaderHealth(
            (e) => e ? rj(e) : rs(), null, 1, SNAPSHOT_HEIGHT))
        assert.ok(jailFolds.every(h => h <= SNAPSHOT_HEIGHT),
            'no block above endHeight may be folded, got ' + JSON.stringify(jailFolds))
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main()
