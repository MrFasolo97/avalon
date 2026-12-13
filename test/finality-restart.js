/* eslint-disable no-magic-numbers */
// == R40: durable local finality across restart / rejoin ==
// node test/finality-restart.js
//
// A proof-gated reorg may only discard blocks ABOVE the last height this node
// finalized itself with a COMMIT quorum. Recovery can append a tail without a
// local COMMIT quorum, so on restart we must be able to tell:
//   * a locally finalized block -> protected, even after restart;
//   * a recovered queue           -> reorg-able.
//
// The durable floor lives in the `consensusFinality` collection (outside the
// state-snapshot swap set). It is restored ONLY after the stored hash matches
// the canonical local block at that height; until then localFinality() keeps the
// conservative current-head fallback.

const assert = require('assert')
const { makeDb } = require('./lib/fakeMongoDb')

process.env.PERSIST_MAX_MS = '100'

const logs = []
global.logr = {
    info: m => logs.push(['info', String(m)]),
    warn: m => logs.push(['warn', String(m)]),
    error: m => logs.push(['error', String(m)]),
    debug: () => {}, cons: () => {}, fatal: () => {}, econ: () => {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

const db = makeDb('avalon')
global.db = db
const hashes = {}
for (let h = 0; h <= 10; h++) hashes[h] = 'h' + h
let head = { _id: 10, hash: 'h10' }
global.chain = {
    getLatestBlock: () => head,
    readBlockHashAt: (h, cb) => cb(null, hashes[h] || null)
}
global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5, consensusRounds: 2, quorumMin: 3
}

const consensus = require('../src/consensus')
const events = require('../src/events')

let passed = 0
let failed = 0
async function test(name, fn) {
    try {
        await consensus._finalityTail
        await db.collection('consensusFinality').deleteMany({})
        consensus._localFinalizedHeight = null
        consensus._localFinalizedHash = null
        consensus._durableFinality = false
        consensus._finalityReason = null
        consensus._finalityTail = Promise.resolve()
        events._reset()
        head = { _id: 10, hash: 'h10' }
        await fn()
        console.log('  PASS: ' + name)
        passed++
    } catch (e) {
        console.log('  FAIL: ' + name + ' — ' + e.message)
        failed++
    }
}

async function main() {
    console.log('=== R40: durable local finality ===\n')

    await test('persisted finality is restored after restart only once verified', async () => {
        consensus.recordLocalFinalized(7, 'h7')
        await consensus._finalityTail

        const doc = await db.collection('consensusFinality').findOne({ _id: 0 })
        assert.strictEqual(doc.height, 7)
        assert.strictEqual(doc.hash, 'h7')

        // Restart: the in-memory floor is gone. Until the durable one is
        // verified, the floor is the current head — conservative.
        consensus._localFinalizedHeight = null
        consensus._localFinalizedHash = null
        consensus._durableFinality = false
        const fallback = consensus.localFinality()
        assert.strictEqual(fallback.height, 10, 'restart must start on the head fallback')
        assert.strictEqual(fallback.source, 'head-fallback')

        const loaded = await consensus.loadLocalFinality(db)
        assert.strictEqual(loaded.verified, true)
        assert.strictEqual(loaded.height, 7)

        const floor = consensus.localFinality()
        assert.strictEqual(floor.height, 7)
        assert.strictEqual(floor.hash, 'h7')
        assert.strictEqual(floor.source, 'local-finalized')
        assert.strictEqual(floor.durable, true)
        assert.ok(events.list({ type: 'local-finality-restored' }).length === 1)
    })

    await test('the recovered tail is above the floor and the finalized block is not', async () => {
        consensus.recordLocalFinalized(7, 'h7')
        await consensus._finalityTail
        await consensus.loadLocalFinality(db)

        const floor = consensus.localFinality()
        // Head was advanced by recovery without a local COMMIT quorum.
        assert.strictEqual(floor.height, 7, 'the floor is the finalized height, not the head')
        assert.strictEqual(head._id, 10)
        for (const h of [8, 9, 10])
            assert.ok(h > floor.height, 'recovered #' + h + ' must be reorg-able')
        assert.strictEqual(7, floor.height, 'locally finalized #7 must be protected')
    })

    await test('a durable hash that does not match the canonical block is rejected', async () => {
        await db.collection('consensusFinality').updateOne(
            { _id: 0 },
            { $set: { height: 7, hash: 'not-h7' } },
            { upsert: true })
        const loaded = await consensus.loadLocalFinality(db)
        assert.strictEqual(loaded.verified, false)
        assert.strictEqual(loaded.reason, 'canonical-hash-mismatch')

        const floor = consensus.localFinality()
        assert.strictEqual(floor.height, 10, 'unverified finality must fall back to head')
        assert.strictEqual(floor.source, 'head-fallback')
        assert.strictEqual(consensus.localFinalityStatus().reason, 'canonical-hash-mismatch')
        const rejected = events.list({ type: 'local-finality-rejected' })
        assert.strictEqual(rejected.length, 1)
        assert.strictEqual(rejected[0].data.reason, 'canonical-hash-mismatch')
    })

    await test('durable finality above the canonical head is rejected', async () => {
        await db.collection('consensusFinality').updateOne(
            { _id: 0 },
            { $set: { height: 11, hash: 'h11' } },
            { upsert: true })
        const loaded = await consensus.loadLocalFinality(db)
        assert.strictEqual(loaded.verified, false)
        assert.strictEqual(loaded.reason, 'above-canonical-head')
        assert.strictEqual(consensus.localFinality().height, 10)
    })

    await test('a missing durable floor keeps the conservative head fallback', async () => {
        const loaded = await consensus.loadLocalFinality(db)
        assert.strictEqual(loaded.verified, false)
        assert.strictEqual(loaded.reason, 'no-durable-finality')
        assert.strictEqual(consensus.localFinality().source, 'head-fallback')
    })

    await test('a late durable write cannot lower a newer floor', async () => {
        assert.strictEqual(await consensus.persistLocalFinality(9, 'h9', db), true)
        assert.strictEqual(await consensus.persistLocalFinality(8, 'h8', db), false)
        const doc = await db.collection('consensusFinality').findOne({ _id: 0 })
        assert.strictEqual(doc.height, 9)
        assert.strictEqual(doc.hash, 'h9')
    })

    await test('loading never lowers an in-memory floor that is already higher', async () => {
        await db.collection('consensusFinality').updateOne(
            { _id: 0 },
            { $set: { height: 7, hash: 'h7' } },
            { upsert: true })
        consensus._localFinalizedHeight = 8
        consensus._localFinalizedHash = 'h8'
        const loaded = await consensus.loadLocalFinality(db)
        assert.strictEqual(loaded.verified, true)
        assert.strictEqual(loaded.height, 8)
        assert.strictEqual(loaded.reason, 'in-memory-floor-higher')
        assert.strictEqual(consensus.localFinality().height, 8)
    })

    await test('two different hashes at the same finalized height keep the first', async () => {
        consensus.recordLocalFinalized(7, 'h7')
        consensus.recordLocalFinalized(7, 'other-7')
        await consensus._finalityTail
        assert.strictEqual(consensus.localFinality().hash, 'h7')
        assert.ok(logs.some(l => l[1].includes('local finality conflict')))
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main().catch(e => { console.error(e); process.exit(1) })
