// == Halt breaker recovery (Layer S/H) ==
// node test/halt-breaker.js

const assert = require('assert')

// Stub globals used by consensus.js
if (typeof global.config === 'undefined')
    global.config = {
        b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
        haltBreaker: true,
        haltBreakerMs: 21000,
        blockTime: 3000
    }
if (typeof global.chain === 'undefined')
    global.chain = {
        getLatestBlock: () => ({ _id: 0, hash: 'genesis' }),
        schedule: { shuffle: [] },
        recentBlocks: [],
        leaderLadder: () => ['alice', 'bob', 'carol'],
        deriveBlockRank: (b) => ({ timestamp: b.timestamp, ladderPos: 0, hash: b.hash }),
        compareBlockRank: (a, b) => {
            if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp
            if (a.ladderPos !== b.ladderPos) return a.ladderPos - b.ladderPos
            return String(a.hash).localeCompare(String(b.hash))
        }
    }
if (typeof global.logr === 'undefined')
    global.logr = { debug: () => {}, cons: () => {}, warn: () => {}, error: () => {}, info: () => {}, fatal: () => {} }
if (typeof global.p2p === 'undefined')
    global.p2p = { broadcast: () => {}, broadcastNotSent: () => {} }
if (typeof global.leaderHealth === 'undefined')
    global.leaderHealth = { snapshot: () => ({}) }

const consensus = require('../src/consensus')
const consensusQuorum = require('../src/consensusQuorum')
const events = require('../src/events')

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
    consensus.possBlocks = []
    consensus.ffProposals = null
    consensus.finalizing = false
    consensus.resetVoteProofs()
    consensus._localFinalizedHeight = null
    consensus._localFinalizedHash = null
    if (consensus.haltBreakerTimeout) {
        clearTimeout(consensus.haltBreakerTimeout)
        consensus.haltBreakerTimeout = null
    }
    if (consensus.haltBreakerRetry) {
        clearTimeout(consensus.haltBreakerRetry)
        consensus.haltBreakerRetry = null
        consensus.haltBreakerRetryHeight = null
    }
    if (consensus.forceFinalizeTimeout) {
        clearTimeout(consensus.forceFinalizeTimeout)
        consensus.forceFinalizeTimeout = null
    }
}

// Override eligibleLeaders and activeLeaders for deterministic tests
let testEligible = []
consensus.activeLeaders = () => testEligible
consensus.eligibleLeaders = () => testEligible

let applied = null
// Keep the real implementation: one regression test below needs to verify
// that applying a winner re-arms the backstop for already-queued candidates.
const realApplyForceFinalize = consensus._applyForceFinalize
consensus._applyForceFinalize = (height, winner) => {
    applied = { height, winner }
}

console.log('=== Halt breaker ===\n')

test('scheduleHaltBreaker arms when a candidate exists', () => {
    reset()
    consensus.possBlocks = [{ block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }]
    consensus.scheduleHaltBreaker()
    assert.ok(consensus.haltBreakerTimeout)
    clearTimeout(consensus.haltBreakerTimeout)
    consensus.haltBreakerTimeout = null
})

test('scheduleHaltBreaker does nothing when disabled', () => {
    reset()
    const saved = config.haltBreaker
    config.haltBreaker = false
    consensus.possBlocks = [{ block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }]
    consensus.scheduleHaltBreaker()
    assert.strictEqual(consensus.haltBreakerTimeout, null)
    config.haltBreaker = saved
})

test('runHaltBreaker finalizes when all eligible leaders agree unanimously', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 },
            [consensusQuorum.COMMIT]: ['alice', 'bob', 'carol'] },
        { block: { _id: 1, hash: 'b', miner: 'bob', timestamp: 2000 } }
    ]
    consensus.ffProposals = {
        height: 1,
        proposals: {},
        respondents: { alice: 'a', bob: 'a', carol: 'a' }
    }
    applied = null
    consensus.runHaltBreaker(1)
    assert.ok(applied)
    assert.strictEqual(applied.height, 1)
    assert.strictEqual(applied.winner.block.hash, 'a')
})

test('runHaltBreaker does nothing when votes are split', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } },
        { block: { _id: 1, hash: 'b', miner: 'bob', timestamp: 2000 } }
    ]
    consensus.ffProposals = {
        height: 1,
        proposals: {},
        respondents: { alice: 'a', bob: 'b', carol: 'a' }
    }
    applied = null
    consensus.runHaltBreaker(1)
    assert.strictEqual(applied, null)
})

test('runHaltBreaker does nothing when some eligible leaders are missing', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }
    ]
    consensus.ffProposals = {
        height: 1,
        proposals: {},
        respondents: { alice: 'a', bob: 'a' }
    }
    applied = null
    consensus.runHaltBreaker(1)
    assert.strictEqual(applied, null)
})

test('runHaltBreaker ignores stale votes from nodes that went down', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }
    ]
    // alice votes, then goes down; bob and carol are alive and agree
    const stale = Date.now() - 300000
    consensus.ffProposals = {
        height: 1,
        proposals: {},
        respondents: { alice: 'a', bob: 'a', carol: 'a' },
        respondentTs: { alice: stale, bob: Date.now(), carol: Date.now() }
    }
    applied = null
    consensus.runHaltBreaker(1)
    assert.strictEqual(applied, null, 'a stale (dead-node) vote must not block unanimity')

    // once alice's stale vote ages out, the two live nodes are still < floor(3):
    // nothing fires — the floor requires the whole remaining set
    assert.strictEqual(consensus.ffMonotoneRejects, 0)
})

test('runHaltBreaker fires on the fresh unanimous set after the dead age out', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }
    ]
    const stale = Date.now() - 300000
    const now = Date.now()
    // dead node stale; three live nodes non-movably COMMIT the same block
    consensus.possBlocks[0][consensusQuorum.COMMIT] = ['bob', 'carol', 'dave']
    consensus.ffProposals = {
        height: 1,
        proposals: {},
        respondents: { dead: 'a', bob: 'a', carol: 'a', dave: 'a' },
        respondentTs: { dead: stale, bob: now, carol: now, dave: now }
    }
    testEligible = ['dead', 'bob', 'carol', 'dave']
    applied = null
    consensus.runHaltBreaker(1)
    assert.ok(applied, 'fresh quorum of non-movable COMMIT votes should fire')
    assert.strictEqual(applied.winner.block.hash, 'a')
})

console.log('\n--- R45: halt breaker quorum safety ---')

test('runHaltBreaker refuses 3/5 force-finalize respondents without COMMIT quorum', () => {
    reset()
    testEligible = ['l1', 'l2', 'l3', 'l4', 'l5']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'x', miner: 'l2', timestamp: 1000 } }
    ]
    consensus.ffProposals = {
        height: 1,
        proposals: {},
        respondents: { l1: 'x', l2: 'x', l3: 'x' },
        respondentTs: { l1: Date.now(), l2: Date.now(), l3: Date.now() }
    }
    applied = null
    consensus.runHaltBreaker(1)
    assert.strictEqual(applied, null,
        'movable t:7 respondents at 3/5 must not finalize without non-movable COMMIT support')
})

test('4 COMMIT votes on Y + partition + 3 respondents on X cannot finalize X', () => {
    reset()
    events._reset()
    testEligible = ['l1', 'l2', 'l3', 'l4', 'l5']
    const blockX = { _id: 1, hash: 'x', miner: 'l2', timestamp: 1000 }
    const blockY = { _id: 1, hash: 'y', miner: 'l3', timestamp: 2000 }
    consensus.possBlocks = [
        { block: blockX },
        { block: blockY, [consensusQuorum.COMMIT]: ['l1', 'l2', 'l3', 'l4'] }
    ]
    consensus.ffProposals = {
        height: 1,
        proposals: { x: { block: blockX }, y: { block: blockY } },
        respondents: { l1: 'x', l2: 'x', l3: 'x' },
        respondentTs: { l1: Date.now(), l2: Date.now(), l3: Date.now() }
    }
    applied = null
    consensus.runHaltBreaker(1)
    assert.strictEqual(applied, null,
        'X must not be finalized against a 4/5 COMMIT quorum on Y')
    assert.deepStrictEqual(events.list({ type: 'halt-breaker-fired' }), [],
        'no halt-breaker-fired event may be emitted for a conflicting block')
})

test('a 4/5 non-movable COMMIT quorum still fires the breaker', () => {
    reset()
    testEligible = ['l1', 'l2', 'l3', 'l4', 'l5']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'x', miner: 'l2', timestamp: 1000 },
            [consensusQuorum.COMMIT]: ['l1', 'l2', 'l3', 'l5'] }
    ]
    applied = null
    consensus.runHaltBreaker(1)
    assert.ok(applied)
    assert.strictEqual(applied.height, 1)
    assert.strictEqual(applied.winner.block.hash, 'x')
})

test('HALT_BREAKER=0 disables the breaker even when chain config enables it', () => {
    reset()
    const savedEnv = process.env.HALT_BREAKER
    try {
        process.env.HALT_BREAKER = '0'
        config.haltBreaker = true
        consensus.possBlocks = [{ block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }]
        applied = null
        consensus.scheduleHaltBreaker()
        assert.strictEqual(consensus.haltBreakerTimeout, null, 'the off-switch must not arm the breaker')
        consensus.runHaltBreaker(1)
        assert.strictEqual(applied, null, 'the off-switch must not finalize via the breaker')
    } finally {
        if (savedEnv === undefined) delete process.env.HALT_BREAKER
        else process.env.HALT_BREAKER = savedEnv
        config.haltBreaker = true
    }
})

test('mainnet resume config disables the halt breaker at H_S', () => {
    const mainnetConfig = require('../src/config.js')
    assert.strictEqual(mainnetConfig.read(13325000).haltBreaker, false,
        'H_S must ship haltBreaker disabled for the mainnet resume policy')
    assert.strictEqual(mainnetConfig.read(13400000).haltBreaker, false,
        'the Layer H height must not re-enable it implicitly')
})

test('partition + honest monotone re-vote cannot finalize two blocks with HALT_BREAKER=0', () => {
    reset()
    const savedEnv = process.env.HALT_BREAKER
    const savedQuorumMin = config.quorumMin
    const savedFallback = config.forceFinalizeFallback
    const savedThreshold = consensus._getQuorumThreshold
    const savedRun = consensus.runHaltBreaker
    const savedLeaderKey = consensus.getActiveLeaderKey
    const savedActive = consensus.activeLeaders
    const savedEligible = consensus.eligibleLeaders
    try {
        process.env.HALT_BREAKER = '0'
        config.haltBreaker = true
        config.quorumMin = 3
        config.forceFinalizeFallback = false
        consensus._getQuorumThreshold = () => 4
        consensus.runHaltBreaker = () => { throw new Error('halt breaker must stay off') }
        consensus.getActiveLeaderKey = () => 'pub'

        const leaders = ['l1', 'l2', 'l3', 'l4', 'l5']
        consensus.activeLeaders = () => leaders
        consensus.eligibleLeaders = () => leaders

        // B has the better rank, so l1's A -> B re-vote is honest and monotone.
        const blockA = { _id: 1, hash: 'a', miner: 'alice', timestamp: 2000 }
        const blockB = { _id: 1, hash: 'b', miner: 'bob', timestamp: 1000 }
        consensus.possBlocks = [{ block: blockA }, { block: blockB }]
        const proposals = () => ({ a: { block: blockA }, b: { block: blockB } })

        // Partition A never sees the re-vote: l1, l2 and l3 vote for A.
        const sideA = {
            height: 1,
            proposals: proposals(),
            respondents: { l1: 'a', l2: 'a', l3: 'a' }
        }
        // Partition B receives the honest monotone re-vote from the SAME l1.
        const sideB = {
            height: 1,
            proposals: proposals(),
            respondents: { l1: 'a', l4: 'b', l5: 'b' }
        }
        assert.strictEqual(consensus.ffBetter(1, 'b', 'a'), true)

        events._reset()
        consensus.ffProposals = sideB
        consensus.handleForceFinalizeProposal({ s: { n: 'l1' }, d: { height: 1, hash: 'b' } })
        assert.strictEqual(sideB.respondents.l1, 'b', 'the honest re-vote must be accepted')
        assert.strictEqual(sideA.respondents.l1, 'a', 'the first vote stays on the other side of the partition')

        // Each side now has 3 signed votes for a DIFFERENT block: an absolute
        // majority, but below the 2/3 quorum (4/5). Neither side may finalize.
        assert.strictEqual(Object.keys(sideA.respondents).length, 3)
        assert.strictEqual(Object.keys(sideB.respondents).length, 3)

        applied = null
        consensus.ffProposals = sideA
        consensus._resolveForceFinalize(1, 0, 3)
        assert.strictEqual(applied, null, '3/5 must not finalize with the breaker off')

        applied = null
        consensus.ffProposals = sideB
        consensus._resolveForceFinalize(1, 0, 3)
        assert.strictEqual(applied, null, 'the re-voted side must not finalize either')

        assert.deepStrictEqual(events.list({ type: 'force-finalize-majority' }), [],
            'no sub-quorum finality event may be emitted')
    } finally {
        if (savedEnv === undefined) delete process.env.HALT_BREAKER
        else process.env.HALT_BREAKER = savedEnv
        config.quorumMin = savedQuorumMin
        config.forceFinalizeFallback = savedFallback
        consensus._getQuorumThreshold = savedThreshold
        consensus.runHaltBreaker = savedRun
        consensus.getActiveLeaderKey = savedLeaderKey
        consensus.activeLeaders = savedActive
        consensus.eligibleLeaders = savedEligible
        config.haltBreaker = true
    }
})

test('force finalize re-arms the backstop for already-queued next-height candidates', () => {
    reset()
    const savedApply = consensus._applyForceFinalize
    const savedSchedule = consensus.scheduleForceFinalize
    const savedValidate = chain.validateAndAddBlock
    const savedForceFinalize = config.forceFinalize
    let scheduled = 0
    try {
        config.forceFinalize = true
        consensus.scheduleForceFinalize = () => { scheduled++ }
        chain.validateAndAddBlock = (block, revalidate, cb) => cb(null)
        consensus._applyForceFinalize = realApplyForceFinalize

        consensus.possBlocks = [{ block: { _id: 2, hash: 'next', miner: 'alice', timestamp: 2000 } }]
        consensus._applyForceFinalize(
            1,
            { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } },
            0
        )
        assert.strictEqual(scheduled, 1, 'a queued next-height candidate must re-arm force-finalize')
    } finally {
        consensus._applyForceFinalize = savedApply
        consensus.scheduleForceFinalize = savedSchedule
        chain.validateAndAddBlock = savedValidate
        config.forceFinalize = savedForceFinalize
    }
})

console.log('\n--- R: a hash-less candidate must never crash the FF resolver ---')

test('_resolveForceFinalize ignores proposals without a usable block hash', () => {
    reset()
    testEligible = ['alice', 'me']
    const savedApply = consensus._applyForceFinalize
    let appliedWinner = null
    try {
        consensus._applyForceFinalize = (height, winner) => { appliedWinner = { height, winner } }
        // A peer relayed a partial block (no hash). It used to be ranked first
        // and then `best.hash.substr` threw, taking the node down.
        consensus.ffProposals = {
            height: 1,
            proposals: {
                a: { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } },
                partial: { block: { _id: 1, miner: 'bob', timestamp: 500 } },
                broken: { block: null }
            },
            respondents: { alice: 'a', me: 'a' }
        }
        consensus.ffVote = { height: 1, hash: 'a', rank: chain.deriveBlockRank({ _id: 1, hash: 'a', timestamp: 1000 }) }
        assert.doesNotThrow(() => consensus._resolveForceFinalize(1, 0, 3))
        assert.ok(appliedWinner, 'the valid candidate must still be finalized')
        assert.strictEqual(appliedWinner.winner.block.hash, 'a')
    } finally {
        consensus._applyForceFinalize = savedApply
    }
})

test('_forceFinalize never ranks a candidate without a block hash', () => {
    reset()
    testEligible = ['alice', 'me']
    const savedForceFinalize = config.forceFinalize
    const savedSchedule = consensus.scheduleForceFinalize
    const savedApply = consensus._applyForceFinalize
    const savedSign = consensus.signMessage
    const savedBroadcast = p2p.broadcast
    try {
        config.forceFinalize = true
        consensus.scheduleForceFinalize = () => {}
        consensus._applyForceFinalize = () => {}
        // signing needs real keys; only the candidate bookkeeping is under test
        consensus.signMessage = () => ({})
        p2p.broadcast = () => {}
        consensus.possBlocks = [
            { block: { _id: 1, miner: 'bob', timestamp: 500 } },
            { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }
        ]
        assert.doesNotThrow(() => consensus._forceFinalize(1))
        assert.ok(consensus.ffProposals, 'the valid candidate must still open an FF round')
        assert.deepStrictEqual(Object.keys(consensus.ffProposals.proposals), ['a'])
    } finally {
        config.forceFinalize = savedForceFinalize
        consensus.scheduleForceFinalize = savedSchedule
        consensus._applyForceFinalize = savedApply
        consensus.signMessage = savedSign
        p2p.broadcast = savedBroadcast
    }
})

console.log('\n--- R: the breaker must keep at most ONE pending retry chain ---')

test('repeated runHaltBreaker with too few respondents does not leak timers', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol', 'dave', 'erin']
    consensus.possBlocks = [{ block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }]
    // only our own vote -> 1/5, never enough to fire
    consensus.ffProposals = {
        height: 1,
        proposals: { a: { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } } },
        respondents: { alice: 'a' },
        respondentTs: { alice: Date.now() }
    }

    const realSetTimeout = global.setTimeout
    let live = 0
    global.setTimeout = function (fn, ms, ...rest) {
        const counted = ms === 5000
        if (counted) live++
        const inner = counted
            ? function () { live--; return fn.apply(this, arguments) }
            : fn
        const h = realSetTimeout(inner, ms, ...rest)
        return h
    }
    try {
        for (let i = 0; i < 25; i++) {
            consensus.haltBreakerTimeout = null
            consensus.runHaltBreaker(1)
        }
        assert.strictEqual(live, 1,
            'exactly one 5s retry must be pending, found ' + live)
        assert.ok(consensus.haltBreakerRetry, 'the retry timer must be tracked')
        assert.strictEqual(consensus.haltBreakerRetryHeight, 1)
    } finally {
        global.setTimeout = realSetTimeout
        clearTimeout(consensus.haltBreakerRetry)
        consensus.haltBreakerRetry = null
        consensus.haltBreakerRetryHeight = null
    }
})

test('cancelHaltBreaker clears the pending retry chain', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol', 'dave', 'erin']
    consensus.possBlocks = [{ block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } }]
    consensus.ffProposals = {
        height: 1,
        proposals: { a: { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } } },
        respondents: { alice: 'a' },
        respondentTs: { alice: Date.now() }
    }
    consensus.runHaltBreaker(1)
    assert.ok(consensus.haltBreakerRetry, 'a retry should be pending after an empty vote')
    consensus.cancelHaltBreaker()
    assert.strictEqual(consensus.haltBreakerRetry, null)
    assert.strictEqual(consensus.haltBreakerRetryHeight, null)
})

test('split votes also keep a single retry chain', () => {
    reset()
    testEligible = ['alice', 'bob', 'carol']
    consensus.possBlocks = [
        { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } },
        { block: { _id: 1, hash: 'b', miner: 'bob', timestamp: 2000 } }
    ]
    consensus.ffProposals = {
        height: 1,
        proposals: {
            a: { block: { _id: 1, hash: 'a', miner: 'alice', timestamp: 1000 } },
            b: { block: { _id: 1, hash: 'b', miner: 'bob', timestamp: 2000 } }
        },
        respondents: { alice: 'a', bob: 'b', carol: 'a' },
        respondentTs: { alice: Date.now(), bob: Date.now(), carol: Date.now() }
    }
    const realSetTimeout = global.setTimeout
    let live = 0
    global.setTimeout = function (fn, ms, ...rest) {
        const counted = ms === 5000
        if (counted) live++
        const inner = counted
            ? function () { live--; return fn.apply(this, arguments) }
            : fn
        return realSetTimeout(inner, ms, ...rest)
    }
    try {
        for (let i = 0; i < 10; i++) {
            consensus.haltBreakerTimeout = null
            consensus.runHaltBreaker(1)
        }
        assert.strictEqual(live, 1, 'split votes must not multiply retry timers, found ' + live)
    } finally {
        global.setTimeout = realSetTimeout
        clearTimeout(consensus.haltBreakerRetry)
        consensus.haltBreakerRetry = null
        consensus.haltBreakerRetryHeight = null
    }
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
