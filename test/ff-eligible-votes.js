// == R29: the FF vote guard must match the quorum denominator ==
// node test/ff-eligible-votes.js
//
// `_getQuorumThreshold()` counts over `eligibleLeaders()`, but the proposal
// handler filtered votes on `activeLeaders()`. Under
// `quorumEligibility = 'lastTurn'` the two sets diverge at an epoch boundary:
// `activeLeaders()` is derived from the recent blocks, and right after the
// master leaves the rotation those are all master blocks, so it returns only the
// scheduled leader. The round then required 4 votes and discarded every vote
// that did not come from that single node:
//
//     FF drop miner3: not in actives [miner2]
//
// Chain frozen at height 60, reproduced on the 2026-12-09 local run and
// confirmed pre-existing by stashing this branch's changes.
//
// The legacy 'activeLeaders' mode must be left untouched: there the two sets are
// identical by definition.

const assert = require('assert')

const BASE_CONFIG = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    leaders: 5,
    consensusRounds: 2,
    consensusSigVersion: 2,
    blockTime: 3000,
    maxDrift: 200,
    forceFinalize: true,
    forceFinalizeFallback: false,
    quorumEligibility: 'lastTurn',
    read: () => global.config
}
global.config = Object.assign({}, BASE_CONFIG)

global.chain = {
    schedule: { shuffle: [{ name: 'miner2' }] },
    recentBlocks: [{ _id: 60, miner: 'dtube' }],
    getLatestBlock: () => ({ _id: 60, hash: 'h60' }),
    deriveBlockRank: (b) => ({ timestamp: b.timestamp, ladderPos: 0, hash: b.hash }),
    compareBlockRank: (a, b) => a.timestamp - b.timestamp
}
global.p2p = { broadcast: () => {}, broadcastNotSent: () => {} }
global.logr = { info() {}, warn() {}, error() {}, debug() {}, cons() {}, fatal() {}, econ() {} }
global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.leaderHealth = { isEligible: () => true, snapshot: () => ({}) }
global.events = { emit() {} }

process.env.NODE_OWNER = 'me'

const consensus = require('../src/consensus')

// The observed shape: one active leader, five eligible.
const ALL = ['miner1', 'miner2', 'miner3', 'miner4', 'miner5']
consensus.getActiveLeaderKey = () => 'pub'
consensus.activeLeaders = () => ['miner2']
// Keep the real implementation: one test asserts its legacy-mode delegation.
const realEligibleLeaders = consensus.eligibleLeaders.bind(consensus)
consensus.eligibleLeaders = () => ALL.slice()
const realResolveForceFinalize = consensus._resolveForceFinalize
consensus._resolveForceFinalize = () => {}

function proposal(sender, hash) {
    return {
        t: 7,
        s: { n: sender, s: 'sig-' + sender, p: 'pub' },
        d: { height: 61, hash: hash, hashes: [hash], timestamp: Date.now() }
    }
}

function localCandidate(hash) {
    return { block: { _id: 61, hash: hash, miner: 'miner2', timestamp: Date.now() } }
}

let dropped = []
global.logr.cons = (m) => { dropped.push(String(m)) }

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

function reset() {
    dropped = []
    global.config.quorumEligibility = 'lastTurn'
    consensus.ffProposals = {
        height: 61,
        proposals: { h1: localCandidate('h1') },
        respondents: {},
        respondentTs: {}
    }
    consensus.possBlocks = [localCandidate('h1')]
}

console.log('=== R29: FF vote guard vs quorum denominator ===\n')

test('lastTurn: a vote from an eligible-but-not-\'active\' leader is counted', () => {
    reset()
    consensus.handleForceFinalizeProposal(proposal('miner3', 'h1'))
    assert.strictEqual(consensus.ffProposals.respondents.miner3, 'h1',
        'miner3 is eligible at this height, so the vote must count')
    assert.ok(!dropped.some(m => m.indexOf('not in eligible') !== -1),
        'the vote must not be dropped')
})

test('lastTurn: a vote from a non-eligible sender is still rejected', () => {
    reset()
    consensus.eligibleLeaders = () => ['miner1', 'miner2']
    consensus.handleForceFinalizeProposal(proposal('stranger', 'h1'))
    assert.strictEqual(consensus.ffProposals.respondents.stranger, undefined,
        'a sender outside the eligible set must not be counted')
    consensus.eligibleLeaders = () => ALL.slice()
})

test('legacy activeLeaders mode: eligibleLeaders() delegates, so the old filter is preserved', () => {
    reset()
    global.config.quorumEligibility = 'activeLeaders'
    // Do NOT stub eligibleLeaders here: this asserts the real delegation
    // contract — under the legacy mode it must return activeLeaders() verbatim.
    const realEligible = realEligibleLeaders
    consensus.eligibleLeaders = realEligible
    consensus.activeLeaders = () => ['miner2']
    try {
        assert.deepStrictEqual(consensus.eligibleLeaders(61), ['miner2'],
            'eligibleLeaders() must fall back to activeLeaders() in legacy mode')
        consensus.handleForceFinalizeProposal(proposal('miner3', 'h1'))
        assert.strictEqual(consensus.ffProposals.respondents.miner3, undefined,
            'miner3 is not active in this mode, so the vote is still rejected')
    } finally {
        consensus.eligibleLeaders = () => ALL.slice()
    }
})

test('the quorum denominator and the vote guard agree under lastTurn', () => {
    reset()
    consensus.activeLeaders = () => ['miner2']
    // Four eligible voters, threshold computed over the same set.
    const threshold = consensus._getQuorumThreshold()
    consensus.handleForceFinalizeProposal(proposal('miner1', 'h1'))
    consensus.handleForceFinalizeProposal(proposal('miner3', 'h1'))
    consensus.handleForceFinalizeProposal(proposal('miner4', 'h1'))
    consensus.handleForceFinalizeProposal(proposal('miner5', 'h1'))
    assert.strictEqual(Object.keys(consensus.ffProposals.respondents).length, 4,
        'all four eligible votes must be accepted')
    assert.strictEqual(threshold, 4, 'the threshold is counted over the same set')
})

// The other guard that used activeLeaders() as a denominator.
//
// The possBlocks capacity check is also aligned (see the precommit site), but it
// is asserted by inspection rather than here: driving it would need the whole
// tryNextStep precommit path, and a test that cannot fail without the fix is
// worse than no test.
test('qcEligible() uses eligibleLeaders(), so the QC threshold cannot diverge', () => {
    reset()
    consensus.eligibleLeaders = () => ALL.slice()
    consensus.activeLeaders = () => ['miner2']
    const set = consensus.qcEligible(61)
    assert.deepStrictEqual(set.slice().sort(), ALL.slice().sort(),
        'the QC eligible set must be the canonical five, not the collapsed active view')
})

// R36: the FF tally must count only respondents that are in the same eligible
// set the threshold divides by. Drive the real resolver with a controlled
// threshold: three eligible votes plus an ineligible stranger would be four
// raw votes, but the filtered tally is three and must not fire.
test('R36: an ineligible respondent cannot complete the FF quorum', () => {
    const prevEligible = consensus.eligibleLeaders
    const prevThreshold = consensus._getQuorumThreshold
    const prevApply = consensus._applyForceFinalize
    const prevSockets = p2p.sockets
    let applied = 0
    try {
        consensus.eligibleLeaders = () => ALL.slice()
        consensus._getQuorumThreshold = () => 4
        consensus._applyForceFinalize = () => { applied++ }
        consensus._resolveForceFinalize = realResolveForceFinalize
        consensus.finalizing = false
        consensus.ffResolveTimeout = null
        consensus.ffProposals = {
            height: 61,
            proposals: {
                h1: localCandidate('h1'),
                h2: localCandidate('h2')
            },
            respondents: {
                miner1: 'h1', miner2: 'h1', miner3: 'h1',
                stranger: 'h1'
            },
            respondentTs: {}
        }
        p2p.sockets = []
        consensus._resolveForceFinalize(61, 0, 0)
        assert.strictEqual(applied, 0,
            'the ineligible stranger must not create an eligible quorum')
    } finally {
        clearTimeout(consensus.ffResolveTimeout)
        consensus.ffResolveTimeout = null
        consensus._resolveForceFinalize = () => {}
        consensus.eligibleLeaders = prevEligible
        consensus._getQuorumThreshold = prevThreshold
        consensus._applyForceFinalize = prevApply
        p2p.sockets = prevSockets
    }
})

test('R36: four eligible respondents do complete the FF quorum', () => {
    const prevEligible = consensus.eligibleLeaders
    const prevThreshold = consensus._getQuorumThreshold
    const prevApply = consensus._applyForceFinalize
    const prevSockets = p2p.sockets
    let applied = 0
    try {
        consensus.eligibleLeaders = () => ALL.slice()
        consensus._getQuorumThreshold = () => 4
        consensus._applyForceFinalize = () => { applied++ }
        consensus._resolveForceFinalize = realResolveForceFinalize
        consensus.finalizing = false
        consensus.ffResolveTimeout = null
        consensus.ffProposals = {
            height: 61,
            proposals: {
                h1: localCandidate('h1'),
                h2: localCandidate('h2')
            },
            respondents: {
                miner1: 'h1', miner2: 'h1', miner3: 'h1', miner4: 'h1',
                stranger: 'h1'
            },
            respondentTs: {}
        }
        p2p.sockets = []
        consensus._resolveForceFinalize(61, 0, 0)
        assert.strictEqual(applied, 1,
            'four eligible votes must satisfy the controlled quorum')
    } finally {
        clearTimeout(consensus.ffResolveTimeout)
        consensus.ffResolveTimeout = null
        consensus._resolveForceFinalize = () => {}
        consensus.eligibleLeaders = prevEligible
        consensus._getQuorumThreshold = prevThreshold
        consensus._applyForceFinalize = prevApply
        p2p.sockets = prevSockets
    }
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
