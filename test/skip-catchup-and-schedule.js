/* eslint-disable no-magic-numbers */
// == R35: skip attestation during replay, and schedule consistency across restarts ==
// node test/skip-catchup-and-schedule.js
//
// Two defects:
//  1. Skip attestations were skipped for EVERY replayed block (R31's blanket
//     `{ replay: true }` bypass), even when the local ladder provably matched the
//     producer's. Verification is restored whenever the ladder is trustworthy:
//     epoch schedule anchored at this height's epoch start AND the in-memory tip
//     is exactly this block's parent (same height and hash).
//  2. The persisted schedule was keyed on `getLatestBlock()`, which is written
//     BEFORE the head advances, so it always named the previous block while
//     describing the next rotation. A loader matching on it never accepted the
//     file and every restart recomputed the schedule instead of restoring it.

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r35-'))
const schedulePath = path.join(tmpDir, 'schedule.json')

const baseConfig = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5,
    leaderStandbys: 0,
    leaderShufflePrecision: 6,
    masterName: 'dtube',
    canonicalLeaderOrder: false,
    accountMinLength: 1,
    accountMaxLength: 50,
    skipStrict: true,
    skipRecording: true,
    jailEnabled: false,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => baseConfig
    // No `activationHeight` override on purpose: it returns Infinity, and JSON
    // serialises Infinity as null, so the persisted schedule fingerprint would
    // never compare equal on load. The default (0) keeps it finite.
}
global.config = baseConfig

const logs = []
global.logr = {
    info() {}, debug() {}, trace() {}, fatal() {}, econ() {},
    warn: (m) => logs.push(['warn', String(m)]),
    error: (m) => logs.push(['error', String(m)]),
    cons: (m) => logs.push(['cons', String(m)])
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

function stub(rel, exports) { require.cache[require.resolve(rel)] = { exports } }
stub('../src/config.js', { read: () => baseConfig })
stub('../src/blocks', { isOpen: false, read: () => null })
stub('../src/dao', { nextBlock(){}, resetID(){} })
stub('../src/daoMaster', { nextBlock(){}, resetID(){} })
stub('../src/transaction.js', { removeFromPool(){}, eventConfirmation: { emit(){} }, isValid: (t, ts, cb) => cb(true) })
stub('../src/notifications.js', { processBlock(){} })
stub('../src/txHistory', { processBlock(){} })
stub('../src/stateSnapshot', { collections: [] })

global.eco = { cleanHistory(){}, appendHistory(){}, nextBlock(){} }
global.leaderStats = { processBlock(){} }
global.p2p = { recovering: true, broadcastBlock(){} }
global.consensus = { observer: false }
global.cache = { writeToDisk(r, cb){ cb(null) }, clear(){}, rollback(){}, accounts: {}, leaders: {}, contents: {}, copy: {} }
global.db = { collection: () => ({ findOne(){}, find(){ return { toArray(cb){ cb(null, []) } } } }) }

process.env.SCHEDULE_PERSIST_PATH = schedulePath
const chain = require('../src/chain')

const LEADERS = ['miner1', 'miner2', 'miner3', 'miner4', 'miner5']
for (const n of LEADERS) {
    global.cache.accounts[n] = { name: n, pub: 'p-' + n, pub_leader: 'pl-' + n, balance: 1, approves: [], node_appr: 100 }
    global.cache.leaders[n] = 1
}

const HEAD = 61 // epoch start is 60 (5 leaders)
// Real block hashes are 64-char hex; minerSchedule() parses the last
// leaderShufflePrecision characters as hex, so a short label would yield NaN and
// produce an undefined rotation.
const hashOf = (h) => require('crypto').createHash('sha256').update('block-' + h).digest('hex')
const blockAt = (h) => ({ _id: h, hash: hashOf(h), miner: 'miner1', phash: hashOf(h - 1) })
// chain.activeLeaderSet() reads the head, so it must exist before any schedule
// computation in this harness.
chain.getLatestBlock = () => blockAt(HEAD)

// An in-memory chain tip that is exactly the parent of the next block.
function seedTrustworthyLadder(nextHeight) {
    chain.recentBlocks = []
    for (let h = nextHeight - 5; h <= nextHeight - 1; h++) chain.recentBlocks.push(blockAt(h))
    const anchor = nextHeight - (nextHeight % baseConfig.leaders)
    chain.schedule = chain.minerSchedule(blockAt(anchor))
    return anchor
}

console.log('=== R35: skip attestation during replay + schedule restart ===\n')

console.log('--- ladder trustworthiness (what re-enables skip verification) ---')

test('a sequential replay has a trustworthy ladder', () => {
    seedTrustworthyLadder(61)
    assert.strictEqual(chain.ladderTrustworthyFor(blockAt(61)), true)
})

test('a tip with the wrong hash makes the ladder untrustworthy', () => {
    seedTrustworthyLadder(61)
    chain.recentBlocks[chain.recentBlocks.length - 1].hash = 'something-else'
    assert.strictEqual(chain.ladderTrustworthyFor(blockAt(61)), false)
})

test('a tip at the wrong height makes the ladder untrustworthy', () => {
    seedTrustworthyLadder(61)
    chain.recentBlocks.pop()
    assert.strictEqual(chain.ladderTrustworthyFor(blockAt(61)), false)
})

test('a schedule anchored off the epoch start makes the ladder untrustworthy', () => {
    seedTrustworthyLadder(61)
    chain.schedule = chain.minerSchedule(blockAt(59)) // wrong anchor
    assert.strictEqual(chain.ladderTrustworthyFor(blockAt(61)), false)
})

test('no schedule at all makes the ladder untrustworthy', () => {
    seedTrustworthyLadder(61)
    chain.schedule = {}
    assert.strictEqual(chain.ladderTrustworthyFor(blockAt(61)), false)
})

console.log('\n--- persisted schedule: the anchor is what makes it reusable ---')

test('saveSchedule records the anchor block of the rotation', () => {
    const anchor = seedTrustworthyLadder(61)
    chain.getLatestBlock = () => blockAt(HEAD)
    chain.saveSchedule()
    const raw = JSON.parse(fs.readFileSync(schedulePath, 'utf8'))
    assert.strictEqual(raw.anchor, anchor, 'the file must name the epoch-start block')
    assert.strictEqual(raw.height, HEAD, 'the head is still recorded for reference')
})

test('a saved schedule matches its own epoch start', () => {
    seedTrustworthyLadder(61)
    chain.getLatestBlock = () => blockAt(HEAD)
    chain.saveSchedule()
    const restored = chain.loadSchedule()
    assert.strictEqual(chain.persistedScheduleMatches(HEAD, restored), true)
    // And at every later height of the same epoch.
    assert.strictEqual(chain.persistedScheduleMatches(64, restored), true)
})

test('a schedule from a previous epoch does not match', () => {
    seedTrustworthyLadder(61)
    chain.getLatestBlock = () => blockAt(HEAD)
    chain.saveSchedule()
    const restored = chain.loadSchedule()
    assert.strictEqual(chain.persistedScheduleMatches(66, restored), false,
        'a new epoch needs a new rotation')
})

test('a legacy file (height only, no anchor) matches only at the same head', () => {
    const legacy = { height: HEAD, schedule: { block: blockAt(60), shuffle: [] } }
    assert.strictEqual(chain.persistedScheduleMatches(HEAD, legacy), true)
    assert.strictEqual(chain.persistedScheduleMatches(HEAD + 1, legacy), false)
})

test('the pre-R35 comparison would have rejected every running-node file', () => {
    // saveSchedule() runs before the head advances, so it used to record HEAD-1
    // for a schedule anchored at HEAD. Show the old rule failing and the new one
    // accepting the same file.
    const written = { anchor: 60, height: 60, schedule: { block: blockAt(60), shuffle: [] } }
    assert.strictEqual(written.height === HEAD, false, 'the old rule never matched')
    assert.strictEqual(chain.persistedScheduleMatches(HEAD, written), true,
        'the anchor rule accepts it')
})

console.log('\n--- the rotation itself is deterministic for the same anchor ---')

test('minerSchedule depends only on the anchor hash and the active set', () => {
    const anchor = blockAt(60)
    const a = chain.minerSchedule(anchor).shuffle.map(l => l.name)
    const b = chain.minerSchedule(anchor).shuffle.map(l => l.name)
    assert.deepStrictEqual(a, b, 'two calls must agree')
    assert.deepStrictEqual(a.slice().sort(), LEADERS.slice().sort(),
        'every active leader appears exactly once')
})

test('a restarted node that restores the file gets the identical rotation', () => {
    seedTrustworthyLadder(61)
    const live = chain.minerSchedule(blockAt(60)).shuffle.map(l => l.name)
    chain.getLatestBlock = () => blockAt(HEAD)
    chain.saveSchedule()
    // Simulate a restart: drop the in-memory schedule and restore from disk.
    chain.schedule = {}
    const restored = chain.loadSchedule()
    assert.ok(chain.persistedScheduleMatches(HEAD, restored))
    chain.schedule = restored.schedule
    assert.deepStrictEqual(chain.schedule.shuffle.map(l => l.name), live,
        'the restored rotation must equal the one the process had before the restart')
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch (e) { /* temp dir */ }
process.exit(failed === 0 ? 0 : 1)
