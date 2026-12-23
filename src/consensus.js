const secp256k1 = require('secp256k1')
const crypto = require('crypto')
const bs58 = require('base-x')(config.b58Alphabet)
const cloneDeep = require('clone-deep')
const consensusQuorum = require('./consensusQuorum')
const voteState = require('./voteState')
const leaderHealth = require('./leaderHealth')
const events = require('./events')
const persistTimeout = require('./persistTimeout')

// Durable local-finality floor. Deliberately its OWN collection, NOT part of the
// state-snapshot swap set: a rollback must never replace a higher finalized
// floor with an older snapshot value. The collection lives in the canonical DB
// and survives the temp-DB swap; a missing/lost document just falls back to the
// conservative head floor.
const FINALITY_COLLECTION = 'consensusFinality'
const FINALITY_ID = 0
const finalityDb = () => (typeof db !== 'undefined' && db) ? db : null

// all p2p.sockets referenced here are verified nodes with a node_status

const FF_BACKOFF_MS = [600, 1200, 2400, 4800]

// Layer S/H breaker has two switches: the chain config (`config.haltBreaker`)
// and the per-node off-switch `HALT_BREAKER=0` used by the drill overlay.
// The API/metrics already report the effective value; consensus must use the
// SAME value or it arms a breaker that observability claims is disabled.
//
// This switch gates ONLY the time-triggered recovery round. It never lowers the
// force-finalize quorum, changes candidate ranking, or enables a sub-quorum
// fallback: finality always needs the normal 2/3 FF quorum (R10). The env must
// therefore be uniform across the fleet; on mainnet it stays unset.
const haltBreakerEnabled = () => !!config.haltBreaker && process.env.HALT_BREAKER !== '0'

// S0' shadow mode: observe every vote in the ledger and compare the ledger's
// verdict with the production one. Never refuses anything. Off by default.
// It is read-only observability, so it stays a per-node env switch.
const QC_SHADOW = process.env.QC_SHADOW === '1'
// S1' enforcement: when enabled, the S0' shadow checks become real gates —
// an invalid `justify` drops the vote and a vote-state violation refuses to
// broadcast our own vote. Default OFF so mainnet keeps the shadow behaviour
// until the flag day. Enabling requires QC_SHADOW (the checks must run).
//
// This changes what a node votes for, so it is CHAIN config, not a per-node
// env: a lone node flipping it would refuse its own votes and diverge. Set
// `qcEnforce` in config.history (or the testnet CONFIG_OVERLAY) so every node
// derives the same value. The QC_ENFORCE env is not read.
const QC_ENFORCE = typeof config !== 'undefined' && config.qcEnforce === true
const VOTE_STATE_PATH = process.env.VOTE_STATE_PATH || './state/vote_state.json'

// S1' single-vote (INV-1, doc/consensus-single-quorum-and-locks §2.3): a node
// casts at most ONE hash per (height, phase), for the deterministic best-ranked
// candidate it knows. A conflicting vote is refused — halt rather than fork.
//
// This is CHAIN config, height-gated in config.history so activation is
// deterministic across nodes. Read dynamically per block height (not startup-only).
// The legacy CONSENSUS_SINGLE_VOTE env is not read.
function singleVoteAt(h) {
    try {
        const height = Number.isInteger(h) ? h : (chain && chain.getLatestBlock ? chain.getLatestBlock()._id + 1 : 0)
        const cfg = (typeof config.read === 'function')
            ? config.read(height)
            : require('./config.js').read(height)
        return cfg && cfg.singleVote === true
    } catch (e) {
        return false
    }
}

let consensus = {
    observer: false,
    // Dynamic: reflects the next block height by default; use singleVoteAt(h) for
    // height-specific checks.
    get singleVoteEnabled() {
        return singleVoteAt(chain && chain.getLatestBlock ? chain.getLatestBlock()._id + 1 : 0)
    },
    singleVoteAt,
    // OWN votes only: this node's PRECOMMITs/COMMITs and its local lock.
    // singleVote:true enforces INV-1 on OUR votes. NO peer vote may ever enter
    // this ledger — castVote and the "commit only what we precommitted" check
    // read it exclusively (R3b).
    ownVoteLedger: consensusQuorum.createLedger({ singleVote: true }),
    // Peer tally: network PRECOMMITs/COMMITs counted toward QC checks and
    // view-change justification. trackLocks:false means peer votes can never
    // create, move or clear a local lock.
    peerVoteLedger: consensusQuorum.createLedger({ singleVote: false, trackLocks: false }),
    // Backwards-compatible alias for older callers/tests: still OWN votes only.
    get voteLedger() { return consensus.ownVoteLedger },
    set voteLedger(ledger) { consensus.ownVoteLedger = ledger },
    // Signed PRECOMMITs retained as a transferable fork proof for NODE_STATUS.
    // Top-level (not inside `qc`) because it must exist with QC_SHADOW off.
    voteProofs: new Map(),
    validating: [],
    processed: [],
    queue: [],
    maxQueueSize: 5000,
    finalizing: false,
    forceFinalizeTimeout: null,
    ffProposals: null,
    ffResolveTimeout: null,
    ffVote: null,
    ffMonotoneRejects: 0,
    haltBreakerTimeout: null,
    // Single tracked retry chain for a breaker that could not fire yet.
    haltBreakerRetry: null,
    haltBreakerRetryHeight: null,
    possBlocks: [],
    // View-change: when a candidate for a height was first seen, and the pending
    // commit-retry timer per height (see castVote COMMIT).
    heightSeen: {},
    commitRetry: {},
    getActiveLeaderKey: (name) => {
        let shuffle = chain.schedule.shuffle
        for (let i = 0; i < shuffle.length; i++)
            if (shuffle[i].name === name)
                return shuffle[i].pub_leader
        return
    },
    isActive: () => {
        if (consensus.observer)
            return false
        let thPub = consensus.getActiveLeaderKey(process.env.NODE_OWNER)
        if (!thPub) {
            logr.info(process.env.NODE_OWNER+' is not elected, defaulting to observer')
            consensus.observer = true
            return false
        }
        if (process.env.NODE_OWNER_PUB !== thPub) {
            consensus.observer = true
            logr.warn('Leader key does not match blockchain data, observing instead',thPub, process.env.NODE_OWNER_PUB)
            return false
        }
        return true
    },
    // Stale candidates for heights already committed to the canonical chain are
    // normally dropped on the commit path. Catch-up/recovery adds blocks straight
    // through chain.validateAndAddBlock (p2p.addRecursive), bypassing that cleanup,
    // so losing candidates from forks/equivocation can accumulate until possBlocks
    // reaches capacity (activeLeaders*2) and no new block can be precommitted — a
    // full chain halt. Prune them defensively against the local head.
    pruneStaleCandidates: () => {
        const head = chain.getLatestBlock && chain.getLatestBlock()
        if (!head || !Number.isInteger(head._id)) return
        const h = head._id
        const before = consensus.possBlocks.length
        consensus.possBlocks = consensus.possBlocks.filter(pb => pb.block && pb.block._id > h)
        if (consensus.possBlocks.length !== before)
            logr.debug('Pruned ' + (before - consensus.possBlocks.length)
                + ' stale possBlock candidate(s) at/below #' + h)
        for (const k of Object.keys(consensus.heightSeen))
            if (Number(k) <= h) delete consensus.heightSeen[k]
        for (const k of Object.keys(consensus.commitRetry))
            if (Number(k) <= h) {
                clearTimeout(consensus.commitRetry[k])
                delete consensus.commitRetry[k]
            }
    },
    activeLeaders: () => {
        // the real active leaders are those who can mine or backup this block
        // i.e. a new leader only enters consensus on the block he gets scheduled for
        // and out of consensus 2*config.leaders blocks after his last scheduled block
        let blockNum = chain.getLatestBlock()._id+1
        let actives = []
        if (!chain.schedule.shuffle || chain.schedule.shuffle.length === 0)
            return actives
        let currentLeader = chain.schedule.shuffle[(blockNum-1)%config.leaders].name
        if (consensus.getActiveLeaderKey(currentLeader))
            actives.push(currentLeader)

        for (let i = 1; i < 2*config.leaders; i++)
            if (chain.recentBlocks[chain.recentBlocks.length-i]
            && actives.indexOf(chain.recentBlocks[chain.recentBlocks.length-i].miner) === -1
            && consensus.getActiveLeaderKey(chain.recentBlocks[chain.recentBlocks.length-i].miner))
                actives.push(chain.recentBlocks[chain.recentBlocks.length-i].miner)
        
        // logr.cons('Leaders: ' + actives.join(','))
        return actives
    },
    // Chain-derived epoch leader set for `h`, shared by the live quorum and the
    // historical proof verifier (R41).
    //
    // F2: the quorum set is based on the chain-derived epoch rotation
    // (chain.activeLeaderSet(height)), identical on every node, instead of the
    // local activeLeaders() view, so the denominator cannot differ by a block
    // between nodes.
    //
    // Exception — the genesis transition: the master (`config.masterName`) is
    // the scheduled leader until `leaders` real candidates exist, and it must
    // stay eligible or the fresh chain deadlocks at the first epoch after the
    // miners are voted in (the stale master schedule cannot be regenerated
    // because the block that would regenerate it is the one being blocked).
    //
    // `reconstructable` is false when the epoch set for `h` cannot be derived
    // (no canonical set and the master transition does not apply). The
    // historical resolver turns that into an explicit "no context" so fork
    // choice refuses a rollback rather than evaluating a different denominator.
    baseLeaderSetAt: (h, c) => {
        const cfg = c || config
        const masterStillScheduled = !chain.schedule || !chain.schedule.shuffle
            || chain.schedule.shuffle.some(s => s && s.name === cfg.masterName)
        if (!masterStillScheduled && typeof chain.activeLeaderSet === 'function') {
            let set
            try { set = chain.activeLeaderSet(h) } catch (e) { set = null }
            const names = Array.isArray(set)
                ? set.map(l => l && l.name ? l.name : l) : []
            if (names.length) return { names: names, reconstructable: true }
            // Preserve the legacy live fallback to the node-local active view,
            // but mark it unreconstructable: fork choice must not use a
            // head-relative set to verify a proof for a different height.
            return { names: consensus.activeLeaders(), reconstructable: false }
        }
        if (masterStillScheduled)
            return { names: consensus.activeLeaders(), reconstructable: true }
        return { names: consensus.activeLeaders(), reconstructable: false }
    },
    // === Layer S/H: quorum-eligible leader set ===
    // Today (quorumEligibility = 'activeLeaders') this is the same as activeLeaders().
    // At H_S it becomes 'lastTurn': a leader is only counted if it has had a scheduled
    // turn in the current epoch and is not jailed. The fallback keeps genesis working.
    eligibleLeaders: (h) => {
        if (config.quorumEligibility !== 'lastTurn') return consensus.activeLeaders()
        const base = consensus.baseLeaderSetAt(h, config)
        // R38/R41: one deterministic resolver for the live quorum and the
        // historical verifier. It filters the base by eligibility, tops up from
        // the non-jailed remainder when the filter is below quorumMin, and falls
        // back to the base when nothing is eligible.
        return consensusQuorum.resolveEligible(base.names, {
            isEligible: (name) => leaderHealth.isEligible(name, h),
            isJailed: (name) => leaderHealth.isJailed ? leaderHealth.isJailed(name, h) : false,
            quorumMin: config.quorumMin
        })
    },
    // Historical resolver used by rollback proof verification. Returns `null`
    // when the schedule, leader-health or config context for `h` cannot be
    // reconstructed, so fork choice can fail closed instead of evaluating a
    // silently different denominator. When the context IS available, the set
    // and quorum come from the SAME resolver as the live path (R41), including
    // the R38 top-up and the zero-eligible fallback.
    eligibilityContextAt: (h, cfgAtHeight) => {
        let c = cfgAtHeight
        if (!c && typeof config.read === 'function')
            try { c = config.read(h) } catch (e) { return null }
        if (!c) c = config
        if (!c || !Number.isInteger(c.leaders) || c.leaders <= 0) return null
        if (typeof leaderHealth === 'undefined' || !leaderHealth
        || typeof leaderHealth.isEligible !== 'function') return null
        if (c.quorumEligibility !== 'lastTurn') {
            let active
            try { active = consensus.activeLeaders() } catch (e) { return null }
            const eligible = consensusQuorum.canonicalEligible(active)
            if (eligible.length === 0) return null
            return {
                eligible: eligible,
                quorum: consensusQuorum.blockQuorum(eligible.length, c.quorumMin)
            }
        }
        const base = consensus.baseLeaderSetAt(h, c)
        if (!base.reconstructable) return null
        const canonicalBase = consensusQuorum.canonicalEligible(base.names)
        if (canonicalBase.length === 0) return null
        const eligible = consensusQuorum.resolveEligible(canonicalBase, {
            isEligible: (name) => leaderHealth.isEligible(name, h),
            isJailed: (name) => leaderHealth.isJailed ? leaderHealth.isJailed(name, h) : false,
            quorumMin: c.quorumMin
        })
        return {
            eligible: eligible,
            quorum: consensusQuorum.blockQuorum(eligible.length, c.quorumMin)
        }
    },
    eligibleLeadersAt: (h, cfgAtHeight) => {
        const ctx = consensus.eligibilityContextAt(h, cfgAtHeight)
        return ctx ? ctx.eligible : null
    },
    // Observes votes and compares the ledger verdict with the production one.
    // Nothing here can refuse, delay or alter a block: read the counters, act
    // on them, then ship S1'.
    qc: {
        enabled: QC_SHADOW,
        enforce: QC_ENFORCE,
        // singleVote: false — see qcObserve(): the ledger must mirror the
        // protocol it is measuring, not an invariant the protocol lacks.
        ledger: consensusQuorum.createLedger({ singleVote: false }),
        eligible: [],
        eligibleHeight: -1,
        checked: 0,
        divergences: 0,
        unsafe: 0,
        late: 0,
        thresholdMismatches: 0,
        equivocations: 0,
        ffConflicts: 0,
        voteStateFailures: 0,
        voteStateRefusals: 0,
        internalErrors: 0,
        phantomVotes: 0,
        unobservedVotes: 0,
        justifyVerified: 0,
        justifyInvalid: 0,
        justifyQCs: 0,
        // signed round-0 votes we have seen, so a round-1 vote can carry the
        // round-0 QC as a verifiable `justify` (doc §2.5). "h:r" -> hash ->
        // signer -> { n, s, ts }
        qcVotes: new Map(),
        thresholdLoggedHeight: -1,
        divergenceLoggedHeight: -1,
        ffThresholdLoggedHeight: -1,
        equivocationLoggedHeight: -1
    },
    // S0' contract: shadow code can never refuse, delay or alter anything —
    // including by throwing. A bug in the observer must degrade to a log line,
    // never to a dead node (learned the hard way on the first testnet run).
    qcGuard: (label, fn) => {
        if (!consensus.qc.enabled) return null
        try {
            return fn()
        } catch (e) {
            consensus.qc.internalErrors++
            logr.error('QC-INTERNAL-ERROR '+label+': '+e.message+' (shadow only, block path unaffected)')
            return null
        }
    },
    qcHeightOf: (block) => {
        if (!block) return -1
        if (Number.isInteger(block._id)) return block._id
        // votes for blocks we only know by hash: recover the height locally
        for (let i = 0; i < consensus.possBlocks.length; i++)
            if (consensus.possBlocks[i].block.hash === block.hash
            && Number.isInteger(consensus.possBlocks[i].block._id))
                return consensus.possBlocks[i].block._id
        return -1
    },
    qcEligible: (h) => {
        // R29: the QC denominator must be the SAME set the production quorum is
        // counted over. It used to be `activeLeaders()`, which under
        // `quorumEligibility = 'lastTurn'` diverges from `eligibleLeaders()` at
        // an epoch boundary (the recent blocks still name the departed master,
        // so the active view can collapse to one node while the canonical set has
        // five). `qcCheckThreshold` then reported QC-THRESHOLD-DIVERGENCE and the
        // retained `justify` quorums were built and verified against the wrong n.
        //
        // `eligibleLeaders()` already returns `activeLeaders()` unchanged when
        // the mode is not 'lastTurn', so the S0' fallback becomes that call.
        if (consensus.qc.eligibleHeight !== h) {
            consensus.qc.eligible = consensusQuorum.canonicalEligible(consensus.eligibleLeaders(h))
            consensus.qc.eligibleHeight = h
        }
        return consensus.qc.eligible
    },
    qcObserve: (h, round, hash, signer) => {
        if (!consensus.qc.enabled) return
        if (!Number.isInteger(h) || h < 0) return
        if (typeof hash !== 'string' || hash.length === 0) return
        if (typeof signer !== 'string' || signer.length === 0) return

        // singleVote is off: the ledger must mirror what the chain does. Avalon
        // votes on EVERY candidate block at a height, so one hash per
        // (height, phase) is not a property of this protocol. Refusing those
        // votes would under-count and report divergences that do not exist;
        // instead they are counted here as a protocol property (see doc §4.2).
        const res = consensusQuorum.recordVote(consensus.qc.ledger, { h, r: round, hash, signer })
        if (!res.accepted) return
        if (res.reason === 'equivocation') {
            consensus.qc.equivocations++
            if (consensus.qc.equivocationLoggedHeight !== h) {
                consensus.qc.equivocationLoggedHeight = h
                logr.info('QC-EQUIVOCATION height '+h+' phase '+round+' by '+signer
                    +': '+(res.previous||'?').substr(0,8)+' -> '+hash.substr(0,8)
                    +' (multi-candidate height: INV-1 would refuse this vote)')
            }
        } else if (res.reason === 'lock-conflict')
            logr.debug('QC-LOCK-CONFLICT height '+h+' by '+signer+' (locked on '+(res.locked||'?').substr(0,8)+')')
    },
    // Transferable FORK proof: retain signed COMMIT votes (the finality phase),
    // not PRECOMMITs. Round-0 votes are still observed for `justify` via
    // qcRememberVote(), but they cannot prove finality to a diverged peer.
    // Only compact (hash-only) votes are kept: a miner's own round-0 vote
    // carries the whole block, and that block is already on the wire.
    rememberVoteProof: (h, round, hash, message) => {
        if (round !== consensusQuorum.COMMIT) return
        if (!Number.isInteger(h) || h < 0 || typeof hash !== 'string' || !hash) return
        if (!message || !message.s || !message.s.n || !message.s.s) return
        let byHash = consensus.voteProofs.get(h)
        if (!byHash) { byHash = new Map(); consensus.voteProofs.set(h, byHash) }
        let bySigner = byHash.get(hash)
        if (!bySigner) { bySigner = new Map(); byHash.set(hash, bySigner) }
        if (!bySigner.has(message.s.n)) bySigner.set(message.s.n, message)
        consensus.pruneVoteProofs(h)
    },
    pruneVoteProofs: (currentHeight) => {
        const keepFrom = Number.isInteger(currentHeight) ? currentHeight - (config.leaders * 3) : -1
        for (const h of Array.from(consensus.voteProofs.keys()))
            if (h < keepFrom) consensus.voteProofs.delete(h)
    },
    getVoteProof: (h, hash) => {
        const byHash = consensus.voteProofs.get(h)
        const bySigner = byHash && byHash.get(hash)
        if (!bySigner) return []
        return Array.from(bySigner.values())
    },
    resetVoteProofs: () => { consensus.voteProofs.clear() },

    // === Local finality floor (rollback safety) ===
    // A proof-gated reorg may only discard blocks ABOVE the last height this
    // node itself finalized with a COMMIT quorum. Recovery can append blocks
    // without a local COMMIT quorum (p2p.addRecursive -> validateAndAddBlock),
    // so the chain head is not always a locally finalized height.
    //
    // The floor is monotonic in memory. Every locally finalized height is also
    // written to the `consensusFinality` document (best-effort, monotone) so a
    // restart can restore it — but ONLY after the stored hash is verified against
    // the canonical block at that height. Until that verification succeeds,
    // localFinality() stays on the current-head fallback: conservative (never
    // revert a block that might have been finalized by the previous process). A
    // verified floor still lets a proven reorg discard a tail that recovery
    // appended WITHOUT local finality. Deliberately NOT reset by
    // resetVoteProofs() or rollback cleanup.
    _localFinalizedHeight: null,
    _localFinalizedHash: null,
    _durableFinality: false,
    _finalityReason: null,
    _finalityTail: Promise.resolve(),
    localFinality: () => {
        if (Number.isInteger(consensus._localFinalizedHeight))
            return {
                height: consensus._localFinalizedHeight,
                hash: consensus._localFinalizedHash,
                source: 'local-finalized',
                durable: !!consensus._durableFinality
            }
        const head = chain.getLatestBlock ? chain.getLatestBlock() : null
        return {
            height: head && head._id,
            hash: head && head.hash,
            source: 'head-fallback',
            durable: false
        }
    },
    // Operator-facing view: the floor plus why it is (not) trusted.
    localFinalityStatus: () => Object.assign({}, consensus.localFinality(),
        { reason: consensus._finalityReason }),

    recordLocalFinalized: (h, hash) => {
        if (!Number.isInteger(h) || h < 0) return
        if (consensus._localFinalizedHeight !== null && h < consensus._localFinalizedHeight) return
        // Two different hashes at the same finalized height cannot both carry a
        // COMMIT quorum. Keep the first one instead of silently replacing it; a
        // disagreement is a bug/safety event, not a normal advance.
        if (consensus._localFinalizedHeight === h
        && consensus._localFinalizedHash && consensus._localFinalizedHash !== hash) {
            if (typeof logr !== 'undefined' && logr.warn)
                logr.warn('local finality conflict at #' + h + ': keeping '
                    + consensus._localFinalizedHash + ', ignoring ' + hash)
            return
        }
        const advanced = consensus._localFinalizedHeight === null
            || h > consensus._localFinalizedHeight
        consensus._localFinalizedHeight = h
        consensus._localFinalizedHash = hash
        if (advanced) consensus.persistLocalFinality(h, hash).catch(() => false)
    },

    // Best-effort durable write. Serialized and conditional on the stored
    // height, so a slow/older write can never lower the durable floor.
    persistLocalFinality: (height, hash, database) => {
        const dbRef = database || finalityDb()
        if (!dbRef || !Number.isInteger(height) || typeof hash !== 'string' || !hash)
            return Promise.resolve(false)
        const timeoutMs = persistTimeout.persistMaxMs()
        const run = async () => {
            const col = dbRef.collection(FINALITY_COLLECTION)
            if (!col) return false
            let current = null
            try {
                current = await persistTimeout.withTimeout(Promise.resolve(
                    col.findOne({ _id: FINALITY_ID }, { maxTimeMS: timeoutMs })),
                timeoutMs)
            } catch (e) {
                return false
            }
            const stored = current && Number.isInteger(current.height)
                ? current.height : null
            if (stored !== null && height <= stored) return false
            const filter = { _id: FINALITY_ID }
            if (stored !== null) filter.height = stored
            try {
                const res = await persistTimeout.withTimeout(Promise.resolve(
                    col.updateOne(filter, {
                        $set: { height, hash }
                    }, { upsert: true, maxTimeMS: timeoutMs })), timeoutMs)
                // A concurrent newer write changed the document; never retry a
                // lower height blindly (it could regress the durable floor).
                if (res && res.matchedCount === 0 && res.upsertedCount !== 1) return false
                return true
            } catch (e) {
                return false
            }
        }
        const result = consensus._finalityTail.then(run, run).catch(() => false)
        consensus._finalityTail = result.then(() => undefined, () => undefined)
        return result
    },

    // Startup: restore the durable floor only after checking it against the
    // canonical local block. On any doubt, keep the conservative head fallback
    // and publish a reason for the operator.
    loadLocalFinality: (database) => {
        const dbRef = database || finalityDb()
        const head = chain.getLatestBlock ? chain.getLatestBlock() : null
        const reject = (reason, detail) => {
            consensus._durableFinality = false
            consensus._finalityReason = reason
            const payload = Object.assign({
                reason,
                head: head && head._id,
                headHash: head && head.hash
            }, detail || {})
            if (typeof logr !== 'undefined' && logr.warn)
                logr.warn('local finality not restored: ' + reason
                    + ' — rollback floor stays at the conservative head fallback')
            try { events.emit('local-finality-rejected', 'warn', payload) } catch (e) {}
            return { verified: false, reason }
        }
        if (!dbRef) return Promise.resolve(reject('no-database'))
        return Promise.resolve().then(async () => {
            let doc = null
            try {
                doc = await persistTimeout.withTimeout(Promise.resolve(
                    dbRef.collection(FINALITY_COLLECTION).findOne({ _id: FINALITY_ID })),
                persistTimeout.persistMaxMs())
            } catch (e) {
                return reject('finality-read-failed')
            }
            const h = doc && doc.height
            const hash = doc && doc.hash
            if (!Number.isInteger(h) || h < 0) return reject('no-durable-finality')
            if (typeof hash !== 'string' || !hash) return reject('durable-hash-missing')
            if (!head || !Number.isInteger(head._id)) return reject('head-unavailable')
            if (h > head._id) return reject('above-canonical-head', { storedHeight: h })
            // Never lower a floor that this process already advanced past.
            if (consensus._localFinalizedHeight !== null
            && h < consensus._localFinalizedHeight)
                return {
                    verified: true,
                    height: consensus._localFinalizedHeight,
                    hash: consensus._localFinalizedHash,
                    reason: 'in-memory-floor-higher'
                }
            const localHash = await new Promise((resolve) => {
                if (!chain.readBlockHashAt) return resolve(undefined)
                try {
                    chain.readBlockHashAt(h, (e, verifiedHash) =>
                        resolve(e ? undefined : (verifiedHash || null)))
                } catch (e) { resolve(undefined) }
            })
            if (localHash === undefined) return reject('canonical-read-failed', { storedHeight: h })
            if (localHash !== hash)
                return reject('canonical-hash-mismatch', {
                    storedHeight: h, storedHash: hash, localHash
                })
            consensus._localFinalizedHeight = h
            consensus._localFinalizedHash = hash
            consensus._durableFinality = true
            consensus._finalityReason = null
            if (typeof logr !== 'undefined' && logr.info)
                logr.info('local finality restored from durable state at #' + h
                    + '#' + String(hash).substr(0, 8)
                    + ' (head #' + head._id + ')')
            try {
                events.emit('local-finality-restored', 'info', {
                    height: h, hash, head: head._id
                })
            } catch (e) {}
            return { verified: true, height: h, hash, durable: true }
        })
    },
    qcRememberVote: (h, round, hash, signer, message) => {
        if (!consensus.qc.enabled) return
        if (!Number.isInteger(h) || h < 0) return
        if (typeof hash !== 'string' || hash.length === 0) return
        if (typeof signer !== 'string' || signer.length === 0) return
        if (!message || !message.d || !message.s || !message.s.s) return
        // only votes that already carry the explicit height can be rebuilt
        if (!Number.isInteger(message.d.h)) return
        if (!message.d.b || typeof message.d.b.hash !== 'string') return
        if (message.d.b._id !== undefined) return
        const key = h + ':' + round
        let byHash = consensus.qc.qcVotes.get(key)
        if (!byHash) {
            byHash = new Map()
            consensus.qc.qcVotes.set(key, byHash)
        }
        let bySigner = byHash.get(hash)
        if (!bySigner) {
            bySigner = new Map()
            byHash.set(hash, bySigner)
        }
        if (!bySigner.has(signer)) {
            const entry = { n: signer, s: message.s.s, ts: message.d.ts }
            if (Number.isInteger(message.d.vr)) entry.vr = message.d.vr
            bySigner.set(signer, entry)
        }
    },
    qcBuildJustify: (h, round, hash) => {
        const byHash = consensus.qc.qcVotes.get(h + ':' + round)
        const bySigner = byHash && byHash.get(hash)
        if (!bySigner) return null
        const q = consensusQuorum.quorumSize(consensus.qcEligible(h).length)
        const out = []
        for (const entry of bySigner.values()) {
            out.push(entry)
            if (Number.isFinite(q) && out.length >= q) break
        }
        return out.length ? out : null
    },
    // Re-verify a `justify` carried by a round-1 vote: signature, height, phase,
    // hash and eligible membership, then count distinct signers. Freshness is
    // NOT applied to justify entries (they were produced before the round-1 vote
    // and would be dropped as stale — doc §2.5).
    qcVerifyJustify: (h, phase, hash, justify, eligible) => {
        if (!consensus.qc.enabled) return
        if (!Array.isArray(justify) || justify.length === 0) return
        const set = new Set(eligible || consensus.qcEligible(h))
        const seen = new Set()
        let accepted = 0
        for (const entry of justify) {
            if (!entry || typeof entry.n !== 'string' || typeof entry.s !== 'string') {
                consensus.qc.justifyInvalid++
                continue
            }
            if (!Number.isFinite(entry.ts) || entry.ts <= 0) {
                consensus.qc.justifyInvalid++
                continue
            }
            if (seen.has(entry.n) || !set.has(entry.n)) {
                consensus.qc.justifyInvalid++
                continue
            }
            seen.add(entry.n)
            const rebuiltD = { r: phase, b: { hash: hash }, ts: entry.ts, h: h }
            if (Number.isInteger(entry.vr)) rebuiltD.vr = entry.vr
            const rebuilt = {
                t: 6,
                d: rebuiltD,
                s: { n: entry.n, s: entry.s, v: config.consensusSigVersion || 1 }
            }
            let ok = false
            consensus.verifySignature(rebuilt, (v) => { ok = v })
            if (!ok) {
                consensus.qc.justifyInvalid++
                continue
            }
            accepted++
            consensus.qc.justifyVerified++
            consensus.qcObserve(h, phase, hash, entry.n)
        }
        const q = consensusQuorum.quorumSize(set.size)
        const valid = accepted > 0 && Number.isFinite(q) && accepted >= q
        if (valid) {
            consensus.qc.justifyQCs++
            logr.info('QC-JUSTIFY height '+h+'#'+hash.substr(0, 8)+' phase '+phase
                +': verified '+accepted+'/'+q+' signatures carried by the peer vote')
        }
        // true = the carried QC is valid, false = it is not (S1' drops the vote
        // when enforced), undefined = nothing to check.
        return valid
    },
    qcNoteOwnVote: (h, round, hash) => {
        if (!consensus.qc.enabled) return true
        if (!Number.isInteger(h) || h < 0) return true
        if (typeof hash !== 'string' || hash.length === 0) return true

        try {
            const prev = voteState.load(VOTE_STATE_PATH)
            const verdict = voteState.decide(prev.record, { height: h, round: round, hash: hash })
            if (!verdict.allow) {
                consensus.qc.voteStateRefusals++
                // 'equivocation' means "a different candidate at this height",
                // which is the normal protocol behaviour, so it must never gate
                // the vote even in enforce mode.
                const enforceable = consensus.qc.enforce && verdict.reason !== 'equivocation'
                if (verdict.reason === 'stale-height')
                    // expected after a cache.rollback: S1' must reset the file
                    // explicitly, never infer a rollback from the record
                    logr.warn('QC-VOTE-STATE behind head at '+h+'/'+round
                        +' (recorded '+prev.record.height+'): vote state needs reset after a rollback'
                        + (enforceable ? ' (ENFORCED: vote refused)' : ' (shadow: vote still sent)'))
                else if (verdict.reason === 'equivocation') {
                    // the protocol votes on several candidates at one height,
                    // so this is the normal case, not a defect (doc §4.2)
                    if (consensus.qc.equivocationLoggedHeight !== h) {
                        consensus.qc.equivocationLoggedHeight = h
                        logr.info('QC-VOTE-STATE would refuse own vote at '+h+'/'+round
                            +'#'+hash.substr(0,8)+': another candidate at this height'
                            +' (shadow: vote still sent)')
                    }
                } else
                    logr.debug('QC-VOTE-STATE would refuse own vote at '+h+'/'+round+'#'
                        +hash.substr(0,8)+': '+verdict.reason
                        + (enforceable ? ' (ENFORCED)' : ' (shadow: vote still sent)'))
                return !enforceable
            }
            voteState.saveVerified(VOTE_STATE_PATH, { height: h, round: round, hash: hash })
            return true
        } catch (e) {
            consensus.qc.voteStateFailures++
            logr.error('QC-VOTE-STATE write failed: '+e.message+' (shadow: vote still sent)')
            return true
        }
    },
    qcCompare: (h, round, hash, productionCount, threshold, roundSigners) => {
        if (!consensus.qc.enabled) return null
        if (!Number.isInteger(h) || h < 0) return null
        if (typeof hash !== 'string' || hash.length === 0) return null

        consensus.qc.checked++
        // ledger is per-height: drop what we can never vote on again
        consensusQuorum.pruneLedger(consensus.qc.ledger, h - 2)
        // same bound for the retained signed votes used to build `justify`
        for (const key of Array.from(consensus.qc.qcVotes.keys())) {
            const kh = Number(key.split(':')[0])
            if (Number.isInteger(kh) && kh < h - 2) consensus.qc.qcVotes.delete(key)
        }

        const eligible = consensus.qcEligible(h)
        const unified = consensusQuorum.quorumSize(eligible.length)

        if (Number.isFinite(threshold) && threshold !== unified
        && consensus.qc.thresholdLoggedHeight !== h) {
            consensus.qc.thresholdLoggedHeight = h
            consensus.qc.thresholdMismatches++
            logr.warn('QC-THRESHOLD-DIVERGENCE height '+h+': production '+threshold
                +' vs unified '+unified+' (n='+eligible.length+')')
        }

        const cmp = consensusQuorum.compareDecision({
            productionCount: productionCount,
            threshold: threshold,
            ledger: consensus.qc.ledger,
            h: h,
            r: round,
            hash: hash,
            eligible: eligible
        })

        if (cmp.divergence) {
            consensus.qc.divergences++
            if (cmp.unsafe) consensus.qc.unsafe++
            if (cmp.late) consensus.qc.late++
            if (consensus.qc.divergenceLoggedHeight !== h) {
                consensus.qc.divergenceLoggedHeight = h
                const cause = consensus.qcDivergenceCause(h, round, hash, eligible, roundSigners)
                if (cause.phantom) consensus.qc.phantomVotes++
                if (cause.unobserved) consensus.qc.unobservedVotes++
                logr.warn('QC-DIVERGENCE height '+h+'#'+hash.substr(0,8)
                    +' phase '+round
                    +' production '+cmp.productionCount+'/'+cmp.threshold
                    +' vs ledger '+cmp.qcCount+'/'+cmp.quorum
                    +(cmp.unsafe ? ' (production would finalise without a QC)' : ' (QC reached, production late)')
                    +cause.text)
            }
        }

        if (consensus.qc.checked % 2000 === 0)
            logr.info('QC-SHADOW checked '+consensus.qc.checked
                +' divergences '+consensus.qc.divergences
                +' (unsafe '+consensus.qc.unsafe+', late '+consensus.qc.late+')'
                +' causes: phantom '+consensus.qc.phantomVotes
                +', unobserved '+consensus.qc.unobservedVotes
                +' threshold mismatches '+consensus.qc.thresholdMismatches
                +' equivocations '+consensus.qc.equivocations)

        return cmp
    },
    // Why production and the ledger disagree. This is the whole point of S0':
    // the counters are only useful if the cause is named, because the two
    // causes have opposite fixes.
    qcDivergenceCause: (h, round, hash, eligible, roundSigners) => {
        const names = Array.isArray(roundSigners) ? roundSigners : []
        if (names.length === 0) return { text: '', phantom: false, unobserved: false }

        const received = consensusQuorum.signersForHash(consensus.qc.ledger, h, round, hash)

        // counted by production but not eligible: an observer counts its own
        // vote locally even though it never broadcasts it
        const phantom = names.filter(n => eligible.indexOf(n) === -1)
        // eligible, but its vote never reached us: a local push with no message
        const unobserved = names.filter(n => eligible.indexOf(n) !== -1 && !received.has(n))

        const parts = []
        if (phantom.length) parts.push('counted but not eligible: ' + phantom.join(','))
        if (unobserved.length) parts.push('eligible votes never received: ' + unobserved.join(','))

        return {
            text: parts.length ? ' — ' + parts.join('; ') : '',
            phantom: phantom.length > 0,
            unobserved: unobserved.length > 0
        }
    },
    tryNextStepBusy: false,
    tryNextStepScheduled: false,
    tryNextStep: () => {
        if (consensus.finalizing || consensus.tryNextStepBusy) {
            // Coalesce the retry into ONE pending timer. Without this, every
            // re-entrant call inside a single pass schedules its own 100ms timer
            // (round -> endRound -> tryNextStep), so under a stall the number of
            // pending tryNextStep timers grows multiplicatively and floods the
            // event loop: the node spams "T<n> R0-.. R1-.." and its HTTP API
            // stops answering (seen on G5).
            if (!consensus.tryNextStepScheduled) {
                consensus.tryNextStepScheduled = true
                setTimeout(() => {
                    consensus.tryNextStepScheduled = false
                    consensus.tryNextStep()
                }, 100)
            }
            return
        }
        consensus.tryNextStepBusy = true
        try {
            let consensus_size = consensus.eligibleLeaders(chain.getLatestBlock()._id + 1).length
            // Smallest integer STRICTLY above 2/3 (floor+1), with the minimum
            // floor capped by the signers that exist: see blockQuorum().
            let threshold = consensusQuorum.blockQuorum(consensus_size, config.quorumMin)

            // S0' compares against the same threshold (the observer +1 hack was
            // a workaround for counting the observer's own non-broadcast vote;
            // after the endRound fix that vote is no longer counted, so the
            // penalty is removed — see doc §4.2).
            const qcThreshold = threshold

            // identify block collisions between blocks of same _id produced by:
            // 1. only one leader (double production)
            // 2. more than one leader (latency issues between leaders)
            // resolution: apply the earliest valid block, or in case of same timestamp the lowest hash
            // todo: add leader slashing for double production and other possible malicious behaviour
            let possBlocksById = {}
            if (consensus.possBlocks.length > 1) {
                for (let i = 0; i < consensus.possBlocks.length; i++) 
                    if (possBlocksById[consensus.possBlocks[i].block._id])
                        possBlocksById[consensus.possBlocks[i].block._id].push(consensus.possBlocks[i])
                    else
                        possBlocksById[consensus.possBlocks[i].block._id] = [consensus.possBlocks[i]]
            
                consensus.possBlocks.sort((a,b) => {
                // valid blocks with different _id must have a different timestamp
                    if (a.block.timestamp !== b.block.timestamp)
                        return a.block.timestamp - b.block.timestamp
                    else
                        return a.block.hash < b.block.hash ? -1 : 1
                })
            }

            // An elected leader must have precommitted the block (its own name is
            // in round 0, pushed by endRound()). A non-voting node (observer, or a
            // backup that is not in the current shuffle) has no name there and must
            // still finalise on the QC alone: requiring its own vote stalled every
            // non-leader node from following the chain (doc §2.5).
            const selfIsActive = consensus.isActive()
            const nextHeight = chain.getLatestBlock()._id + 1
            // Settle window used by the S1' COMMIT path (castVote). Reused here so
            // singleVote:false nodes do not apply whichever colliding candidate
            // happens to reach the local threshold first (G10/G11 fork class).
            const settleMs = (config.leaders + 1) * config.blockTime
            for (let i = 0; i < consensus.possBlocks.length; i++) {
                const possBlock = consensus.possBlocks[i]
                logr.cons('T'+Math.ceil(threshold)+' R0-'+(possBlock[0]?possBlock[0].length:'?')+' R1-'+(possBlock[1]?possBlock[1].length:'?'))
                // S0' shadow: same decision, computed by the ledger
                if (Number.isInteger(possBlock.block._id))
                    consensus.qcGuard('compare', () => {
                        const lastRound = possBlock[config.consensusRounds-1]
                        consensus.qcCompare(possBlock.block._id, config.consensusRounds-1,
                            possBlock.block.hash, lastRound.length, qcThreshold, lastRound)
                    })

                // Multiple valid candidates at the next height (slow leader +
                // backup, or equivocation). With singleVote OFF every node votes
                // on every candidate, so the first one to cross the LOCAL quorum
                // is arrival-order dependent: different nodes would finalise
                // different blocks. Wait for the round window to settle, then
                // apply only the deterministic best-ranked candidate. The
                // singleVote path already does this inside castVote().
                const h = possBlock.block._id
                if (!singleVoteAt(h) && Number.isInteger(h) && h === nextHeight
                && possBlocksById[h] && possBlocksById[h].length > 1) {
                    if (!consensus.heightSeen[h]) consensus.heightSeen[h] = Date.now()
                    if (Date.now() < consensus.heightSeen[h] + settleMs) {
                        consensus.scheduleCommitRetry(h)
                        logr.debug('view-change: finalization for ' + h + ' deferred until the round window settles')
                        continue
                    }
                    if (!consensus.isBestCandidate(possBlock.block)) {
                        logr.debug('view-change: not the best-ranked candidate at ' + h + ', skip finalize')
                        continue
                    }
                }

                // if 2/3+ of the final round and not already finalizing another block
                const selfPrecommitted = possBlock[0] && possBlock[0].indexOf(process.env.NODE_OWNER) !== -1
                if (possBlock[config.consensusRounds-1].length >= threshold 
            && !consensus.finalizing 
            && possBlock.block._id === chain.getLatestBlock()._id+1
            && (selfIsActive ? selfPrecommitted : true)) {
                // block becomes valid, we can move forward !
                    consensus.finalizing = true

                    // log which block got applied if collision exists
                    if (possBlocksById[possBlock.block._id] && possBlocksById[possBlock.block._id].length > 1) {
                        let collisions = []
                        let collisionBlocks = possBlocksById[possBlock.block._id]
                        for (let j = 0; j < collisionBlocks.length; j++)
                            collisions.push([collisionBlocks[j].block.miner, collisionBlocks[j].block.timestamp])
                        logr.info('Block collision detected at height '+possBlock.block._id+', the leaders are:',collisions)
                        logr.cons('Poss blocks',possBlocksById[possBlock.block._id])
                        events.emit('block-collision', 'warn', {
                            height: possBlock.block._id,
                            collisions: collisions,
                            winner: { miner: possBlock.block.miner, hash: possBlock.block.hash }
                        })
                        logr.info('Applying block '+possBlock.block._id+'#'+possBlock.block.hash.substr(0,4)+' by '+possBlock.block.miner+' with timestamp '+possBlock.block.timestamp)
                    } else
                        logr.cons('block '+possBlock.block._id+'#'+possBlock.block.hash.substr(0,4)+' got finalized')

                    chain.validateAndAddBlock(possBlock.block, false, function(err) {
                        try {
                            if (err) {
                                logr.error('Consensus block validation failed for '+possBlock.block._id+'#'+possBlock.block.hash.substr(0,8)+' by '+possBlock.block.miner, err)
                                cache.rollback()
                                dao.resetID()
                                daoMaster.resetID()
                                consensus.possBlocks = consensus.possBlocks.filter(pb => pb.block.hash !== possBlock.block.hash)
                                consensus.finalizing = false
                                return
                            }

                            // clean up old possible blocks
                            let newPossBlocks = []
                            for (let y = 0; y < consensus.possBlocks.length; y++) 
                                if (possBlock.block._id < consensus.possBlocks[y].block._id)
                                    newPossBlocks.push(consensus.possBlocks[y])
                    
                            consensus.possBlocks = newPossBlocks
                            consensus.finalizing = false
                            // drop view-change bookkeeping for finalised heights
                            for (const k of Object.keys(consensus.heightSeen))
                                if (Number(k) <= possBlock.block._id) delete consensus.heightSeen[k]
                            for (const k of Object.keys(consensus.commitRetry))
                                if (Number(k) <= possBlock.block._id) {
                                    clearTimeout(consensus.commitRetry[k])
                                    delete consensus.commitRetry[k]
                                }
                            // This node finalized the block with a valid COMMIT
                            // quorum: raise the rollback floor. Recovery-applied
                            // blocks never call this, so they remain reorg-able.
                            consensus.recordLocalFinalized(possBlock.block._id, possBlock.block.hash)
                            if (config.forceFinalize)
                                consensus.cancelForceFinalize()
                        } catch (e) {
                            logr.error('Unhandled error in validateAndAddBlock callback', e)
                            consensus.finalizing = false
                        }
                    })
                }
                // if 2/3+ of any previous round, we try to commit it again
                else for (let y = 0; y < config.consensusRounds-1; y++)
                    if (possBlock[y].length >= threshold)
                        consensus.round(y+1, possBlock.block) 
            }
        } finally {
            consensus.tryNextStepBusy = false
        }
    },
    round: (round, block, cb) => {
        // ignore for different block height
        if (block._id && block._id !== chain.getLatestBlock()._id+1) {
            if (cb) cb(-1)
            return
        }

        // or the already added block hash
        if (block.hash === chain.getLatestBlock().hash) {
            if (cb) cb(-1)
            return
        }

        if (round === 0) {
            // precommit stage

            // A malformed NEW_BLOCK can arrive with no hash; everything below
            // assumes one (block.hash.substr, possBlocks/validating keys). Refuse
            // it instead of throwing: an unhandled throw here crashed the node
            // and, through the P2P relay, took down half the network mid-drill.
            if (!block.hash || typeof block.hash !== 'string') {
                if (cb) cb(0)
                return
            }

            // skip whatever we already validated
            for (let i = 0; i < consensus.possBlocks.length; i++)
                if (consensus.possBlocks[i].block.hash === block.hash) {
                    if (cb) cb(1)
                    return
                }

            // or are currently validating
            if (consensus.validating.indexOf(block.hash) > -1) {
                if (cb) cb(0)
                return
            }

            if (Object.keys(block).length === 1 && block.hash) {
                if (cb) cb(0)
                return
            }
                
            consensus.validating.push(block.hash)

            // its a new possible block, set up the empty possible block
            let possBlock = {
                block:block
            }
            for (let r = 0; r < config.consensusRounds; r++)
                possBlock[r] = []

            // now we verify the block is valid
            logr.cons('New poss block '+block._id+'/'+block.miner+'/'+block.hash.substr(0,4))
            chain.isValidNewBlock(block, true, true, function(isValid) {
                consensus.validating.splice(consensus.validating.indexOf(possBlock.block.hash), 1)
                if (!isValid) {
                    if (block.hash && p2p && p2p.recordBlockFailure)
                        p2p.recordBlockFailure(block.hash)
                    logr.error('Received invalid new block from '+block.miner, block.hash)
                    if (cb) cb(-1)
                } else {
                    logr.cons('Precommitting block '+block._id+'#'+block.hash.substr(0,4))

                    // adding to possible blocks. Drop candidates for heights
                    // already on the canonical chain first — catch-up can advance
                    // the head without going through the commit-path cleanup.
                    consensus.pruneStaleCandidates()
                    // R29: size the queue from the SAME set the quorum counts
                    // over. `activeLeaders()` can collapse to one name at an
                    // epoch boundary, which shrank the capacity to 2 candidates
                    // and made the node drop honest proposals it needed for
                    // quorum. `eligibleLeaders()` keeps the configured width in
                    // the legacy mode too, so the bound is unchanged there.
                    if (consensus.possBlocks.length >= consensus.eligibleLeaders(block._id).length * 2)
                        logr.warn('possBlocks at capacity, not adding new block')
                    else {
                        consensus.possBlocks.push(possBlock)
                        // View-change: remember when the first candidate for this
                        // height appeared, so the commit can wait for the round
                        // window to settle (castVote COMMIT).
                        if (!consensus.heightSeen[block._id])
                            consensus.heightSeen[block._id] = Date.now()
                    }
                    if (config.forceFinalize)
                        consensus.scheduleForceFinalize()
                    // adding ourselves to precommit list
                    // now done inside endRound(), only when the vote is actually
                    // broadcast, so an observer never counts its own local vote
                    // (doc §4.2)

                    // processing queued messages for this block
                    for (let i = 0; i < consensus.queue.length; i++) {
                        const msg = consensus.queue[i]
                        if (!msg || !msg.d || !msg.d.b || !msg.d.b.hash) {
                            consensus.queue.splice(i, 1)
                            i--
                            continue
                        }
                        if (msg.d.b.hash === possBlock.block.hash) {
                            // logr.warn('From Queue: '+msg.d.b.hash)
                            consensus.remoteRoundConfirm(msg)
                            consensus.queue.splice(i, 1)
                            i--
                            continue
                        }
                        if (msg.d.ts + 2*config.blockTime < new Date().getTime()) {
                            consensus.queue.splice(i, 1)
                            i--
                        }
                    }

                    // and broadcasting the precommit to our peers
                    consensus.endRound(round, block)

                    if (cb) cb(1)
                }
            })
        } else
            // commit stage
            for (let b = 0; b < consensus.possBlocks.length; b++) 
                if (consensus.possBlocks[b].block.hash === block.hash) {
                    // own vote is recorded and broadcast by endRound(); if we are
                    // an observer we must not count it locally (doc §4.2)
                    consensus.endRound(round, block)
                    break
                }
    },
    // Deterministic best (lowest chain rank) known candidate at a height.
    // chain.compareBlockRank over chain.deriveBlockRank is a total order derived
    // from chain data, so every node picks the same winner for the same set.
    // M1: when `round` is given, compare only candidates of THAT view. A higher
    // round is the legitimate successor of a silent lower-round proposer and
    // must not be rejected because its (naturally later) timestamp ranks worse.
    isBestCandidate: (block, round) => {
        let best = null
        for (let i = 0; i < consensus.possBlocks.length; i++) {
            const b = consensus.possBlocks[i].block
            if (!b || b._id !== block._id) continue
            if (Number.isInteger(round) && chain.roundFor(b._id, b.miner) !== round) continue
            if (!best || chain.compareBlockRank(chain.deriveBlockRank(b), chain.deriveBlockRank(best)) < 0)
                best = b
        }
        return !best || best.hash === block.hash
    },
    // Lowest view with a known candidate at `height` (Infinity if none).
    lowestCandidateRound: (height) => {
        let min = Infinity
        for (let i = 0; i < consensus.possBlocks.length; i++) {
            const b = consensus.possBlocks[i] && consensus.possBlocks[i].block
            if (!b || b._id !== height) continue
            const r = chain.roundFor(height, b.miner)
            if (r < min) min = r
        }
        return min
    },
    // Best candidate at `height` that has reached the precommit quorum among the
    // candidates we know. M2: the HIGHEST round with a precommit QC wins (a later
    // view supersedes a silent earlier one); rank breaks ties inside that round.
    // Two honest nodes that have seen the same set pick the same hash, so their
    // COMMIT votes align.
    bestCommittableCandidate: (height, threshold) => {
        let best = null
        let bestRound = -1
        for (let i = 0; i < consensus.possBlocks.length; i++) {
            const pb = consensus.possBlocks[i]
            if (!pb || !pb.block || pb.block._id !== height) continue
            if (!pb[consensusQuorum.PRECOMMIT] || pb[consensusQuorum.PRECOMMIT].length < threshold) continue
            const r = chain.roundFor(height, pb.block.miner)
            if (!best || r > bestRound
            || (r === bestRound && chain.compareBlockRank(chain.deriveBlockRank(pb.block), chain.deriveBlockRank(best.block)) < 0)) {
                best = pb
                bestRound = r
            }
        }
        return best ? best.block : null
    },
    // One pending retry per height: re-runs the consensus step after the round
    // window has settled, so a commit deferred by castVote() is actually retried
    // (a deferred commit that is never retried would stall the height forever).
    scheduleCommitRetry: (h) => {
        if (consensus.commitRetry[h]) return
        const settleMs = (config.leaders + 1) * config.blockTime
        const anchor = consensus.heightSeen[h] || Date.now()
        const delay = Math.max(200, anchor + settleMs - Date.now() + 50)
        const t = setTimeout(() => {
            delete consensus.commitRetry[h]
            consensus.tryNextStep()
        }, delay)
        if (t.unref) t.unref()
        consensus.commitRetry[h] = t
    },
    // S1' "one candidate per round" gate: should this node cast its vote for
    // (round, block)?
    //   - PRECOMMIT: only the deterministic best-known candidate (monotone — a
    //     strictly better candidate arriving later is allowed too, since
    //     precommits are not the safety-critical phase).
    //   - COMMIT: at most ONE hash per height (INV-1, the safety phase) and only
    //     for the best candidate that reached the precommit quorum, so every
    //     honest node commits the same hash and two blocks cannot both finalise.
    castVote: (round, block) => {
        const h = Number.isInteger(block._id) ? block._id : -1
        if (round === consensusQuorum.PRECOMMIT) {
            // View-change: precommit the candidate for ITS round (the proposer's
            // ladder position). A node may precommit a higher round's block even
            // when a lower-round one exists — that is the round change, and it is
            // what un-freezes a silent/slow leader. INV-1 is per
            // (height, round, phase), enforced by the ledger.
            //
            // Rank-determinism: an honest node precommits only the best-ranked
            // candidate it knows, so when two blocks collide at a height (an
            // equivocation, or a latency collision) all honest nodes precommit
            // the SAME one and a single precommit QC forms — instead of splitting
            // and stalling (G7). A producer always precommits its own block, so it
            // can never be blocked by a better-ranked candidate it did not see.
            const mine = block.miner === process.env.NODE_OWNER
            const vr = chain.roundFor(h, block.miner)
            // M1: a candidate from a HIGHER view than any known candidate is the
            // legitimate handover when lower-round proposers were silent. Ranking
            // it against those lower rounds by timestamp always favours the stale
            // candidate, split the precommit quorum and stalled the height.
            const minRound = consensus.lowestCandidateRound(h)
            const handover = Number.isFinite(minRound) && vr > minRound
            if (!mine && !handover && !consensus.isBestCandidate(block, vr)) {
                logr.debug('view-change: precommit skipped at ' + h + ' (not the best known in round ' + vr + ')')
                return false
            }
            // QC-justified unlock (R3b): our local lock lives in the OWN ledger.
            // It may move to a different hash only when the PEER tally shows a
            // valid precommit quorum for the NEW hash in a round strictly later
            // than the locked round. A quorum for the hash we are locked on is
            // a reason to STAY, never to switch to another candidate.
            let justified = false
            const lock = consensus.ownVoteLedger.locks.get(h)
            if (lock && lock.hash !== block.hash && vr > (lock.round || 0))
                justified = consensusQuorum.justifiesUnlock(
                    consensus.peerVoteLedger, h, block.hash, lock.round || 0,
                    consensus.eligibleLeaders(h), lock.hash)
            const rec = consensusQuorum.recordVote(consensus.ownVoteLedger, {
                h: h, r: consensusQuorum.PRECOMMIT, hash: block.hash,
                signer: process.env.NODE_OWNER, round: vr, justified: justified
            })
            if (!rec.accepted) {
                logr.debug('view-change: precommit refused at ' + h + '#' + vr + ' (' + rec.reason + ')')
                return false
            }
            return true
        }
        // View-change: when a height has more than one candidate, a lower-round
        // (better-ranked) one can still arrive. Committing before the round
        // window settles locks this node onto a candidate the rest of the network
        // may reject, and INV-1 makes the commit irreversible — that is the
        // permanent split behind the G10 halt. Wait for the ladder window, then
        // commit the deterministic best.
        let contenders = 0
        for (let i = 0; i < consensus.possBlocks.length; i++)
            if (consensus.possBlocks[i] && consensus.possBlocks[i].block
            && consensus.possBlocks[i].block._id === h) contenders++
        if (contenders > 1) {
            const settleMs = (config.leaders + 1) * config.blockTime
            const anchor = consensus.heightSeen[h] || Date.now()
            if (Date.now() < anchor + settleMs) {
                consensus.scheduleCommitRetry(h)
                logr.debug('view-change: commit for ' + h + ' deferred until the rounds settle')
                return false
            }
        }
        // M2: a node may only COMMIT what it PRECOMMITTED. The ledger keeps one
        // lock per height; following a different best-ranked hash here is what
        // let two nodes commit two blocks at the same height (G10/G11).
        const locked = consensusQuorum.lockedOn(consensus.ownVoteLedger, h)
        if (!locked || locked !== block.hash) {
            logr.debug('view-change: commit skipped at ' + h + ' (not our precommit)')
            return false
        }
        // COMMIT stays single per HEIGHT (the safety phase): at most one hash, for
        // the best candidate that reached the precommit quorum.
        const threshold = consensusQuorum.blockQuorum(
            consensus.eligibleLeaders(h).length, config.quorumMin)
        const best = consensus.bestCommittableCandidate(h, threshold)
        if (!best || best.hash !== block.hash) {
            logr.debug('one-candidate: not the best committable at ' + h + ', skip commit')
            return false
        }
        const rec = consensusQuorum.recordVote(consensus.ownVoteLedger, {
            h: h, r: consensusQuorum.COMMIT, hash: block.hash, signer: process.env.NODE_OWNER, round: 0
        })
        try {
            const pruneBelow = chain.getLatestBlock()._id - config.leaders * 3
            consensusQuorum.pruneLedger(consensus.ownVoteLedger, pruneBelow)
            // The peer tally grows faster than our own votes (one set per active
            // signer per height); prune it on the same schedule.
            consensusQuorum.pruneLedger(consensus.peerVoteLedger, pruneBelow)
        } catch (e) { /* head not ready */ }
        if (!rec.accepted) {
            logr.debug('one-candidate: refusing second commit at ' + h + ' (' + rec.reason + ')')
            return false
        }
        return true
    },
    endRound: (round, block) => {
        // S1' "one candidate per round": only an active (voting) node is gated;
        // observers just follow. See castVote().
        const svH = Number.isInteger(block && block._id) ? block._id : (chain.getLatestBlock()._id + 1)
        if (singleVoteAt(svH) && consensus.isActive() && !consensus.castVote(round, block)) {
            consensus.tryNextStep()
            return
        }
        // A vote is only real if it is broadcast (or, for ourselves, at least
        // added to the tally as if it had been received). The old code added the
        // node's own name in several places without always broadcasting it,
        // which made the quorum partly local: see doc §4.2.
        if (consensus.isActive()) {
            // find the possBlock entry for this hash and record our own vote
            for (let i = 0; i < consensus.possBlocks.length; i++)
                if (consensus.possBlocks[i].block.hash === block.hash
                && consensus.possBlocks[i][round].indexOf(process.env.NODE_OWNER) === -1)
                    consensus.possBlocks[i][round].push(process.env.NODE_OWNER)

            // signing and broadcast to our peers
            // only if we are an active leader
            let onlyBlockHash = {
                hash: block.hash
            }
            if (block.miner === process.env.NODE_OWNER && round === 0)
                onlyBlockHash = block

            // S0' shadow: persist the vote BEFORE it leaves the process (§2.7)
            // and record it in the ledger. Only votes we actually broadcast.
            const qcH = consensus.qc.enabled ? consensus.qcHeightOf(block) : -1
            let ownVoteAllowed = true
            consensus.qcGuard('own-vote', () => {
                ownVoteAllowed = consensus.qcNoteOwnVote(qcH, round, block.hash)
                consensus.qcObserve(qcH, round, block.hash, process.env.NODE_OWNER)
            })
            if (!ownVoteAllowed) {
                logr.warn('S1\' enforcement: refusing to broadcast vote for '
                    + block._id + '#' + (block.hash || '').substr(0, 8) + ' (vote state)')
                return
            }

            // QC on the wire (doc §2.5): send the explicit height, and on the
            // commit vote attach the round-0 QC as a verifiable `justify`.
            // `h` is sent even with QC_SHADOW off: it is part of the transferable
            // fork proof (NODE_STATUS.headVoteProof) and old nodes simply treat
            // the extra signed field as opaque, so this is wire-compatible.
            // `vr` carries the consensus view round number for this block/candidate.
            const voteHeight = Number.isInteger(block._id) ? block._id : qcH
            const viewRound = chain.roundFor
                ? chain.roundFor(voteHeight, block.miner)
                : 0
            let msgD = {
                r: round, b: onlyBlockHash, ts: new Date().getTime(),
                h: voteHeight,
                vr: Number.isInteger(viewRound) ? viewRound : 0
            }
            if (consensus.qc.enabled) {
                msgD.h = qcH
                if (round === consensusQuorum.COMMIT) {
                    const justify = consensus.qcBuildJustify(qcH, consensusQuorum.PRECOMMIT, block.hash)
                    if (justify) msgD.justify = justify
                }
            }
            let signed = consensus.signMessage({ t: 6, d: msgD })
            if (consensus.qc.enabled && round === consensusQuorum.PRECOMMIT)
                consensus.qcGuard('remember-own', () => {
                    consensus.qcRememberVote(qcH, round, block.hash, process.env.NODE_OWNER, signed)
                })
            p2p.broadcast(signed)
            // Transferable fork proof: keep our own signed COMMIT regardless of
            // QC_SHADOW, so peers can verify the block we actually finalized.
            if (round === consensusQuorum.COMMIT)
                consensus.rememberVoteProof(block._id, round, block.hash, signed)
        }

        // try to move to next consensus step
        consensus.tryNextStep()
    },
    remoteRoundConfirm: (message) => {
        let block = message.d.b
        let round = message.d.r
        let leader = message.s.n

        // Validate round as integer within configured consensus range
        if (typeof round !== 'number' || round !== Math.floor(round) || round < 0 || round >= config.consensusRounds)
            return
        
        for (let i = 0; i < consensus.possBlocks.length; i++) 
            if (block.hash === consensus.possBlocks[i].block.hash) {
                const poss = consensus.possBlocks[i]
                const qcH = Number.isInteger(message.d.h) ? message.d.h
                    : (Number.isInteger(poss.block._id) ? poss.block._id : -1)
                // d.vr is the candidate view round; fall back to the candidate's
                // deterministic round for old peers that don't send it.
                const vr = Number.isInteger(message.d.vr) ? message.d.vr
                    : (Number.isInteger(qcH) && qcH > 0 ? chain.roundFor(qcH, poss.block.miner) : 0)
                // S0' shadow: count the remote vote before the duplicate early-exit
                consensus.qcGuard('remote-vote', () => {
                    consensus.qcObserve(qcH, round, block.hash, leader)
                })
                // Peer tally (R3b): collected network/peer votes feed QC counts
                // and view-change justification at >=14000000. They go ONLY to
                // the lock-free peer ledger: a peer vote must never create, move
                // or clear this node's local lock in the own-vote ledger.
                if (singleVoteAt(qcH)) {
                    const voteRound = round === consensusQuorum.PRECOMMIT ? vr : 0
                    consensusQuorum.recordVote(consensus.peerVoteLedger, {
                        h: qcH, r: round, hash: block.hash, signer: leader, round: voteRound
                    })
                }
                // QC on the wire (doc §2.5): a commit vote may carry the round-0
                // QC as `justify`; verify it and retain the signed vote.
                let remoteJustifyOk = true
                consensus.qcGuard('remote-justify', () => {
                    if (round === consensusQuorum.COMMIT && Array.isArray(message.d.justify))
                        remoteJustifyOk = consensus.qcVerifyJustify(qcH, consensusQuorum.PRECOMMIT, block.hash, message.d.justify) !== false
                    // only round-0 votes are needed to build a `justify`
                    if (round === consensusQuorum.PRECOMMIT)
                        consensus.qcRememberVote(qcH, round, block.hash, leader, message)
                })
                // Fork proof is production data, not observability: retain the
                // signed COMMIT even when QC_SHADOW is off. Old peers without d.h
                // are indexed by the possBlock height, which is the same value.
                if (round === consensusQuorum.COMMIT)
                    consensus.rememberVoteProof(Number.isInteger(message.d.h) ? message.d.h : qcH,
                        round, block.hash, message)
                if (consensus.qc.enforce && !remoteJustifyOk) {
                    logr.warn('S1\' enforcement: dropping commit vote for '
                        + block._id + '#' + (block.hash || '').substr(0, 8) + ' (invalid justify)')
                    break
                }

                if (!poss[round] || poss[round].indexOf(leader) !== -1)
                    break
                
                // Add the leader only to the round they actually confirmed
                if (poss[round])
                    poss[round].push(leader)
                
                consensus.tryNextStep()
                break
            }       
    },
    signMessage: (message) => {
        let sigVersion = config.consensusSigVersion || 1
        let serialized
        if (sigVersion === 2)
            serialized = JSON.stringify(Object.keys(message).sort().reduce((o, k) => { o[k] = message[k]; return o }, {}))
        else
            serialized = JSON.stringify(message)
        let hash = crypto.createHash('sha256').update(serialized).digest('hex')
        let signature = secp256k1.ecdsaSign(Buffer.from(hash, 'hex'), bs58.decode(process.env.NODE_OWNER_PRIV))
        signature = bs58.encode(signature.signature)
        message.s = {
            n: process.env.NODE_OWNER,
            s: signature,
            v: sigVersion
        }
        return message
    },
    findPossBlockByHash: (hash) => {
        if (!hash) return null
        for (let i = 0; i < consensus.possBlocks.length; i++)
            if (consensus.possBlocks[i].block.hash === hash)
                return consensus.possBlocks[i]
        return null
    },
    ffBlockOf: (height, hash) => {
        const pb = consensus.findPossBlockByHash(hash)
        if (pb && pb.block._id === height) return pb.block
        const props = consensus.ffProposals && consensus.ffProposals.proposals
        if (props && props[hash] && props[hash].block._id === height) return props[hash].block
        return null
    },
    // true iff hashA has a strictly better (lower) chain rank than hashB at this
    // height. Enforces monotone force-finalize votes (doc §5.5.3): a node may
    // only move its FF vote towards a better candidate, never away, which stops
    // the "each node votes for its own local winner" oscillation.
    ffBetter: (height, hashA, hashB) => {
        if (!hashA || !hashB || hashA === hashB) return false
        const a = consensus.ffBlockOf(height, hashA)
        const b = consensus.ffBlockOf(height, hashB)
        if (!a || !b) return false
        return chain.compareBlockRank(chain.deriveBlockRank(a), chain.deriveBlockRank(b)) < 0
    },
    requestForceFinalizeBlocks: (height, hashes) => {
        if (!p2p || !p2p.broadcast || !Array.isArray(hashes) || hashes.length === 0) return
        // R25: at most one fetch per (height, hash) per window.
        //
        // R23 moved this call out of the `if (!hash)` branch so it runs on EVERY
        // received proposal. In a star topology the hub receives the same
        // proposal from every miner within the same millisecond, so N identical
        // calls fired at once (measured: three identical `FF_FETCH [fe0e4186]`
        // at 12:38:55.168). The resulting t:8 storm tripped the per-socket rate
        // limiter — 137k "rate limit exceeded" lines and 23 socket closes in
        // five minutes — and closing a socket makes the peer reconnect and
        // re-broadcast, which amplified the storm further.
        //
        // A short window collapses the duplicates WITHOUT losing a genuinely new
        // candidate: a different hash arriving later still fetches immediately.
        const now = Date.now()
        if (!consensus._ffFetchAt) consensus._ffFetchAt = {}
        // Prune expired entries so the map stays bounded on a long-running node:
        // without this it grows by one entry per fetched candidate forever.
        for (const k in consensus._ffFetchAt)
            if (now - consensus._ffFetchAt[k] >= 1000) delete consensus._ffFetchAt[k]
        // Dedupe and cap: a runaway list (hundreds of stale hashes accumulated
        // while the chain was halted) must not turn into a fetch storm. Only a
        // handful of candidates can ever matter at one height (one per leader).
        //
        // The window is keyed on height+hash, NOT on height alone. Keying on the
        // height would suppress a request for a genuinely DIFFERENT candidate
        // that shows up inside the same second, which is exactly the case this
        // function exists for (two producers at one height).
        const maxCandidates = Math.max((config.leaders || 5) * 2, 1)
        const seen = {}
        const missing = []
        for (const h of hashes) {
            if (typeof h !== 'string' || seen[h]) continue
            seen[h] = true
            // A candidate already known through ffProposals does not need a
            // fetch; treating it as missing created a request storm while the
            // node could serve it locally.
            if (consensus.ffBlockOf && consensus.ffBlockOf(height, h)) continue
            if (consensus.findPossBlockByHash(h)) continue
            if (consensus._ffFetchAt[height + ':' + h]) continue
            missing.push(h)
            if (missing.length >= maxCandidates) break
        }
        if (missing.length === 0) return
        for (const h of missing) consensus._ffFetchAt[height + ':' + h] = now
        logr.cons('FF_FETCH requesting ' + missing.length + ' candidate block(s) for height ' + height
            + ' [' + missing.map(h => String(h).substr(0, 8)).join(',') + ']')
        p2p.broadcast({ t: 8, d: { height, hashes: missing } })
    },
    handleForceFinalizeProposal: (message) => {
        if (!consensus.ffProposals) return
        const sender = message.s && message.s.n
        // Diagnostics at `cons` level: a dropped FF vote was previously invisible
        // at the drill log level, which made a lost quorum look like a network
        // problem. Each guard says exactly why the vote did not count.
        if (!sender || !consensus.getActiveLeaderKey(sender)) {
            logr.cons('FF drop ' + sender + ': no active key')
            return
        }
        // R29: the vote guard must accept votes from the SAME set the quorum is
        // counted over, which is `eligibleLeaders()` — not `activeLeaders()`.
        //
        // `_getQuorumThreshold()` divides by `eligibleLeaders()`, but this guard
        // filtered on `activeLeaders()`. Under `quorumEligibility = 'lastTurn'`
        // the two differ at an epoch boundary: `activeLeaders()` is derived from
        // the recent blocks, and right after the master left the rotation those
        // are all master blocks, so it returned only the scheduled leader (1)
        // while the threshold was computed over the canonical set (5, q=4).
        // A round then demanded 4 votes and discarded every one of them that did
        // not come from that single node: `FF drop miner3: not in actives
        // [miner2]` in a loop, chain frozen at height 60.
        //
        // Reproduced on the 2026-12-09 local run and confirmed pre-existing by
        // stashing this branch's changes and observing the identical stall.
        //
        // Using eligibleLeaders() unconditionally is safe for the legacy mode
        // too: under `quorumEligibility !== 'lastTurn'` that function returns
        // `activeLeaders()` unchanged, so the historical behaviour is preserved
        // by construction rather than by a duplicated branch.
        const voterSet = consensus.eligibleLeaders(message.d.height)
        if (voterSet.indexOf(sender) === -1) {
            logr.cons('FF drop ' + sender + ': not in eligible [' + voterSet.join(',') + ']')
            return
        }
        if (message.d.height !== consensus.ffProposals.height) {
            logr.cons('FF drop ' + sender + ': height ' + message.d.height + ' != ' + consensus.ffProposals.height)
            return
        }

        // Determine which hash this sender is voting for
        let hash = message.d.hash
        const senderHashes = Array.isArray(message.d.hashes) ? message.d.hashes : []
        // R23: fetch the candidates we are missing on EVERY proposal, not only
        // when we have none of them.
        //
        // This used to live inside `if (!hash)`, so a node that already held one
        // of the sender's candidates never asked for the rest. Two producers at
        // one height then split the fleet permanently: miner1/miner2 voted their
        // local 17a0855b while miner3/4/5 voted fb66e39f, 2-vs-3, and neither
        // side could ever reach the 4/5 quorum. Every retry reproduced the exact
        // same split because nobody ever learned about the other candidate —
        // FF_FETCH stayed at 0 for the whole round.
        //
        // requestForceFinalizeBlocks() is already idempotent (dedupe by hash,
        // capped at maxCandidates) and only gossips, it never votes.
        if (senderHashes.length > 0 && p2p && p2p.broadcast)
            consensus.requestForceFinalizeBlocks(message.d.height, senderHashes)
        if (!hash && senderHashes.length > 0) {
            // Pick best local match from the sender's candidate list
            const local = consensus.possBlocks.filter(pb =>
                pb.block._id === message.d.height
                && senderHashes.indexOf(pb.block.hash) !== -1
            )
            local.sort((a, b) => chain.compareBlockRank(chain.deriveBlockRank(a.block), chain.deriveBlockRank(b.block)))
            hash = local[0] && local[0].block.hash
        }
        if (!hash) return

        // Only accept votes for blocks we actually have locally
        if (!consensus.ffProposals.proposals[hash])
            for (let i = 0; i < consensus.possBlocks.length; i++) {
                const pb = consensus.possBlocks[i]
                if (pb.block.hash === hash && pb.block._id === message.d.height) {
                    consensus.ffProposals.proposals[hash] = pb
                    break
                }
            }
        
        if (!consensus.ffProposals.proposals[hash]) {
            // R25: this node is voting for a block we do not hold. Ask for THAT
            // hash before dropping the vote.
            //
            // Dropping it silently was only survivable because the t:7 echo loop
            // (before the echo fix) kept re-delivering every proposal to every
            // node until the candidate arrived by brute force. With the echo
            // suppressed, a split vote stays split forever: during G12 the hub
            // held miner4's 125#257549d6 while miner1/2/3/5 voted b4a5085c, the
            // hub logged "FF drop: no local block for b4a5085c" and never asked
            // for it, and the chain froze at 125 in both runs.
            //
            // The sender demonstrably has this block (it is voting for it), so a
            // targeted FF_FETCH is the reliable way to close the gap. It is
            // rate-limited per hash, so repeating the drop costs nothing.
            if (p2p && p2p.broadcast)
                consensus.requestForceFinalizeBlocks(message.d.height, [hash])
            logr.cons('FF drop ' + sender + ': no local block for ' + (hash || '').substr(0, 8))
            return
        }

        // Monotone votes (doc §5.5.3): a peer may only move its FF vote towards a
        // strictly better rank, never away. Ignore a re-vote for a worse block.
        const prevVote = consensus.ffProposals.respondents[sender]
        if (prevVote && prevVote !== hash && !consensus.ffBetter(message.d.height, hash, prevVote)) {
            consensus.ffMonotoneRejects++
            logr.cons('FF ignoring non-monotone re-vote from ' + sender + ' at height ' + message.d.height)
            return
        }

        // Track this respondent, and refresh the timestamp even on a repeated
        // vote: the halt breaker counts only recent votes, so that the stale
        // votes of nodes that have since gone down age out.
        if (consensus.ffProposals.respondents[sender] !== hash) {
            consensus.ffProposals.respondents[sender] = hash
            logr.cons('FF respondent: ' + sender + ' for ' + message.d.height + '#' + hash.substr(0, 8))
        }
        if (!consensus.ffProposals.respondentTs) consensus.ffProposals.respondentTs = {}
        consensus.ffProposals.respondentTs[sender] = Date.now()

        // Re-broadcast the proposal to accelerate convergence
        if (p2p && p2p.broadcastNotSent)
            p2p.broadcastNotSent(message)
    },
    cancelForceFinalize: (safe) => {
        // don't null ffProposals if a resolve is in-flight — let it complete
        if (safe && consensus.finalizing) return
        clearTimeout(consensus.forceFinalizeTimeout)
        consensus.forceFinalizeTimeout = null
        if (consensus.ffResolveTimeout) {
            clearTimeout(consensus.ffResolveTimeout)
            consensus.ffResolveTimeout = null
        }
        if (!safe) consensus.ffProposals = null
        consensus.cancelHaltBreaker()
    },
    cancelHaltBreaker: () => {
        clearTimeout(consensus.haltBreakerTimeout)
        consensus.haltBreakerTimeout = null
        clearTimeout(consensus.haltBreakerRetry)
        consensus.haltBreakerRetry = null
        consensus.haltBreakerRetryHeight = null
    },
    // Retry the breaker when it could not fire yet (not enough respondents, or a
    // split vote). There must be AT MOST ONE such retry chain: every attempt
    // re-arms itself, so an untracked timer per call multiplies without bound.
    // On a stalled chain (every drill that halts the leaders) that leak spawned
    // thousands of concurrent chains, each logging every 5 s until the node hit
    // the V8 heap limit — the real cause of miner3's OOM.
    scheduleHaltBreakerRetry: (height) => {
        if (height !== chain.getLatestBlock()._id + 1) return
        if (consensus.haltBreakerRetry && consensus.haltBreakerRetryHeight === height) return
        clearTimeout(consensus.haltBreakerRetry)
        consensus.haltBreakerRetryHeight = height
        consensus.haltBreakerRetry = setTimeout(() => {
            consensus.haltBreakerRetry = null
            consensus.haltBreakerRetryHeight = null
            consensus.runHaltBreaker(height)
        }, 5000)
        if (consensus.haltBreakerRetry.unref)
            consensus.haltBreakerRetry.unref()
    },
    scheduleHaltBreaker: () => {
        if (!haltBreakerEnabled()) return
        const latestBlock = chain.getLatestBlock()
        const expectedHeight = latestBlock._id + 1
        if (consensus.haltBreakerTimeout) return
        const hasCandidate = consensus.possBlocks.some(pb => pb.block._id === expectedHeight)
        if (!hasCandidate) return
        const delay = config.haltBreakerMs || 21000
        logr.debug('Halt breaker armed in ' + delay + 'ms for height ' + expectedHeight)
        consensus.haltBreakerTimeout = setTimeout(() => {
            consensus.runHaltBreaker(expectedHeight)
        }, delay)
        if (consensus.haltBreakerTimeout.unref)
            consensus.haltBreakerTimeout.unref()
    },
    // R45: COMMIT votes are the non-movable finality evidence. Force-finalize
    // respondents are intentionally NOT used as safety proof here: a t:7 vote
    // may move to a better-ranked candidate, so it cannot prove that a
    // competing block will never gather a quorum. Evidence is de-duplicated by
    // eligible signer and accepts signed proofs, possBlock COMMIT tallies and
    // both vote ledgers.
    _commitEvidenceAt: (height, eligible) => {
        const evidence = new Map()
        const eligibleSet = new Set(Array.isArray(eligible) ? eligible : [])
        if (eligibleSet.size === 0) return evidence
        const add = (hash, signer) => {
            if (typeof hash !== 'string' || !hash) return
            if (typeof signer !== 'string' || !signer || !eligibleSet.has(signer)) return
            let set = evidence.get(hash)
            if (!set) {
                set = new Set()
                evidence.set(hash, set)
            }
            set.add(signer)
        }
        const proofsAtHeight = consensus.voteProofs && consensus.voteProofs.get(height)
        if (proofsAtHeight)
            for (const [hash, bySigner] of proofsAtHeight) {
                if (!bySigner) continue
                const signers = bySigner instanceof Map
                    ? Array.from(bySigner.keys())
                    : Array.isArray(bySigner)
                        ? bySigner.map(e => (e && e.s && e.s.n) || e)
                        : []
                for (const signer of signers) add(hash, signer)
            }

        for (const pb of consensus.possBlocks || []) {
            if (!pb || !pb.block || pb.block._id !== height) continue
            const commits = pb[consensusQuorum.COMMIT]
            if (!Array.isArray(commits)) continue
            for (const signer of commits) add(pb.block.hash, signer)
        }
        const addLedger = (ledger) => {
            if (!ledger || !ledger.votes || typeof ledger.votes.keys !== 'function') return
            for (const key of ledger.votes.keys()) {
                const parts = String(key).split(':')
                if (parts.length !== 3 || Number(parts[0]) !== height
                || Number(parts[2]) !== consensusQuorum.COMMIT) continue
                const byHash = ledger.votes.get(key)
                if (!byHash) continue
                for (const [hash, signers] of byHash)
                    for (const signer of signers) add(hash, signer)
            }
        }
        addLedger(consensus.ownVoteLedger)
        addLedger(consensus.peerVoteLedger)
        return evidence
    },
    _commitConflictsAt: (height, winnerHash, eligible) => {
        const conflicts = []
        const evidence = consensus._commitEvidenceAt(height, eligible)
        for (const [hash, signers] of evidence)
            if (hash !== winnerHash && signers.size > 0)
                conflicts.push({ hash: hash, signers: Array.from(signers) })
        return conflicts
    },
    runHaltBreaker: (height) => {
        consensus.haltBreakerTimeout = null
        if (!haltBreakerEnabled()) return
        if (consensus.finalizing) return
        if (height !== chain.getLatestBlock()._id + 1) return

        const eligible = consensus.eligibleLeaders(height)
        const candidates = consensus.usableCandidates(height)
        if (candidates.length === 0) {
            logr.warn('Halt breaker has no candidates for height ' + height)
            return
        }

        candidates.sort((a, b) => chain.compareBlockRank(chain.deriveBlockRank(a.block), chain.deriveBlockRank(b.block)))

        // Unanimity of the REMAINING leaders (plan §6.3.1): every node that is
        // actually reachable must sign the same candidate. A leader that cannot
        // be reached is, by definition, not represented in the chain yet, so
        // waiting for it would freeze the chain forever on a same-round double
        // death — which is exactly the case the breaker exists for.
        //
        // R45: do not use movable force-finalize respondents to decide finality.
        // The winner must carry a quorum of non-movable COMMIT votes over the
        // eligible set, and no conflicting COMMIT evidence may exist at this
        // height. This prevents a 3/5 breaker finality from overlapping a 4/5
        // COMMIT quorum on another block.
        const now = Date.now()
        const ownName = process.env.NODE_OWNER

        // Re-broadcast the proposal on every attempt so leaders that have just
        // come back (re)vote and refresh their timestamp. Without this the
        // breaker only ever saw the stale votes of the nodes alive *before* the
        // halt and could never reach unanimity — the full-halt resume never
        // worked.
        if (chain.schedule && chain.schedule.shuffle && consensus.getActiveLeaderKey(ownName) && p2p && p2p.broadcast) {
            if (!consensus.ffProposals)
                consensus.ffProposals = { height: height, proposals: {}, respondents: {}, respondentTs: {} }
            consensus.ffProposals.height = height
            candidates.forEach(c => { consensus.ffProposals.proposals[c.block.hash] = c })
            if (!consensus.ffProposals.respondentTs) consensus.ffProposals.respondentTs = {}
            consensus.ffProposals.respondents[ownName] = candidates[0].block.hash
            consensus.ffProposals.respondentTs[ownName] = now
            p2p.broadcast(consensus.signMessage({
                t: 7,
                d: { height: height, hashes: candidates.map(c => c.block.hash), timestamp: candidates[0].block.timestamp }
            }))
        }

        const winner = candidates[0]
        const quorum = consensusQuorum.blockQuorum(eligible.length, config.quorumMin)
        const evidence = consensus._commitEvidenceAt(height, eligible)
        const support = evidence.get(winner.block.hash) || new Set()
        const conflicts = consensus._commitConflictsAt(height, winner.block.hash, eligible)
        const localConflict = consensus._localFinalizedHeight === height
            && consensus._localFinalizedHash
            && consensus._localFinalizedHash !== winner.block.hash
        const missing = eligible.filter(n => !support.has(n))
        if (conflicts.length > 0 || localConflict) {
            logr.warn('Halt breaker cannot fire for height ' + height
                + ': conflicting COMMIT evidence '
                + (localConflict ? 'local finality ' + consensus._localFinalizedHash : '')
                + (conflicts.length ? ' ' + conflicts.map(c => c.hash.substr(0, 8)).join(',') : ''))
            consensus.scheduleHaltBreakerRetry(height)
            return
        }
        if (support.size < quorum) {
            logr.warn('Halt breaker cannot fire for height ' + height + ': non-movable COMMIT support '
                + support.size + '/' + eligible.length
                + ' (need quorum ' + quorum + ', no 3/5 fallback)'
                + (missing.length ? ' (missing ' + missing.join(',') + ')' : ''))
            // Re-arm: the missing nodes may still show up. One tracked chain only.
            consensus.scheduleHaltBreakerRetry(height)
            return
        }

        const signers = Array.from(support)
        logr.warn('Halt breaker firing for height ' + height + '#' + winner.block.hash.substr(0, 8)
            + ' with non-movable COMMIT quorum ' + signers.length + '/' + eligible.length
            + ' (' + signers.join(',') + (missing.length ? '; missing ' + missing.join(',') : '') + ')')
        events.emit('halt-breaker-fired', 'warn', {
            height: height, hash: winner.block.hash, miner: winner.block.miner,
            respondents: signers, eligible: eligible.length, missing: missing
        })
        consensus._applyForceFinalize(height, winner, 0)
    },
    scheduleForceFinalize: () => {
        const latestBlock = chain.getLatestBlock()
        const expectedHeight = latestBlock._id + 1
        // skip if timer already set for this height (don't reset = don't delay)
        if (consensus.forceFinalizeTimeout || consensus.finalizing) return
        const hasCandidate = consensus.possBlocks.some(pb => pb.block._id === expectedHeight)
        if (!hasCandidate) return

        const fromNow = Math.max(1000,
            latestBlock.timestamp + config.blockTime * (config.leaders + config.consensusRounds + 2) - Date.now()
        )

        if (fromNow > 86400000) {
            logr.warn('Force finalize scheduled too far in the future (' + fromNow + 'ms) for height ' + expectedHeight + ', skipping')
            return
        }

        logr.debug('Force finalize scheduled in ' + fromNow + 'ms for height ' + expectedHeight)

        consensus.forceFinalizeTimeout = setTimeout(() => {
            consensus._forceFinalize(expectedHeight)
        }, fromNow)

        if (consensus.forceFinalizeTimeout.unref)
            consensus.forceFinalizeTimeout.unref()

        consensus.scheduleHaltBreaker()
    },
    _getQuorumThreshold: () => {
        const activeCount = Math.max(1, consensus.eligibleLeaders(chain.getLatestBlock()._id + 1).length)
        // Force-finalize uses the SAME quorum as block consensus — it is a
        // liveness backstop, not a cheaper consensus. Two things were wrong
        // with the previous formula
        //   min(ceil(config.leaders*2/3), max(ceil(activeCount*2/3), 3)):
        //  * the `max(..., 3)` was unreachable on a 1- or 2-node network, so
        //    force-finalize could never fire there (it needs 3 votes from 1 node);
        //  * `min(config.leaders*2/3, ...)` capped it by the CONFIGURED leader
        //    count, while activeLeaders() can return up to 2*config.leaders
        //    names: at n=6 it gave 4 (=exactly 2n/3, unsafe) where block
        //    consensus already required 5.
        const threshold = consensusQuorum.blockQuorum(activeCount, config.quorumMin)

        // S0' shadow: only observe. The legacy formula is kept in
        // consensusQuorum.legacyForceFinalizeQuorum() so this can report the
        // tightening it would have hidden.
        consensus.qcGuard('ff-threshold', () => {
            const legacy = consensusQuorum.legacyForceFinalizeQuorum(activeCount, config.leaders)
            const expectedHeight = chain.getLatestBlock()._id + 1
            if (legacy !== threshold && consensus.qc.ffThresholdLoggedHeight !== expectedHeight) {
                consensus.qc.ffThresholdLoggedHeight = expectedHeight
                consensus.qc.thresholdMismatches++
                logr.warn('QC-FF-THRESHOLD-DIVERGENCE at height '+expectedHeight
                    +': unified '+threshold+' vs legacy '+legacy+' (n='+activeCount+')'
                    +(threshold > legacy ? ' — legacy force-finalize quorum was LOWER' : ''))
            }
        })

        return threshold
    },
    // Candidates that may be ranked, voted on and finalized. The block must
    // carry a usable hash: every step below (candidateHashes, the proposal map
    // key, the rank comparison and the log lines) dereferences block.hash, and
    // an undefined hash used to throw inside the FF resolver and kill the node
    // (`best.hash.substr` on a partial block relayed by a peer).
    usableCandidates: (height) => consensus.possBlocks.filter(pb =>
        pb && pb.block && pb.block._id === height
        && typeof pb.block.hash === 'string' && pb.block.hash.length > 0),
    _forceFinalize: (height, candidateRetry) => {
        consensus.forceFinalizeTimeout = null
        // Diagnostics at `cons`: a synchronous bail-out here used to be silent at
        // the drill log level, so a height that never entered an FF round looked
        // identical to one whose round failed. Each exit now says why.
        if (consensus.finalizing) {
            logr.cons('FF skip ' + height + ': another finalize is already in flight')
            return
        }
        if (!config.forceFinalize) return
        if (height !== chain.getLatestBlock()._id + 1) return

        if (candidateRetry === undefined) candidateRetry = 0
        if (candidateRetry >= 3) {
            logr.fatal('Force finalize: retry limit exceeded for height ' + height)
            consensus.finalizing = false
            return
        }

        let candidates = consensus.usableCandidates(height)
        if (candidates.length === 0) {
            // Distinguish "nobody proposed" from "proposals exist but are
            // unusable (no block hash)" — the second is a real fault and was
            // reported with the same generic message before.
            const raw = consensus.possBlocks.filter(pb => pb && pb.block && pb.block._id === height).length
            logr.cons('FF skip ' + height + ': no usable candidates ('
                + raw + ' possBlock(s) at that height)')
            consensus.finalizing = false
            return
        }

        candidates.sort((a, b) => chain.compareBlockRank(chain.deriveBlockRank(a.block), chain.deriveBlockRank(b.block)))

        const winner = candidates[0]

        if (candidates.length > 1) {
            let details = candidates.map(c => [
                c.block.miner,
                c.block._id + '#' + (c.block.hash || '??').substr(0, 8),
                c.block.timestamp,
                (c.block.hash || '??').substr(0, 8)
            ])
            logr.info('Block collision timeout at height ' + height + ', forced selection:', details)
            events.emit('collision-timeout', 'warn', { height: height, candidates: details })
        }

        if (candidates.length > 1) {
            const winnerHash = (winner.block.hash || '??').substr(0, 8)
            logr.warn('Force finalizing block ' + height + '#' + winnerHash + ' by ' + winner.block.miner + ' — selected locally without consensus, fork risk if peers diverge')
            events.emit('force-finalize', 'warn', { height: height, hash: winner.block.hash, miner: winner.block.miner })
        }

        // Lock finalizing before ffProposals/broadcast so tryNextStep can't race
        // and finalize a different block while we're in the anti-fork protocol.
        consensus.finalizing = true

        // Anti-fork: broadcast ALL candidates to peers and collect responses before committing
        // Dedup: skip if we already have an in-flight proposal at the same height
        if (consensus.ffProposals && consensus.ffProposals.height === height) {
            consensus.finalizing = false
            return
        }
        const ownName = process.env.NODE_OWNER
        const candidateHashes = candidates.map(c => c.block.hash)
        consensus.ffProposals = { height, proposals: {}, respondents: {}, respondentTs: {} }
        candidates.forEach(c => { consensus.ffProposals.proposals[c.block.hash] = c })
        // R36: holding an active key is not enough — we must also be in the set the
        // threshold is computed over. Otherwise a jailed/absent node (still in the
        // epoch shuffle) votes for itself and its count is compared against a
        // denominator that excludes it.
        const ffActive = consensus.getActiveLeaderKey(ownName)
        const ffActives = consensus.eligibleLeaders(height)
        if (ffActive && ffActives.indexOf(ownName) !== -1) {
            let ownHash = winner.block.hash
            // Monotone (doc §5.5.3): never move our own FF vote to a worse rank.
            // Compare against the rank recorded when we voted, so this still works
            // if the previously voted block has left the local candidate set.
            const prev = consensus.ffVote && consensus.ffVote.height === height ? consensus.ffVote : null
            if (prev && prev.hash !== ownHash
            && chain.compareBlockRank(chain.deriveBlockRank(winner.block), prev.rank) >= 0)
                ownHash = prev.hash
            consensus.ffProposals.respondents[ownName] = ownHash
            consensus.ffProposals.respondentTs[ownName] = Date.now()
            if (ownHash === winner.block.hash)
                consensus.ffVote = { height: height, hash: ownHash, rank: chain.deriveBlockRank(winner.block) }
        } else if (ffActive)
            logr.cons('FF: not voting locally at ' + height
                + ' — ' + ownName + ' is not in eligibleLeaders [' + ffActives.join(',') + ']')
        // No active key at all: nothing to do, R22 gates the broadcast.

        // R22: only an ACTIVE leader may propose a force-finalize round.
        //
        // The vote bookkeeping above is gated on getActiveLeaderKey(ownName),
        // but the broadcast below used to sit OUTSIDE that guard, so observers
        // and standbys that are not in the epoch shuffle broadcast `t:7` anyway.
        // Every receiver verifies the signature against getActiveLeaderKey(name),
        // which is undefined for a non-scheduled sender, so each such proposal
        // is dropped as "wrong FF signature" — pure noise that also bumped the
        // per-socket message rate and made the failures look like a relay bug.
        //
        // The local FF round still resolves (it may legitimately apply a block
        // from the responses), only the proposal we cannot sign is suppressed.
        const canPropose = !!consensus.getActiveLeaderKey(ownName)
        if (canPropose && p2p && p2p.broadcast) {
            const proposal = consensus.signMessage({
                t: 7,
                d: { height, hashes: candidateHashes, timestamp: winner.block.timestamp }
            })
            p2p.broadcast(proposal)
        }
        consensus._resolveForceFinalize(height, candidateRetry, 0)
    },
    _resolveForceFinalize: (height, candidateRetry, ffAttempt) => {
        consensus.ffResolveTimeout = null
        if (!consensus.ffProposals) {
            logr.warn('FF resolve: ffProposals cleared without finalization at height ' + height + ', rescheduling')
            consensus.finalizing = false
            const retryTimer = setTimeout(() => consensus.scheduleForceFinalize(), 5000)
            if (retryTimer.unref) retryTimer.unref()
            return
        }

        // Drop any partial entry a peer may have contributed (no block, no
        // hash): everything below ranks, tallies and logs by block.hash.
        const allCandidates = Object.values(consensus.ffProposals.proposals).filter(c =>
            c && c.block && typeof c.block.hash === 'string' && c.block.hash.length > 0)
        if (allCandidates.length === 0) {
            logr.error('FF resolve: no usable proposals for height ' + height)
            consensus.ffProposals = null
            consensus.finalizing = false
            return
        }
        allCandidates.sort((a, b) => chain.compareBlockRank(chain.deriveBlockRank(a.block), chain.deriveBlockRank(b.block)))

        // Monotone improvement (doc §5.5.3): if a better-ranked candidate has
        // arrived since we voted, move our own vote to it; never away.
        const ownName = process.env.NODE_OWNER
        if (consensus.getActiveLeaderKey(ownName)) {
            const best = allCandidates[0].block
            const own = consensus.ffProposals.respondents[ownName]
            const ownRank = consensus.ffVote && consensus.ffVote.height === height ? consensus.ffVote.rank : null
            if (own && own !== best.hash && ownRank
            && chain.compareBlockRank(chain.deriveBlockRank(best), ownRank) < 0) {
                consensus.ffProposals.respondents[ownName] = best.hash
                consensus.ffVote = { height: height, hash: best.hash, rank: chain.deriveBlockRank(best) }
                logr.cons('FF monotone: own vote moved to better candidate ' + height + '#' + String(best.hash).substr(0, 8))
            }
        }

        // R29: report the denominator the quorum is actually counted over.
        // `activeLeaders()` could say "2/1 respondents" at an epoch boundary,
        // which made a lost quorum look impossible to read.
        const activeLeadersCount = consensus.eligibleLeaders(height).length
        const eligibleSet = new Set(consensus.eligibleLeaders(height))
        const quorumThreshold = consensus._getQuorumThreshold()
        const respondents = consensus.ffProposals.respondents

        // R36: count the tally over the SAME set the threshold divides by.
        // A node that still holds an active leader key (it is in the epoch
        // shuffle) but is not in the threshold's set -- jailed, or absent under
        // `lastTurn` -- must not propose a round, record its own vote, and be
        // counted. That is a vote from a signer the denominator does not
        // recognise, i.e. a quorum the eligible set never granted.
        const hashVotes = {}
        let respondentCount = 0
        for (const name of Object.keys(respondents)) {
            if (!eligibleSet.has(name)) {
                logr.cons('FF tally: ignoring respondent ' + name
                    + ' (not in eligibleLeaders at ' + height + ')')
                continue
            }
            const hash = respondents[name]
            hashVotes[hash] = (hashVotes[hash] || 0) + 1
            respondentCount++
        }
        

        const bestHash = Object.keys(hashVotes).length > 0
            ? Object.keys(hashVotes).reduce((a, b) => hashVotes[a] > hashVotes[b] ? a : b)
            : allCandidates[0].block.hash
        const bestVotes = bestHash ? (hashVotes[bestHash] || 0) : 0
        const hasQuorum = bestVotes >= quorumThreshold

        const respondentsByHash = {}
        for (const [name, hash] of Object.entries(respondents))
            (respondentsByHash[hash] = respondentsByHash[hash] || []).push(name)

        if (hasQuorum) 
            logr.cons('FF quorum reached: ' + bestVotes + '/' + quorumThreshold + ' for ' + height + '#' + bestHash.substr(0, 8))
        else {
            const totalLeaders = activeLeadersCount || respondents.length
            logr.cons('FF quorum not met: ' + bestVotes + '/' + quorumThreshold + ' (' + respondentCount + '/' + totalLeaders + ' respondents)')
        }

        // Find the block for bestHash
        const bestBlock = allCandidates.find(c => c.block.hash === bestHash)
        if (!bestBlock)
            logr.error('FF resolve: best hash ' + String(bestHash).substr(0, 8) + ' not found among candidates, using local winner')
        

        if (hasQuorum) {
            if (bestBlock && bestBlock.block.hash !== allCandidates[0].block.hash)
                logr.info('Anti-fork: quorum selected ' + height + '#' + String(bestBlock.block.hash).substr(0, 8) + ' by ' + bestBlock.block.miner + ' (local was ' + allCandidates[0].block.miner + ')')
            
            consensus.ffProposals = null
            consensus._applyForceFinalize(height, bestBlock || allCandidates[0], candidateRetry)
            return
        }

        // R25: a round with no peers cannot possibly gather votes, so spending a
        // backoff attempt on it is pure loss. This is exactly what happened on
        // G12: the socket to the hub dropped mid-round ("a peer disconnected, 0
        // peers left"), the four attempts burned out within 9 s while the node
        // was alone, the chain declared itself halted, and the reconnect landed
        // 400 ms after the last attempt had already fired.
        //
        // Re-arm at the same ffAttempt instead, so the budget is only consumed
        // by rounds that actually had someone to ask. A bounded retry (the
        // smallest backoff) avoids a tight loop while disconnected.
        if (!p2p || !p2p.sockets || p2p.sockets.length === 0) {
            logr.cons('FF pause ' + height + ': no peers connected, retrying without '
                + 'consuming an attempt (' + ffAttempt + '/' + FF_BACKOFF_MS.length + ')')
            consensus.ffResolveTimeout = setTimeout(() => {
                consensus._resolveForceFinalize(height, candidateRetry, ffAttempt)
            }, FF_BACKOFF_MS[0])
            if (consensus.ffResolveTimeout && consensus.ffResolveTimeout.unref)
                consensus.ffResolveTimeout.unref()
            return
        }

        const maxAttempts = FF_BACKOFF_MS.length
        if (ffAttempt + 1 < maxAttempts) {
            const delay = FF_BACKOFF_MS[ffAttempt + 1]
            logr.cons('FF retry ' + (ffAttempt + 1) + '/' + maxAttempts + ' in ' + delay + 'ms for height ' + height)

            // Reset respondents for fresh round — preserve existing votes to prevent vote replay
            const prevRespondents = {}
            const prevTs = {}
            if (consensus.ffProposals && consensus.ffProposals.respondents)
                Object.assign(prevRespondents, consensus.ffProposals.respondents)
            if (consensus.ffProposals && consensus.ffProposals.respondentTs)
                Object.assign(prevTs, consensus.ffProposals.respondentTs)
            consensus.ffProposals.respondents = prevRespondents
            consensus.ffProposals.respondentTs = prevTs

            // Re-broadcast proposal in case peers missed it. Same R22 rule as
            // _forceFinalize(): a node without an active leader key cannot sign a
            // proposal any receiver will accept, so it must not send one.
            if (p2p && p2p.broadcast && consensus.getActiveLeaderKey(process.env.NODE_OWNER)) {
                const winner = allCandidates[0]
                const proposal = consensus.signMessage({
                    t: 7,
                    d: { height, hashes: allCandidates.map(c => c.block.hash), timestamp: winner.block.timestamp }
                })
                p2p.broadcast(proposal)
            }

            consensus.ffResolveTimeout = setTimeout(() => {
                consensus._resolveForceFinalize(height, candidateRetry, ffAttempt + 1)
            }, delay)
            if (consensus.ffResolveTimeout && consensus.ffResolveTimeout.unref)
                consensus.ffResolveTimeout.unref()
        } else {
            // Layer S halt breaker: before falling back to a unilateral decision,
            // give the remaining eligible leaders a chance to reach unanimity.
            // Keep ffProposals: runHaltBreaker() reads its `respondents` to decide
            // whether the surviving leaders agree. Nulling it here (as it was)
            // made the breaker see 0/5 respondents and never fire.
            if (haltBreakerEnabled()) {
                logr.warn('FF backoff exhausted for height ' + height + '; trying halt breaker')
                consensus.finalizing = false
                consensus.runHaltBreaker(height)
                return
            }

            if (!config.forceFinalizeFallback) {
                logr.fatal('FF backoff exhausted and fallback disabled — chain halts at height ' + height + '. Quorum: ' + bestVotes + '/' + quorumThreshold + '. Retrying in 10s...')
                consensus.ffProposals = null
                consensus.finalizing = false
                const retryTimer = setTimeout(() => consensus.scheduleForceFinalize(), 10000)
                if (retryTimer.unref) retryTimer.unref()
                return
            }
            const collisionRisk = Object.keys(hashVotes).length > 1
            if (collisionRisk) 
                logr.fatal('FF backoff exhausted with ' + Object.keys(hashVotes).length + ' conflicting hashes for height ' + height + '. FORK RISK. Respondents:', respondentsByHash)
            else 
                logr.warn('FF backoff exhausted without quorum for height ' + height + ' (' + respondentCount + '/' + quorumThreshold + ' respondents). Proceeding with best candidate.')
            
            consensus.ffProposals = null
            consensus._applyForceFinalize(height, bestBlock || allCandidates[0], candidateRetry)
        }
    },
    _applyForceFinalize: (height, winner, retryCount) => {
        if (!winner || !winner.block) {
            logr.error('Force finalize has no valid winner for height ' + height + ', skipping')
            consensus.finalizing = false
            return
        }
        // R45: never apply a block that contradicts non-movable COMMIT evidence
        // or the local finality floor.
        const eligibleAtHeight = consensus.eligibleLeaders(height)
        const commitConflicts = consensus._commitConflictsAt(height, winner.block.hash, eligibleAtHeight)
        if (commitConflicts.length > 0
        || (consensus._localFinalizedHeight === height && consensus._localFinalizedHash
            && consensus._localFinalizedHash !== winner.block.hash)) {
            logr.error('Force finalize refused for height ' + height + '#' + winner.block.hash.substr(0, 8)
                + ': conflicting COMMIT evidence'
                + (commitConflicts.length ? ' ' + commitConflicts.map(c => c.hash.substr(0, 8)).join(',') : '')
                + (consensus._localFinalizedHeight === height && consensus._localFinalizedHash
                    && consensus._localFinalizedHash !== winner.block.hash
                    ? ' local-finality ' + String(consensus._localFinalizedHash).substr(0, 8) : ''))
            consensus.finalizing = false
            return
        }
        // S0' shadow: force-finalize must not contradict our own precommit.
        // In S1' this becomes a hard refusal (doc §2.6).
        consensus.qcGuard('ff-conflict', () => {
            if (consensusQuorum.canPrecommit(consensus.ownVoteLedger, height, winner.block.hash)) return
            consensus.qc.ffConflicts++
            logr.error('QC-FF-CONFLICT force finalize would apply '+height+'#'
                +winner.block.hash.substr(0, 8)+' but this node precommitted '
                +String(consensusQuorum.lockedOn(consensus.ownVoteLedger, height)).substr(0, 8)
                +' (shadow: applying anyway)')
        })
        chain.validateAndAddBlock(winner.block, true, function(err) {
            if (err) {
                const blockHash = (winner && winner.block && winner.block.hash) || 'unknown'
                logr.error('Force finalize failed for ' + height + '#' + blockHash.substr(0, 8), err)
                consensus.possBlocks = consensus.possBlocks.filter(pb => pb.block.hash !== blockHash)
                const remaining = consensus.possBlocks.filter(pb => pb.block._id === height)
                if (remaining.length > 0 && retryCount < 3) {
                    logr.warn('Trying next candidate for height ' + height + ' (retry ' + (retryCount + 1) + '/3)')
                    setImmediate(() => {
                        consensus.finalizing = false
                        consensus._forceFinalize(height, retryCount + 1)
                    })
                    return
                }
                if (remaining.length > 0) 
                    logr.fatal('Force finalize: retry limit exceeded for height ' + height + '. All candidates failed. Manual intervention required.')
                else 
                    logr.fatal('Force finalize: no remaining candidates for height ' + height + ' after eviction. Chain stalled.')
                
                consensus.finalizing = false
                // Candidates for the NEXT height may already be in possBlocks
                // (they arrived while we were finalizing this one). Without an
                // explicit reschedule no new block event fires and the chain
                // silently stalls even though a backstop candidate exists.
                if (config.forceFinalize) consensus.scheduleForceFinalize()
                return
            }

            // cleanup P2P blockSenders — delete entries for all finalized blocks
            if (p2p && p2p.blockSenders && winner.block && winner.block.phash)
                Object.keys(p2p.blockSenders).forEach(h => {
                    if (h === winner.block.hash || h === winner.block.phash)
                        delete p2p.blockSenders[h]
                })
            let newPossBlocks = []
            for (let y = 0; y < consensus.possBlocks.length; y++)
                if (height < consensus.possBlocks[y].block._id)
                    newPossBlocks.push(consensus.possBlocks[y])
            consensus.possBlocks = newPossBlocks
            consensus.finalizing = false
            consensus.cancelForceFinalize()
            // See the failure path above: the head moved, so re-arm the
            // backstop for any candidates already queued at the next height.
            if (config.forceFinalize) consensus.scheduleForceFinalize()
        })
    },
    verifySignature: (message, cb) => {
        try {
            if (!message || !message.s || typeof message.s !== 'object'
            || typeof message.s.s !== 'string' || typeof message.s.n !== 'string') {
                cb(false)
                return
            }
            let sign = message.s.s
            let name = message.s.n
            let sigVersion = message.s.v || 1
            let tmpMess = cloneDeep(message)
            delete tmpMess.s
            let serialized
            if (sigVersion === 2)
                serialized = JSON.stringify(Object.keys(tmpMess).sort().reduce((o, k) => { o[k] = tmpMess[k]; return o }, {}))
            else
                serialized = JSON.stringify(tmpMess)
            let hash = crypto.createHash('sha256').update(serialized).digest('hex')
            let pub = null
            try {
                pub = consensus.getActiveLeaderKey
                    ? consensus.getActiveLeaderKey(name) : null
            } catch (e) {
                pub = null
            }
            const verify = (hashHex) => {
                try {
                    if (typeof sign !== 'string' || !sign || typeof pub !== 'string' || !pub)
                        return false
                    const sig = bs58.decode(sign)
                    const pubKey = bs58.decode(pub)
                    if (!sig || !pubKey) return false
                    return secp256k1.ecdsaVerify(
                        sig, Buffer.from(hashHex, 'hex'), pubKey) === true
                } catch (e) {
                    return false
                }
            }
            if (pub && verify(hash)) {
                cb(true)
                return
            }
            // Transition fallback: before the hardfork, accept the other serialization too
            if (!config.forceFinalize) {
                if (sigVersion === 2)
                    serialized = JSON.stringify(tmpMess)
                else
                    serialized = JSON.stringify(Object.keys(tmpMess).sort().reduce((o, k) => { o[k] = tmpMess[k]; return o }, {}))
                hash = crypto.createHash('sha256').update(serialized).digest('hex')
                if (pub && verify(hash)) {
                    cb(true)
                    return
                }
            }
            cb(false)
        } catch (e) {
            // A malformed peer message must be a verification failure, never an
            // uncaught exception from BS58/secp256k1.
            cb(false)
        }
    },
}

module.exports = consensus