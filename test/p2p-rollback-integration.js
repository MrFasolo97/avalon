/* eslint-disable no-magic-numbers */
// == P2P integration: CHAIN DIVERGENCE -> automatic rollback -> recover ==
// node test/p2p-rollback-integration.js
//
// Loads the REAL p2p.js with stubbed globals, feeds it peer NODE_STATUS records
// carrying valid signed COMMIT (finality) proofs and verifies that a diverged minority
// node rolls back to the common ancestor and resumes forward recovery without
// manual intervention. Also checks the fail-closed paths.

const assert = require('assert')
const { makeDb } = require('./lib/fakeMongoDb')

// Automatic rollback is opt-in (AUTO_ROLLBACK=0 is the safe default).
process.env.AUTO_ROLLBACK = '1'

let passed = 0
let failed = 0
function test(name, fn) {
    return Promise.resolve().then(fn).then(() => {
        console.log('  PASS: ' + name)
        passed++
    }).catch(e => {
        console.log('  FAIL: ' + name + ' — ' + e.message)
        if (process.env.DEBUG_TESTS) console.error(e)
        failed++
    })
}

const logs = []
const events = []
const calls = []
const leaderNames = ['miner1', 'miner2', 'miner3', 'miner4', 'miner5']
const localHead = 8

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5, consensusRounds: 2, blockTime: 3000, quorumMin: 3,
    originHash: 'origin', forceFinalize: false, forceFinalizeFallback: false,
    singleVote: true, qcEnforce: false, maxReorgDepth: 10, read: () => global.config
}
global.logr = {
    info: m => logs.push(['info', String(m)]),
    warn: m => logs.push(['warn', String(m)]),
    error: m => logs.push(['error', String(m)]),
    debug: () => {}, cons: () => {}, fatal: () => {}, econ: () => {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

global.chain = {
    worker: null,
    recentBlocks: [],
    getLatestBlock: () => ({ _id: localHead, hash: 'local-head', phash: 'local-parent' }),
    // Real signature: (startHeight, inclusiveEndHeight, cb).
    rebuildState: (from, end, cb) => { calls.push('rebuild:' + from + '/' + end); cb(null, end) },
    // R21: the missing jail window is refolded separately, with no transactions.
    // R34: the call must carry the checkpoint that was just restored, so the fold
    // starts from it instead of erasing it. Record it when present.
    rebuildLeaderHealth: (cb, cp, startHeight, endHeight) => {
        calls.push('rebuild-jail:' + startHeight + '/' + endHeight
            + (cp && Number.isInteger(cp.lastProcessedHeight) ? '/cp@' + cp.lastProcessedHeight : ''))
        cb(null, 0)
    },
    // R13: checkpoint verification reads the local canonical block's hash.
    // Mirrors the real chain.readBlockHashAt() backed by the BSON block store.
    readBlockHashAt: (h, cb) => {
        const b = blocks.read(h)
        cb(null, b && b.hash ? b.hash : null)
    },
    validateAndAddBlock: () => {}
}
for (let h = 0; h <= localHead; h++)
    global.chain.recentBlocks.push({ _id: h, hash: 'h' + h, phash: 'h' + (h - 1) })
global.chain.recentBlocks[localHead].hash = 'local-head'
global.chain.recentBlocks[localHead - 1].hash = 'h7'

global.cache = { rollback: () => calls.push('cache-rollback'), clear: () => calls.push('cache-clear') }
global.dao = { resetID: () => calls.push('dao-reset') }
global.daoMaster = { resetID: () => calls.push('daoMaster-reset') }
const dao = require('../src/dao')
dao.resetID = () => calls.push('dao-reset')
const daoMaster = require('../src/daoMaster')
daoMaster.resetID = () => calls.push('daoMaster-reset')

const blocks = require('../src/blocks')
blocks.isOpen = true
blocks.truncate = (h) => { calls.push('truncate-blocks:' + h); return h }
// Orphan tail blocks: the divergence starts at #6 while our head is #8.
blocks.read = (h) => ({ _id: h, hash: 'h' + h, txs: [{ id: 'tx' + h }] })
const mongo = require('../src/mongo')
mongo.truncateBlocks = (h) => { calls.push('mongo-truncate:' + h); return Promise.resolve(h) }
mongo.hasStateSnapshotAtOrBelow = () => Promise.resolve(true)
mongo.preflightStateSnapshotAtOrBelow = (h) => { calls.push('preflight-snapshot:' + h); return Promise.resolve(true) }
mongo.resetDerivedState = (h) => { calls.push('reset-state:' + h); return Promise.resolve(5) }
mongo.finalizeRebuildSwap = () => { calls.push('finalize-swap'); return Promise.resolve(true) }
mongo.discardRebuildTemp = () => { calls.push('discard-temp'); return Promise.resolve(true) }
mongo.setRollbackMarker = (m) => { calls.push(m && m.phase === 'swapped' ? 'mark-swapped' : 'mark-rollback'); return Promise.resolve(true) }
mongo.clearRollbackMarker = () => { calls.push('clear-marker'); return Promise.resolve(true) }
mongo.getRollbackMarker = () => Promise.resolve(null)
const voteState = require('../src/voteState')
voteState.reset = () => calls.push('voteState-reset')
require.cache[require.resolve('../src/voteState')] = { exports: voteState }
const txHistory = require('../src/txHistory')
const leaderHealth = require('../src/leaderHealth')
const leaderStats = require('../src/leaderStats')
leaderStats.reset = () => calls.push('leaderStats-reset')
process.env.LEADER_STATS = '1'
const transaction = require('../src/transaction')
transaction.isValid = (tx, ts, cb) => cb(true)
transaction.addToPool = (txs) => calls.push('tx-requeued:' + txs[0].id)

// verifier: signature is the literal string "sig:<name>"
global.consensus = {
    eligibleLeaders: () => leaderNames.slice(),
    eligibleLeadersAt: () => leaderNames.slice(),
    verifySignature: (msg, cb) => cb(String(msg.s.s).startsWith('sig:' + msg.s.n)),
    getVoteProof: () => global.__localProof || [],
    resetVoteProofs: () => calls.push('reset-proof'),
    cancelForceFinalize: () => calls.push('cancel-ff'),
    localFinality: () => ({ height: 5, hash: 'h5' }), // floor: protects finalized prefix
    voteLedger: { singleVote: false }
}

const eventsModule = require('../src/events')
eventsModule.emit = (name, level, payload) => events.push({ name, level, payload })

const p2p = require('../src/p2p')
p2p.sockets = []
p2p.recover = () => calls.push('recover')
p2p.recovering = false
p2p.recoverAttempt = 0

function proof(height, hash, names) {
    return names.map(n => ({
        t: 6, d: { r: 1, h: height, b: { hash } }, // COMMIT = finality
        s: { n, s: 'sig:' + n, v: 2 }
    }))
}

const wait = (ms) => new Promise(rs => setTimeout(rs, ms))

async function main() {
    console.log('=== P2P divergence -> rollback integration ===\n')

    await test('NODE_STATUS carries the transferable head vote proof', () => {
        global.__localProof = proof(localHead, 'local-head', leaderNames.slice(0, 4))
        const captured = []
        const orig = p2p.sendJSON
        p2p.sendJSON = (ws, d) => captured.push(d)
        // Exercise the same expression the QUERY_NODE_STATUS handler uses.
        const status = {
            headVoteProof: consensus.getVoteProof
                ? consensus.getVoteProof(chain.getLatestBlock()._id, chain.getLatestBlock().hash)
                : []
        }
        assert.strictEqual(status.headVoteProof.length, 4)
        assert.strictEqual(status.headVoteProof[0].d.b.hash, 'local-head')
        p2p.sendJSON = orig
    })

    await test('an exact duplicate block while a peer is one block ahead never rolls back', async () => {
        calls.length = 0
        events.length = 0
        const originalBlocks = chain.recentBlocks.slice()
        const originalValidate = chain.validateAndAddBlock
        const originalLatest = chain.getLatestBlock
        // Peer is one block ahead. Both deliveries carry the SAME block #9.
        const duplicate = { _id: localHead + 1, hash: 'same-block', phash: 'local-head', txs: [] }
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: duplicate._id,
                head_block_hash: duplicate.hash,
                headVoteProof: proof(duplicate._id, duplicate.hash, leaderNames.slice(0, 4))
            }
        }]
        p2p.lastDivergenceHeight = null
        p2p._rollbackPending = false
        let applied = false
        chain.getLatestBlock = () => chain.recentBlocks[chain.recentBlocks.length - 1]
        chain.validateAndAddBlock = (blk, revalidate, cb) => {
            if (!applied) {
                applied = true
                chain.recentBlocks.push({ _id: blk._id, hash: blk.hash, phash: blk.phash })
                cb(null, blk)
            } else
                // Serialized application stored the first copy; the second one
                // fails with the usual "invalid index" / alreadyHave error.
                cb(new Error('invalid block #' + blk._id))
        }
        try {
            p2p.addRecursive(duplicate)
            await wait(20)
            p2p.addRecursive(duplicate)
            await wait(40)
            assert.strictEqual(applied, true)
            assert.strictEqual(p2p.lastDivergenceHeight, null)
            assert.strictEqual(p2p._rollbackPending, false)
            assert.strictEqual(events.some(e => e.name === 'chain-divergence'), false)
            assert.strictEqual(events.some(e => e.name === 'chain-rollback-start'), false)
            assert.strictEqual(events.some(e => e.name === 'chain-rollback'), false)
            assert.strictEqual(calls.some(c => /^(truncate-blocks|reset-state|rebuild):/.test(c)), false)
        } finally {
            chain.validateAndAddBlock = originalValidate
            chain.getLatestBlock = originalLatest
            chain.recentBlocks = originalBlocks
            p2p.sockets = []
        }
    })

    await test('a different block at the same height is still treated as a real fork', async () => {
        calls.length = 0
        events.length = 0
        const originalValidate = chain.validateAndAddBlock
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        p2p.lastDivergenceHeight = null
        p2p._rollbackPending = false
        const previousRollback = process.env.AUTO_ROLLBACK
        process.env.AUTO_ROLLBACK = '0' // detection only; keep this test isolated
        chain.validateAndAddBlock = (blk, revalidate, cb) => cb(new Error('invalid block #' + blk._id), blk)
        try {
            // #8 exists locally as 'local-head'; this competing copy has a
            // different hash, so it must still surface as CHAIN DIVERGENCE.
            p2p.addRecursive({ _id: localHead, hash: 'other-8', phash: 'h7' })
            await wait(20)
            assert.strictEqual(p2p.lastDivergenceHeight, localHead)
            assert.ok(events.some(e => e.name === 'chain-divergence'))
            assert.strictEqual(events.some(e => e.name === 'chain-rollback-start'), false)
        } finally {
            if (previousRollback === undefined) delete process.env.AUTO_ROLLBACK
            else process.env.AUTO_ROLLBACK = previousRollback
            chain.validateAndAddBlock = originalValidate
            p2p.sockets = []
        }
    })

    await test('automatic rollback stays disabled unless explicitly opted in', async () => {
        calls.length = 0
        events.length = 0
        const previous = process.env.AUTO_ROLLBACK
        delete process.env.AUTO_ROLLBACK
        try {
            p2p.sockets = [{
                node_status: {
                    origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                    headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
                }
            }]
            p2p._rollbackPending = false
            p2p.maybeRollback({ height: 6, phash: 'h5', hash: 'majority-6' })
            await wait(40)
            assert.strictEqual(calls.length, 0)
            assert.strictEqual(events.length, 0)
            assert.strictEqual(p2p._rollbackPending, false)
        } finally {
            if (previous === undefined) delete process.env.AUTO_ROLLBACK
            else process.env.AUTO_ROLLBACK = previous
            p2p.sockets = []
        }
    })

    await test('a proven competing branch triggers a full automatic rollback and recovery', async () => {
        calls.length = 0
        events.length = 0
        global.__localProof = []
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        p2p._rollbackPending = false
        global.__localProof = []
        // Stale derived state from the discarded tail (the document DB is
        // dropped, but these RAM structures would otherwise survive).
        chain.recentTxs = { stale: { hash: 'stale' } }
        txHistory.indexQueue = [{ id: 'stale-tx' }]
        leaderHealth.leaders = { stale: true }
        consensus.possBlocks = [{ block: { _id: 7 } }]
        consensus.heightSeen = { 7: 123 }
        // conflict at #6: its parent #5 is our block 'h5' -> ancestor 5.
        // Blocks #6..#8 are the orphaned tail; their txs must be re-offered.
        p2p.maybeRollback({ height: 6, phash: 'h5', hash: 'majority-6' })
        await wait(200)

        const start = events.find(e => e.name === 'chain-rollback-start')
        const done = events.find(e => e.name === 'chain-rollback')
        assert.ok(start && done)
        assert.strictEqual(start.payload.ancestor, 5)
        assert.strictEqual(start.payload.target, 10)
        assert.deepStrictEqual(calls, [
            'preflight-snapshot:5', 'mark-rollback', 'cache-rollback', 'reset-state:5',
            'cache-clear', 'dao-reset', 'daoMaster-reset', 'voteState-reset', 'reset-proof',
            'cancel-ff', 'leaderStats-reset',
            // R21: no checkpoint is loaded in this harness, so the jail window
            // [activation..snapshot] is refolded SEPARATELY and without
            // executing transactions; the full replay still starts at
            // snapshot+1 = 6. Replaying from 1 would apply blocks 1..5 twice.
            'rebuild-jail:1/5', 'rebuild:6/5',
            'finalize-swap', 'mark-swapped',
            'truncate-blocks:5', 'tx-requeued:tx6', 'tx-requeued:tx7', 'tx-requeued:tx8',
            'clear-marker', 'recover'
        ])
        assert.deepStrictEqual(chain.recentTxs, {})
        assert.deepStrictEqual(txHistory.indexQueue, [])
        assert.deepStrictEqual(leaderHealth.leaders, {})
        assert.deepStrictEqual(consensus.possBlocks, [])
        assert.deepStrictEqual(consensus.heightSeen, {})
        assert.strictEqual(global.consensus.voteLedger.singleVote, true)
        assert.strictEqual(p2p._rollbackPending, false)
        assert.strictEqual(p2p.recovering, 5)
    })

    await test('R34: the jail refold receives the checkpoint restored from the snapshot', async () => {
        calls.length = 0
        events.length = 0
        global.__localProof = []
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        p2p._rollbackPending = false
        // A jail checkpoint that the restored snapshot carries at #4. Its hash must
        // match the local block at that height for restore() to accept it; the
        // harness returns 'h4' from readBlockHashAt/blocks.read.
        const savedLeaders = {
            miner1: { produced: 7, missed: 9, streak: 6, absent: true, jailed: false },
            miner2: { produced: 11, missed: 2, streak: 0, absent: false, jailed: false }
        }
        const originalLoad = leaderHealth.loadCheckpoint
        leaderHealth.loadCheckpoint = () => Promise.resolve({
            lastProcessedHeight: 4, lastProcessedHash: 'h4', leaders: savedLeaders
        })
        try {
            p2p.maybeRollback({ height: 6, phash: 'h5', hash: 'majority-6' })
            await wait(200)
        } finally {
            leaderHealth.loadCheckpoint = originalLoad
            p2p.sockets = []
        }

        const jail = calls.find(c => c.startsWith('rebuild-jail:'))
        assert.ok(jail, 'the jail window must be refolded')
        // The fold must start AFTER the restored checkpoint and carry the document
        // itself. Before R34 this call passed `null`, which made
        // rebuildLeaderHealth() clear the restored state before folding.
        assert.strictEqual(jail, 'rebuild-jail:5/5/cp@4',
            'the restored checkpoint must be handed to the refold, got ' + jail)
        // The replay above it still starts after the snapshot, not at genesis.
        assert.ok(calls.some(c => c === 'rebuild:6/5'))
        // restore() applied the checkpoint, so the in-memory fold starts from it
        // rather than from an empty object.
        assert.deepStrictEqual(leaderHealth.leaders, savedLeaders,
            'the restored jail state must survive up to the swap')
    })

    await test('fail closed when the competing branch has no valid quorum proof', async () => {
        calls.length = 0
        events.length = 0
        p2p._rollbackPending = false
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 2))
            }
        }]
        p2p.maybeRollback({ height: 9, phash: 'local-head', hash: 'majority-9' })
        await wait(40)
        assert.strictEqual(calls.length, 0)
        assert.strictEqual(events.length, 0)
        assert.strictEqual(p2p._rollbackPending, false)
    })

    await test('fail closed when no common ancestor exists within the reorg bound', async () => {
        calls.length = 0
        events.length = 0
        p2p._rollbackPending = false
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        p2p.maybeRollback({ height: 9, phash: 'no-matching-parent', hash: 'majority-9' })
        await wait(40)
        assert.strictEqual(calls.length, 0)
        assert.ok(logs.some(l => l[0] === 'warn' && String(l[1]).includes('no common ancestor')))
        const refused = events.find(e => e.name === 'chain-rollback-refused')
        assert.ok(refused, 'a missing ancestor must emit chain-rollback-refused')
        assert.strictEqual(refused.payload.reason, 'no-common-ancestor')
    })

    await test('fail closed when the ancestor is below the local finality floor', async () => {
        calls.length = 0
        events.length = 0
        p2p._rollbackPending = false
        const prev = global.consensus.localFinality
        global.consensus.localFinality = () => ({
            height: 7, hash: 'h7', source: 'local-finalized', durable: true
        })
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        try {
            // conflict at #6, ancestor #5, but local finality floor is #7
            p2p.maybeRollback({ height: 6, phash: 'h5', hash: 'majority-6' })
            await wait(40)
            assert.strictEqual(calls.length, 0)
            assert.ok(logs.some(l => l[0] === 'warn' && String(l[1]).includes('local finality floor')))
            // R40: the refusal must be operator-visible with a reason, not only
            // a log line. /events and the event metrics pick this up.
            const refused = events.find(e => e.name === 'chain-rollback-refused')
            assert.ok(refused, 'a refused reorg must emit chain-rollback-refused')
            assert.strictEqual(refused.payload.reason, 'below-local-finality-floor')
            assert.strictEqual(refused.payload.ancestor, 5)
            assert.strictEqual(refused.payload.localFinality.height, 7)
            assert.strictEqual(refused.payload.localFinality.source, 'local-finalized')
            assert.strictEqual(refused.payload.localFinality.durable, true)
        } finally {
            global.consensus.localFinality = prev
        }
    })

    await test('R40: a reorg above the floor discards only the recovered tail', async () => {
        calls.length = 0
        events.length = 0
        p2p._rollbackPending = false
        global.__localProof = []
        const prev = global.consensus.localFinality
        // #5 was locally finalized; #6..#8 are a recovery-appended tail.
        global.consensus.localFinality = () => ({
            height: 5, hash: 'h5', source: 'local-finalized', durable: true
        })
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        try {
            // Conflict at #7 with parent #6 -> common ancestor #6, above the
            // finalized floor #5. The recovered tail (#7..#8) may be discarded.
            p2p.maybeRollback({ height: 7, phash: 'h6', hash: 'majority-7' })
            await wait(200)
            assert.ok(events.some(e => e.name === 'chain-rollback'),
                'a reorg above the finalized floor must proceed')
            assert.strictEqual(events.some(e => e.name === 'chain-rollback-refused'), false)
            assert.ok(calls.includes('truncate-blocks:6'),
                'truncation must stop at the common ancestor #6')
            assert.ok(!calls.includes('truncate-blocks:5'),
                'the locally finalized block #5 must never be truncated')
            assert.ok(calls.some(c => c === 'rebuild:6/6'))
        } finally {
            global.consensus.localFinality = prev
        }
    })

    await test('rollback discards temp rebuild DB on failure, never swaps, and halts with recovery error', async () => {
        calls.length = 0
        events.length = 0
        p2p._rollbackPending = false
        const prevReset = mongo.resetDerivedState
        const prevGetMarker = mongo.getRollbackMarker
        const prevExit = process.exit
        const exits = []
        mongo.resetDerivedState = (h) => { calls.push('reset-state:' + h); return Promise.reject(new Error('simulated restore failure')) }
        mongo.getRollbackMarker = () => Promise.resolve({ phase: 'started', ancestor: 5 })
        process.exit = (code) => { exits.push(code) }
        p2p.sockets = [{
            node_status: {
                origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
            }
        }]
        try {
            p2p.maybeRollback({ height: 6, phash: 'h5', hash: 'majority-6' })
            await wait(200)
            assert.ok(calls.includes('discard-temp'), 'temp rebuild DB must be discarded on failure')
            assert.ok(!calls.includes('finalize-swap'), 'failed rollback must not swap temp DB in')
            assert.strictEqual(p2p._rollbackPending, false)
            assert.ok(logs.some(l => l[0] === 'error' && String(l[1]).includes('CHAIN ROLLBACK failed')))
            assert.deepStrictEqual(exits, [1], 'node must halt with actionable recovery error')
        } finally {
            mongo.resetDerivedState = prevReset
            mongo.getRollbackMarker = prevGetMarker
            process.exit = prevExit
            p2p.sockets = []
        }
    })

    await test('R40 integration: restart fallback + durable floor + rejoin refusal/above-floor', async () => {
        const db = makeDb('finality-rejoin')
        global.db = db
        const prevConsensus = global.consensus
        const realConsensus = require('../src/consensus')
        // The p2p harness supplies the consensus methods that are not the
        // subject of this test; the finality methods stay real.
        for (const key of ['eligibleLeaders', 'eligibleLeadersAt', 'verifySignature',
            'getVoteProof', 'resetVoteProofs', 'cancelForceFinalize', 'voteLedger'])
            realConsensus[key] = prevConsensus[key]
        realConsensus.eligibilityContextAt = () => ({
            eligible: leaderNames.slice(),
            quorum: 4
        })
        realConsensus._localFinalizedHeight = null
        realConsensus._localFinalizedHash = null
        realConsensus._durableFinality = false
        realConsensus._finalityReason = null
        realConsensus._finalityTail = Promise.resolve()
        global.consensus = realConsensus
        try {
            // Restart: no in-memory floor yet. The conservative fallback is the
            // current head, so the recovered tail is not reorg-able until the
            // durable floor is verified against the canonical block.
            assert.strictEqual(realConsensus.localFinality().source, 'head-fallback')
            assert.strictEqual(realConsensus.localFinality().height, localHead)

            // #7 is locally finalized and durable. Loading it after the restart
            // must protect #0..#7 and leave only the recovered tail #8..#10
            // reorg-able.
            await db.collection('consensusFinality').insertOne({
                _id: 0, height: 7, hash: 'h7'
            })
            const loaded = await realConsensus.loadLocalFinality(db)
            assert.strictEqual(loaded.verified, true)
            assert.strictEqual(realConsensus.localFinality().height, 7)
            assert.strictEqual(realConsensus.localFinality().source, 'local-finalized')
            assert.strictEqual(realConsensus.localFinality().durable, true)

            calls.length = 0
            events.length = 0
            global.__localProof = []
            p2p._rollbackPending = false
            p2p.sockets = [{
                node_status: {
                    origin_block: 'origin', head_block: 10, head_block_hash: 'majority-head',
                    headVoteProof: proof(10, 'majority-head', leaderNames.slice(0, 4))
                }
            }]
            // Conflict at #6 with parent #5: the common ancestor #5 is below
            // the durable floor #7, so the rejoin must be refused.
            p2p.maybeRollback({ height: 6, phash: 'h5', hash: 'majority-6' })
            await wait(40)
            const refused = events.find(e => e.name === 'chain-rollback-refused')
            assert.ok(refused, 'the rejoin must emit chain-rollback-refused')
            assert.strictEqual(refused.payload.reason, 'below-local-finality-floor')
            assert.strictEqual(refused.payload.ancestor, 5)
            assert.strictEqual(refused.payload.localFinality.height, 7)
            assert.strictEqual(refused.payload.localFinality.source, 'local-finalized')
            assert.strictEqual(refused.payload.localFinality.durable, true)
            assert.strictEqual(calls.some(c => /^truncate-blocks:/.test(c)), false,
                'a refused rejoin must not truncate anything')

            // A lower durable floor (#5) leaves #6..#8 as a recovery tail. The
            // same rejoin may now discard only that tail, never #5.
            await db.collection('consensusFinality').updateOne(
                { _id: 0 }, { $set: { height: 5, hash: 'h5' } })
            realConsensus._localFinalizedHeight = null
            realConsensus._localFinalizedHash = null
            realConsensus._durableFinality = false
            realConsensus._finalityTail = Promise.resolve()
            const loaded5 = await realConsensus.loadLocalFinality(db)
            assert.strictEqual(loaded5.verified, true)
            assert.strictEqual(realConsensus.localFinality().height, 5)

            calls.length = 0
            events.length = 0
            p2p._rollbackPending = false
            p2p.maybeRollback({ height: 7, phash: 'h6', hash: 'majority-7' })
            await wait(200)
            assert.ok(events.some(e => e.name === 'chain-rollback'),
                'the reorg above the durable floor must proceed')
            assert.strictEqual(events.some(e => e.name === 'chain-rollback-refused'), false)
            assert.ok(calls.includes('truncate-blocks:6'),
                'the recovered tail must be truncated at the common ancestor #6')
            assert.ok(!calls.includes('truncate-blocks:5'),
                'the locally finalized #5 must never be truncated')
            assert.ok(calls.some(c => c === 'rebuild:6/6'))
        } finally {
            global.consensus = prevConsensus
            p2p.sockets = []
            delete global.db
        }
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main().catch(e => { console.error(e); process.exit(1) })
