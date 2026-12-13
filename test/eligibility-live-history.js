/* eslint-disable no-magic-numbers */
// == R41: live quorum and rollback proof verification must agree ==
// node test/eligibility-live-history.js
//
// The live path (R38) filters the epoch leader set by last-turn eligibility and
// tops it back up to `quorumMin` from the non-jailed remainder. The historical
// resolver used by rollback proof verification filtered the same base WITHOUT
// the top-up, so a certificate accepted by live consensus could be rejected by
// fork choice (and a node could fail to recognise its own head proof).
//
// Both paths now share consensusQuorum.resolveEligible() and
// consensus.baseLeaderSetAt(), and the historical resolver returns null when
// the schedule/leader-health/config context for the proof height cannot be
// reconstructed, so fork choice fails closed instead of using a different
// denominator.

const assert = require('assert')

const BASE_CONFIG = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5,
    consensusRounds: 2,
    consensusSigVersion: 2,
    blockTime: 3000,
    maxDrift: 200,
    forceFinalize: false,
    forceFinalizeFallback: false,
    quorumEligibility: 'lastTurn',
    quorumMin: 3,
    read: () => global.config
}
global.config = Object.assign({}, BASE_CONFIG)
global.chain = {
    schedule: { shuffle: [] },
    recentBlocks: [],
    getLatestBlock: () => ({ _id: 64, hash: 'h64' }),
    activeLeaderSet: () => [],
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}
global.p2p = { broadcast: () => {}, broadcastNotSent: () => {} }
global.logr = { info() {}, warn() {}, error() {}, debug() {}, cons() {}, fatal() {}, econ() {} }
global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.events = { emit() {} }
process.env.NODE_OWNER = 'me'

const health = { eligible: new Set(), jailed: new Set() }
const leaderHealth = require('../src/leaderHealth')
leaderHealth.isEligible = (name) => health.eligible.has(name)
leaderHealth.isJailed = (name) => health.jailed.has(name)
leaderHealth.snapshot = () => ({})

const consensus = require('../src/consensus')
const consensusQuorum = require('../src/consensusQuorum')
const divergence = require('../src/divergence')
const voteProof = require('../src/voteProof')

consensus.activeLeaders = () => []

const ALL = ['m1', 'm2', 'm3', 'm4', 'm5']
let baseCalls = []

function setContext(opts) {
    health.eligible = new Set(opts.eligible || [])
    health.jailed = new Set(opts.jailed || [])
    const base = opts.base === undefined ? ALL : opts.base
    baseCalls = []
    global.chain.activeLeaderSet = (h) => {
        baseCalls.push(h)
        return base
    }
}

const verify = (msg, cb) => cb(String(msg.s.s).startsWith('sig:' + msg.s.n))

function proofFor(height, hash, names) {
    return {
        height, hash,
        votes: names.map(n => ({
            t: 6,
            d: { r: 1, h: height, b: { hash } },
            s: { n, s: 'sig:' + n, v: 2 }
        }))
    }
}

// Compare the live and historical resolvers for the same height and context.
function compare(h, label) {
    const live = consensus.eligibleLeaders(h).slice()
    const ctx = consensus.eligibilityContextAt(h, global.config)
    assert.ok(ctx, label + ': the historical context must be reconstructable')
    assert.deepStrictEqual(live, ctx.eligible,
        label + ': live and historical eligible sets must match')
    const liveQuorum = consensusQuorum.blockQuorum(live.length, global.config.quorumMin)
    assert.strictEqual(ctx.quorum, liveQuorum,
        label + ': live and historical quorums must match')
    return { live, ctx, liveQuorum }
}

// The same certificate must produce the same verdict under both contexts.
function verifyBoth(proof, live, liveQuorum, ctx, label) {
    const a = voteProof.verifyProof(proof, {
        verifySignature: verify, eligible: live, quorum: liveQuorum
    })
    const b = voteProof.verifyProof(proof, {
        verifySignature: verify, eligible: ctx.eligible, quorum: ctx.quorum
    })
    assert.strictEqual(a.valid, b.valid, label + ': certificate validity must match')
    assert.strictEqual(a.count, b.count, label + ': signer count must match')
    assert.deepStrictEqual(a.signers, b.signers, label + ': signer sets must match')
    return a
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

console.log('=== R41: live vs historical eligibility ===\n')

console.log('--- matching contexts ---')

test('top-up below quorumMin is applied identically on both paths', () => {
    // m2/m3 are absent (not jailed), m5 is jailed.
    setContext({ eligible: ['m1', 'm4'], jailed: ['m5'] })
    const { live, ctx, liveQuorum } = compare(65, 'top-up')
    assert.deepStrictEqual(live, ['m1', 'm2', 'm4'],
        'the non-jailed remainder must top the set up to quorumMin')
    assert.strictEqual(liveQuorum, 3)

    const cert = verifyBoth(proofFor(65, 'h65', live), live, liveQuorum, ctx, 'top-up')
    assert.strictEqual(cert.valid, true, 'a certificate over the topped-up set must verify on both paths')
})

test('mixed, duplicated and unsorted base is canonicalized identically', () => {
    setContext({
        base: ['m3', 'm1', { name: 'm2' }, 'm1', 'm5', 'm4', 'm2'],
        eligible: ['m1', 'm2', 'm3', 'm4', 'm5']
    })
    const { live, ctx } = compare(66, 'mixed')
    assert.deepStrictEqual(live, ALL)
    assert.deepStrictEqual(ctx.eligible, ALL)
})

test('a jailed leader is never used for the top-up', () => {
    setContext({ eligible: ['m1'], jailed: ['m2', 'm3'] })
    const { live, ctx } = compare(67, 'jailed')
    assert.deepStrictEqual(live, ['m1', 'm4', 'm5'],
        'only the non-jailed remainder may be used')
    assert.deepStrictEqual(ctx.eligible, live)
})

test('zero eligible falls back to the base set on both paths', () => {
    setContext({ eligible: [], jailed: [] })
    const { live, ctx, liveQuorum } = compare(68, 'zero')
    assert.deepStrictEqual(live, ALL, 'the live zero-eligible fallback must be preserved')
    assert.strictEqual(liveQuorum, 4)

    const cert = verifyBoth(proofFor(68, 'h68', ALL.slice(0, 4)), live, liveQuorum, ctx, 'zero')
    assert.strictEqual(cert.valid, true)
})

test('the historical resolver uses the config in force at the proof height', () => {
    const realRead = global.config.read
    try {
        // lastTurn becomes the rule at the mainnet H_S height.
        global.config.read = (h) => Object.assign({}, global.config, {
            quorumEligibility: h >= 13325000 ? 'lastTurn' : 'activeLeaders'
        })
        setContext({ eligible: ALL, jailed: [] })
        consensus.activeLeaders = () => ['m2', 'm1']
        // Before the flag day the legacy active view is canonicalized.
        const before = consensus.eligibilityContextAt(13324999)
        assert.ok(before)
        assert.deepStrictEqual(before.eligible, ['m1', 'm2'])
        // At/after it, the last-turn epoch set is used.
        const after = consensus.eligibilityContextAt(13325000)
        assert.ok(after)
        assert.deepStrictEqual(after.eligible, ALL)
    } finally {
        global.config.read = realRead
        consensus.activeLeaders = () => []
    }
})

test('an epoch boundary is resolved at the proof height on both paths', () => {
    // leaders=5: 64 is the last height of one epoch, 65 the first of the next.
    setContext({ eligible: ['m1', 'm2', 'm3'], jailed: [] })
    const { live, ctx } = compare(65, 'boundary')
    assert.deepStrictEqual(live, ['m1', 'm2', 'm3'])
    assert.deepStrictEqual(ctx.eligible, live)
    assert.ok(baseCalls.length >= 2 && baseCalls.every(h => h === 65),
        'both resolvers must evaluate the epoch set at the proof height, got ' + JSON.stringify(baseCalls))
})

console.log('\n--- missing context ---')

test('an unreconstructable epoch set yields an explicit null context', () => {
    setContext({ eligible: ['m1', 'm2', 'm3'], base: [] })
    assert.strictEqual(consensus.eligibilityContextAt(65, global.config), null,
        'the historical resolver must report the missing schedule context')
    assert.strictEqual(consensus.eligibleLeadersAt(65, global.config), null)
})

test('fork choice refuses when the local proof context is missing', () => {
    const d = divergence.evaluate({
        verifySignature: verify,
        eligibleAt: () => null,
        quorumAt: () => 3,
        local: { height: 64, hash: 'h64', proof: [] },
        peers: [{ height: 65, hash: 'h65', proof: proofFor(65, 'h65', ['m1', 'm2', 'm3']).votes }]
    })
    assert.strictEqual(d, null, 'a missing local context must refuse the rollback')
})

test('a peer proof with a missing context is not evidence', () => {
    // The local context is valid; the peer height has no reconstructable context.
    const localEligible = ['m1', 'm2', 'm3', 'm4', 'm5']
    const d = divergence.evaluate({
        verifySignature: verify,
        eligibleAt: (h) => h === 64 ? localEligible : null,
        quorumAt: () => 4,
        local: { height: 64, hash: 'h64', proof: [] },
        peers: [{ height: 65, hash: 'h65', proof: proofFor(65, 'h65', localEligible.slice(0, 4)).votes }]
    })
    assert.strictEqual(d, null, 'an unverifiable peer proof must not trigger a rollback')
})

console.log('\n--- partition / rejoin across an epoch boundary ---')

test('both sides of a rejoin accept the same certificate at the boundary', () => {
    // Same build and same chain-derived context on both sides: the live set
    // before the partition and the historical resolver after the rejoin must
    // derive the same signers and quorum.
    setContext({ eligible: ['m1', 'm2', 'm4'], jailed: ['m5'] })
    const { live, ctx, liveQuorum } = compare(65, 'rejoin')
    const cert = verifyBoth(proofFor(65, 'h65', live), live, liveQuorum, ctx, 'rejoin')
    assert.strictEqual(cert.valid, true)
    assert.deepStrictEqual(cert.signers, live.slice().sort())
})

test('a rejoining node that lost the epoch schedule refuses the rollback', () => {
    // The peer proof is valid under the shared context; a node that cannot
    // reconstruct that height's schedule/leader-health must NOT evaluate it
    // against a different denominator — it must refuse.
    setContext({ eligible: ['m1', 'm2', 'm3', 'm4'], jailed: [] })
    const { live } = compare(65, 'rejoin-valid')
    const d = divergence.evaluate({
        verifySignature: verify,
        eligibleAt: (h) => h === 64 ? ALL : null,
        quorumAt: () => 4,
        local: { height: 64, hash: 'h64', proof: [] },
        peers: [{ height: 65, hash: 'h65', proof: proofFor(65, 'h65', live).votes }]
    })
    assert.strictEqual(d, null)
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
