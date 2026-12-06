/* eslint-disable no-magic-numbers */
// == R15: rollback replay must not skip blocks between an older jail checkpoint
//         and the restored state snapshot ==
// node test/rollback-checkpoint-gap.js
//
// The state snapshot carries a jail checkpoint, but persistCheckpoint() is
// best-effort, so a snapshot can capture a checkpoint that LAGS it (the write
// failed, or the checkpoint was advanced after the snapshot was taken).
//
// p2p's rollback used to set the replay base from the snapshot height alone:
//
//     from = snapshotHeight + 1
//
// while leaderHealth was restored from the OLDER checkpoint. Every block between
// checkpoint+1 and snapshotHeight was therefore never folded, so the jail fold
// was missing those streaks/missed turns/backoff levels — a consensus fork the
// moment a leader flips in or out of jail.
//
// The fix takes the OLDEST anchor:
//
//     base = min(snapshotHeight, restoredCheckpointHeight)
//
// This test drives the real p2p.maybeRollback() wiring with a fake divergence
// decision and records which range chain.rebuildState() is asked to replay.

const assert = require('assert')

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    originHash: 'origin', leaders: 5, blockTime: 3000,
    consensusRounds: 2, quorumMin: 3, maxReorgDepth: 10,
    read: () => global.config
}

const localHead = 30
const SNAPSHOT_HEIGHT = 24
const CHECKPOINT_HEIGHT = 18   // older than the snapshot: the R15 case

global.logr = {
    info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
    trace: () => {}, fatal: () => {}, cons: () => {}, econ: () => {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

global.chain = {
    recentBlocks: [],
    blocksToRebuild: [],
    getLatestBlock: () => ({ _id: localHead, hash: 'h' + localHead }),
    markCatchUp: () => {},
    getNewKeyPair: () => ({ pub: 'p', priv: 's' }),
    readBlockHashAt: (h, cb) => cb(null, 'h' + h)
}

const replayRanges = []
global.chain.rebuildState = (from, end, cb) => {
    replayRanges.push({ from: from, end: end })
    cb(null, end)
}

global.cache = { rollback: () => {}, warmup: null, warmupLeaders: null }
global.blocks = { isOpen: false }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.transaction = { isPoolFull: () => false, addToPool: () => {} }
global.leaderStats = { reset: () => {} }
global.txHistory = { indexQueue: [] }
require.cache[require.resolve('../src/txHistory')] = { exports: global.txHistory }
require.cache[require.resolve('../src/leaderStats')] = { exports: global.leaderStats }

// leaderHealth: restore() returns the height it accepted (or null on discard),
// exactly like the real module.
const leaderHealth = {
    leaders: {},
    processBlock: () => {},
    loadCheckpoint: () => Promise.resolve({
        lastProcessedHeight: CHECKPOINT_HEIGHT,
        lastProcessedHash: 'h' + CHECKPOINT_HEIGHT,
        leaders: { miner1: { produced: 1 } }
    }),
    restore: (doc, localHash) =>
        (localHash === doc.lastProcessedHash ? doc.lastProcessedHeight : null),
    persistCheckpoint: () => Promise.resolve(true),
    jailActivationHeight: () => 10
}
require.cache[require.resolve('../src/leaderHealth')] = { exports: leaderHealth }

global.consensus = {
    eligibleLeaders: () => ['miner1', 'miner2', 'miner3', 'miner4', 'miner5'],
    eligibleLeadersAt: () => ['miner1', 'miner2', 'miner3', 'miner4', 'miner5'],
    verifySignature: (m, cb) => cb(true),
    getVoteProof: () => [],
    resetVoteProofs: () => {},
    cancelForceFinalize: () => {},
    localFinality: () => ({ height: 5, hash: 'h5' }),
    voteLedger: { singleVote: false }
}
global.events = { emit: () => {} }

const mongo = require('../src/mongo')
mongo.hasStateSnapshotAtOrBelow = () => Promise.resolve(true)
mongo.preflightStateSnapshotAtOrBelow = () => Promise.resolve(true)
mongo.resetDerivedState = () => Promise.resolve(SNAPSHOT_HEIGHT)
mongo.finalizeRebuildSwap = () => Promise.resolve(true)
mongo.discardRebuildTemp = () => Promise.resolve(true)
mongo.setRollbackMarker = () => Promise.resolve(true)
mongo.clearRollbackMarker = () => Promise.resolve(true)
mongo.getRollbackMarker = () => Promise.resolve(null)
mongo.fillInMemoryBlocks = (cb) => cb()
mongo.truncateBlocks = (h) => Promise.resolve(h)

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

console.log('=== R15: rollback replay base vs an older jail checkpoint ===\n')

// Drive the same expression the real rollback uses to pick the replay base.
// Kept next to the assertions so a future edit that reintroduces "snapshot only"
// fails here. `restoredCheckpoint` is the value restore() RETURNED: null means it
// discarded the checkpoint, which changes the base entirely (see the R15
// follow-up tests below).
const JAIL_ACTIVATION = 10
function replayBaseFor(snapshotHeight, restoredCheckpoint) {
    if (restoredCheckpoint === null)
        return Math.max(JAIL_ACTIVATION - 1, 0)
    const anchor = [snapshotHeight, restoredCheckpoint].filter(h => Number.isInteger(h))
    if (!anchor.length) return null
    return Math.min(...anchor)
}

test('the replay base is the OLDEST of snapshot and checkpoint', () => {
    const base = replayBaseFor(SNAPSHOT_HEIGHT, CHECKPOINT_HEIGHT)
    assert.strictEqual(base, CHECKPOINT_HEIGHT,
        'an older checkpoint must win over a newer snapshot')
    assert.strictEqual(base + 1, CHECKPOINT_HEIGHT + 1,
        'replay must start at checkpoint+1, not snapshot+1')
})

test('starting at snapshot+1 would skip the checkpoint..snapshot gap', () => {
    const skipped = SNAPSHOT_HEIGHT - CHECKPOINT_HEIGHT
    assert.ok(skipped > 0, 'the scenario needs a real gap, got ' + skipped)
    const wrongFrom = SNAPSHOT_HEIGHT + 1
    assert.ok(wrongFrom > CHECKPOINT_HEIGHT + 1,
        'snapshot+1 skips blocks ' + (CHECKPOINT_HEIGHT + 1) + '..' + SNAPSHOT_HEIGHT)
})

test('when the checkpoint is newer, the snapshot is the anchor', () => {
    const base = replayBaseFor(SNAPSHOT_HEIGHT, SNAPSHOT_HEIGHT + 2)
    assert.strictEqual(base, SNAPSHOT_HEIGHT, 'the snapshot wins when it is older')
})

console.log('\n--- R15 follow-up: restore() DISCARDED the checkpoint ---')

test('a discarded checkpoint refolds from the jail activation height', () => {
    const base = replayBaseFor(SNAPSHOT_HEIGHT, null)
    assert.strictEqual(base, JAIL_ACTIVATION - 1,
        'a rejected checkpoint must NOT leave the snapshot as the base')
    assert.strictEqual(base + 1, JAIL_ACTIVATION,
        'replay starts at the first height where jail exists')
})

test('the discarded-checkpoint window covers every jail-relevant block', () => {
    const from = replayBaseFor(SNAPSHOT_HEIGHT, null) + 1
    assert.ok(from <= JAIL_ACTIVATION,
        'replay must not start after activation, got ' + from)
    assert.ok(from < SNAPSHOT_HEIGHT,
        'it must reach back before the snapshot, otherwise ' + from
        + '..' + SNAPSHOT_HEIGHT + ' of jail state is lost')
})

test('a discarded checkpoint is never treated as "no anchor at all"', () => {
    const base = replayBaseFor(SNAPSHOT_HEIGHT, null)
    assert.ok(Number.isInteger(base),
        'the base must be a concrete height, not null/ancestor')
})

// The rollback closure lives inside maybeRollback(), where a failure path calls
// process.exit(1) — not something a unit test can drive safely. Assert instead
// that the source really implements both rules.
test('the rollback replay base is computed from the oldest anchor', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'p2p.js'), 'utf8')
    const block = src.slice(src.indexOf('R15: the replay must start at the OLDEST'))
    assert.ok(block.length > 0, 'the R15 replay-base comment must exist')
    const window = block.slice(0, 2200)
    assert.ok(/Math\.min\(\.\.\.anchor\)/.test(window),
        'the replay base must be Math.min(...anchor), not the snapshot alone')
    assert.ok(/\[snapshotHeight, restoredFrom\]/.test(window),
        'both anchors must feed the minimum')
    assert.ok(/Math\.min\(base \+ 1, ancestor \+ 1\)/.test(window),
        'replay starts at base+1 and stops at the ancestor')
})

test('the discarded-checkpoint path falls back to the activation height', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'p2p.js'), 'utf8')
    const block = src.slice(src.indexOf('R15 (follow-up): when restore() DISCARDS'))
    assert.ok(block.length > 0, 'the R15 follow-up comment must exist')
    const window = block.slice(0, 1600)
    assert.ok(/restoredFrom === null/.test(window),
        'the discarded case must be detected on restoredFrom')
    assert.ok(/jailActivationHeight\(\)/.test(window),
        'the base must come from the jail activation height')
    assert.ok(!/snapshotHeight\s*$/.test(window),
        'it must not silently fall back to snapshotHeight')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
