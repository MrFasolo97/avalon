/* eslint-disable no-magic-numbers */
// == R39: checkpoint writes are bounded and monotone ==
// node test/jail-checkpoint-monotonic.js
//
// The serial block-apply path awaited leaderHealth.persistCheckpoint, whose
// replaceOne had no maxTimeMS and no wall-clock bound: a stalled pool/network
// parked the apply queue forever. Simply abandoning the wait is not enough
// either — the late write could still land after a newer checkpoint (or one
// restored by a rollback) and overwrite it.
//
// This suite uses the in-memory Mongo fixture with a controllable update delay:
//   1. a write that times out but completes late cannot overwrite a newer write;
//   2. a rollback restore fences a checkpoint write that was already in flight;
//   3. the surviving document is coherent in height, hash and sequence.

const assert = require('assert')
const { makeDb } = require('./lib/fakeMongoDb')

// Small, validated operation timeout so the test does not wait for seconds.
process.env.PERSIST_MAX_MS = '40'

global.logr = { info(){}, warn(){}, debug(){}, error(){}, trace(){}, cons(){}, fatal(){} }
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

const baseDb = makeDb('avalon')
// A stable jailCheckpoint collection whose updateOne can be delayed, simulating
// a write that is still in flight after the apply path stopped waiting for it.
const realCollection = baseDb.collection.bind(baseDb)
const checkpointCol = realCollection('jailCheckpoint')
const origUpdateOne = checkpointCol.updateOne.bind(checkpointCol)
let updateDelayMs = 0
checkpointCol.updateOne = async (query, update, opts) => {
    const wait = updateDelayMs
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
    return origUpdateOne(query, update, opts)
}
baseDb.collection = (name) => name === 'jailCheckpoint' ? checkpointCol : realCollection(name)
global.db = baseDb

const leaderHealth = require('../src/leaderHealth')
const stateSnapshot = require('../src/stateSnapshot')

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

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

async function reset() {
    updateDelayMs = 0
    leaderHealth._checkpointTail = Promise.resolve()
    leaderHealth._checkpointSeq = 0
    leaderHealth.leaders = {}
    await checkpointCol.deleteMany({})
    await baseDb.collection('state').deleteMany({})
}

async function main() {
    console.log('=== R39: monotone jail checkpoints ===\n')

    await test('a timed-out checkpoint that completes late cannot overwrite a newer one', async () => {
        await reset()
        // Seed an existing checkpoint so the next writes take the update path.
        assert.strictEqual(await leaderHealth.persistCheckpoint(5, 'h5', baseDb), true)

        updateDelayMs = 300
        const slow = leaderHealth.persistCheckpoint(10, 'h10', baseDb)
        await sleep(60) // the 40 ms bound elapses; `slow` is still in flight
        updateDelayMs = 0
        const newer = leaderHealth.persistCheckpoint(11, 'h11', baseDb)
        assert.strictEqual(await newer, true, 'the newer write must succeed')
        assert.strictEqual(await slow, false, 'the old write must report its timeout')

        // Let the delayed update finally land. Its (height, hash, writeSeq)
        // filter no longer matches the newer document.
        await sleep(350)
        const doc = await leaderHealth.loadCheckpoint(baseDb)
        assert.strictEqual(doc.lastProcessedHeight, 11,
            'the late write must not regress the checkpoint height')
        assert.strictEqual(doc.lastProcessedHash, 'h11',
            'the late write must not regress the checkpoint hash')
        assert.ok(doc.writeSeq >= 3, 'the surviving write keeps the newest sequence')
    })

    await test('a rollback restore fences an in-flight checkpoint write', async () => {
        await reset()
        process.env.AUTO_ROLLBACK = '1'
        try {
            await baseDb.collection('state').updateOne(
                { _id: 0 }, { $set: { headBlock: 20 } }, { upsert: true })
            assert.strictEqual(await leaderHealth.persistCheckpoint(20, 'h20', baseDb), true)
            assert.strictEqual(await stateSnapshot.save(20), true)

            // A write for a competing branch at 21 is already in flight when the
            // rollback restores the checkpoint at 20.
            updateDelayMs = 300
            const late = leaderHealth.persistCheckpoint(21, 'old-branch', baseDb)
            await sleep(60)
            updateDelayMs = 0

            const restored = await stateSnapshot.restore(20)
            assert.strictEqual(restored, 20)
            // Production does this inside mongo.resetDerivedState().
            await leaderHealth.markCheckpointRestored(baseDb)

            await sleep(350)
            assert.strictEqual(await late, false)
            const doc = await leaderHealth.loadCheckpoint(baseDb)
            assert.strictEqual(doc.lastProcessedHeight, 20,
                'the restored height must survive the late write')
            assert.strictEqual(doc.lastProcessedHash, 'h20',
                'the restored branch must not be replaced by the late write')
            assert.ok(doc.writeSeq >= 3, 'the restore bumps the sequence')
        } finally {
            delete process.env.AUTO_ROLLBACK
            for (const name of stateSnapshot.collections)
                await baseDb.collection('stateSnapshot_20_' + name).deleteMany({})
            await baseDb.collection('stateSnapshots').deleteMany({})
        }
    })

    await test('legacy checkpoint without writeSeq: the restore fence protects the restored document', async () => {
        await reset()
        process.env.AUTO_ROLLBACK = '1'
        try {
            // A checkpoint written by a pre-R39 node has no writeSeq. The first
            // conditional write after the upgrade reads it and builds a filter
            // that matches only the un-upgraded document ($exists:false). It is
            // still in flight when a rollback restores the legacy document and
            // bumps its sequence.
            await checkpointCol.insertOne({
                _id: leaderHealth.checkpointId,
                lastProcessedHeight: 5,
                lastProcessedHash: 'h5',
                leaders: {}
            })
            await baseDb.collection('state').updateOne(
                { _id: 0 }, { $set: { headBlock: 5 } }, { upsert: true })
            assert.strictEqual(await stateSnapshot.save(5), true)

            updateDelayMs = 300
            const legacy = leaderHealth.persistCheckpoint(10, 'h10', baseDb)
            await sleep(60) // the 40 ms bound elapsed; the update is in flight
            updateDelayMs = 0

            assert.strictEqual(await stateSnapshot.restore(5), 5)
            // Production does this inside mongo.resetDerivedState().
            await leaderHealth.markCheckpointRestored(baseDb)

            await sleep(350)
            assert.strictEqual(await legacy, false, 'the conditional write timed out')
            const doc = await leaderHealth.loadCheckpoint(baseDb)
            // The late write's filter requires writeSeq to be absent; the
            // restored document has one, so the restored branch survives.
            assert.strictEqual(doc.lastProcessedHeight, 5,
                'the restored legacy height must survive the late write')
            assert.strictEqual(doc.lastProcessedHash, 'h5',
                'the restored branch must not be replaced by the late write')
            assert.ok(doc.writeSeq >= 2, 'the restore bumps the sequence')
            assert.ok(leaderHealth._checkpointSeq >= 2,
                'the in-memory sequence was bumped by the restore')
        } finally {
            delete process.env.AUTO_ROLLBACK
            for (const name of stateSnapshot.collections)
                await baseDb.collection('stateSnapshot_5_' + name).deleteMany({})
            await baseDb.collection('stateSnapshots').deleteMany({})
        }
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main().catch(e => { console.error(e); process.exit(1) })
