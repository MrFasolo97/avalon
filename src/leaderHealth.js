// == Leader health / skip accounting (Layer S/H) ==
// Design: doc/consensus-offline-leaders-plan.en.md
//
// This module is pure derived state: it folds over finalised blocks and rebuilds
// from `chain.recentBlocks`. It never mutates accounts, balances, stake or keys.
//
// Layer S (soft fork):
//   - tracks produced/missed turns and lastScheduledTurn
//   - provides eligible(h) for the adaptive quorum
// Layer H (hard fork):
//   - tracks jail state, streaks, probation, backoff
//   - handles heartbeat (ENABLE_NODE type 18) wake-up

const events = require('./events')
const persistTimeout = require('./persistTimeout')

// Bound a Mongo promise with a wall-clock timeout. The underlying operation may
// still be in flight after the timeout; checkpoint writes are fenced by a
// monotone sequence in the document, so a late completion cannot overwrite a
// newer checkpoint (or one restored by a rollback).
function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        let settled = false
        const timer = setTimeout(() => {
            if (settled) return
            settled = true
            reject(new Error('mongo operation timed out after ' + ms + 'ms'))
        }, ms)
        if (timer.unref) timer.unref()
        Promise.resolve(promise).then(
            (value) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                resolve(value)
            },
            (err) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                reject(err)
            })
    })
}

const leaderHealth = {
    leaders: {},

    // H1: jail thresholds must be read from the configuration in force AT THE
    // BLOCK HEIGHT, not from the mutable global config (which reflects the head
    // and can differ between a fresh node and one replaying history).
    configAt: (h) => (typeof config.read === 'function' ? config.read(h) : config),

    // H1: single chain-data activation gate for the whole jail state machine.
    // Derived from config.history, so no env var, wall clock or local build can
    // enable the rule earlier on one node than on another.
    jailActivationHeight: () => {
        if (typeof config.activationHeight === 'function')
            return config.activationHeight('jailEnabled')
        if (typeof config.jailActivationHeight === 'number')
            return config.jailActivationHeight
        return 0 // legacy unit-test stubs: pre-gate behaviour
    },
    jailActiveAt: (h) => Number.isFinite(h) && h >= leaderHealth.jailActivationHeight(),

    emptyLeader: () => ({
        produced: 0,
        missed: 0,
        streak: 0,          // consecutive proven missed scheduled turns
        absent: false,      // its most recent scheduled turn was skipped
        lastProduced: -1,   // last height where this leader mined
        lastScheduledTurn: -1, // last height where S(h) == name (produced or skipped)
        lastSkip: null,     // { height, position }
        jail: null          // { active, untilBlock, level, lastJailBlock, probation }
    }),

    get: (name) => {
        if (!leaderHealth.leaders[name])
            leaderHealth.leaders[name] = leaderHealth.emptyLeader()
        return leaderHealth.leaders[name]
    },

    // Record that `name` produced block `h`.
    recordProduced: (name, h) => {
        const l = leaderHealth.get(name)
        l.produced += 1
        l.lastProduced = h
        // producing proves the node is online: it is eligible again
        l.absent = false
        l.streak = 0
        // A productive probation ends in ACTIVE (design §6.2: PROBATION --produces-->
        // ACTIVE). Re-jailing here would strand a healthy node that just came back
        // and — worse — jail any leader whose account received a plain ENABLE_NODE
        // (which arms probation), collapsing the whole rotation.
        if (l.jail && l.jail.probation)
            l.jail = {
                active: false,
                untilBlock: -1,
                level: 0,
                lastJailBlock: l.jail.lastJailBlock,
                probation: false
            }
    },

    // Record that `name` was skipped at height `h` at ladder position `position`.
    recordSkip: (name, h, position) => {
        const l = leaderHealth.get(name)
        l.missed += 1
        l.lastSkip = { height: h, position: position }
        // only scheduled turns (position 0) count toward streak/jail and
        // eligibility; backup skips are evidence of absence but not turns
        if (position === 0) {
            l.streak += 1
            // lastTurn(X) has been demonstrably skipped: X leaves the eligible
            // set (adaptive quorum, plan §6.3) until it produces again.
            l.absent = true
            leaderHealth.maybeJail(name, h)
        }
    },

    maybeJail: (name, h) => {
        if (!leaderHealth.jailActiveAt(h)) return
        const c = leaderHealth.configAt(h)
        const threshold = c.jailMissThreshold || 30
        const l = leaderHealth.get(name)
        if (l.streak < threshold) return
        if (l.jail && l.jail.active) return
        const base = c.jailBlocks || 200
        const level = l.jail ? Math.min((l.jail.level || 0) + 1, c.jailBackoffMax || 4) : 1
        const duration = base * Math.pow(2, level - 1)
        l.jail = {
            active: true,
            untilBlock: h + duration,
            level: level,
            lastJailBlock: h,
            probation: false
        }
        events.emit('leader-jailed', 'warn', {
            leader: name, height: h, untilBlock: l.jail.untilBlock, level: level, streak: l.streak
        })
    },

    reJail: (name, h) => {
        if (!leaderHealth.jailActiveAt(h)) return
        const c = leaderHealth.configAt(h)
        const base = c.jailBlocks || 200
        const l = leaderHealth.get(name)
        const level = l.jail ? Math.min((l.jail.level || 0) + 1, c.jailBackoffMax || 4) : 1
        const duration = base * Math.pow(2, level - 1)
        l.jail = {
            active: true,
            untilBlock: h + duration,
            level: level,
            lastJailBlock: h,
            probation: false
        }
        events.emit('leader-rejailed', 'warn', {
            leader: name, height: h, untilBlock: l.jail.untilBlock, level: level
        })
    },

    // Heartbeat: a type-18 tx from the account clears jail immediately.
    // H1: gated by block height, not by node-local time/state.
    heartbeat: (name, h) => {
        if (!leaderHealth.jailActiveAt(h)) return
        const l = leaderHealth.get(name)
        l.streak = 0
        l.absent = false
        // Only an account that was ACTUALLY jailed comes back under probation.
        // A plain ENABLE_NODE (the setup sends one per leader, and operators
        // re-send it as a heartbeat) must be a no-op for a healthy leader: arming
        // probation here made every leader re-jail itself on its first block,
        // collapsing the rotation down to the standbys.
        if (!l.jail || !l.jail.active) return
        l.jail = {
            active: false,
            untilBlock: -1,
            level: 0,
            lastJailBlock: l.jail.lastJailBlock,
            probation: true
        }
        events.emit('leader-unjailed', 'info', { leader: name, via: 'heartbeat' })
    },

    isJailed: (name, h) => {
        if (!leaderHealth.jailActiveAt(h)) return false
        const l = leaderHealth.leaders[name]
        if (!l || !l.jail || !l.jail.active) return false
        return l.jail.untilBlock > h
    },

    // A leader is eligible for the quorum denominator at height `h` iff its most
    // recent scheduled turn was NOT demonstrably skipped
    // (plan §6.3: absent(X) = miner(lastTurn(X)) ≠ X).
    // Layer H: additionally excludes jailed leaders.
    //
    // R38: absence is NOT cleared by an epoch change. Re-including absent leaders
    // merely because a new epoch started deadlocked the two-down case: at every
    // epoch boundary E jumped 3 -> 5 and q 3 -> 4 while only three leaders were
    // alive, so no block could be produced to record their new turn, so they were
    // never skipped again and could never be jailed. The leader stays out until it
    // produces (recordProduced clears `absent`) or a heartbeat un-jails it.
    // eligibleLeaders() tops the set back up to quorumMin when a transient mass
    // absence would otherwise shrink the denominator below the floor.
    isEligible: (name, h) => {
        const l = leaderHealth.leaders[name]
        if (!l) return false
        if (leaderHealth.isJailed(name, h)) return false
        // If the leader was never scheduled, it is not eligible.
        if (l.lastScheduledTurn < 0) return false
        return !l.absent
    },

    // Process one finalised block. `schedule` is the epoch schedule in force at
    // the block's height (must be passed in by the caller). When it is not
    // available (startup rebuild over a bounded window) the scheduled leader is
    // recovered from the block itself, which is exactly equivalent:
    //   - a backup block attests it in skips[0] (ladder position 0),
    //   - a scheduled block has miner === S(h) and no skips.
    processBlock: (block, schedule, cfg) => {
        if (!block) throw new Error('leaderHealth.processBlock: block required')
        const h = block._id
        const c = cfg || leaderHealth.configAt(h)
        // H1: before the chain-data activation height there is NO jail/absence
        // state on any node. A restarted node and a node that never restarted
        // therefore start from the identical empty state, regardless of their
        // build, env vars or how far back their rebuild window reaches.
        if (!leaderHealth.jailActiveAt(h)) return
        const skips = Array.isArray(block.skips) ? block.skips
            : (block.missedBy ? [block.missedBy] : [])

        // Mark the scheduled leader's turn, even if the block was produced by a backup.
        // The block-derived fallback is canonical for Layer S/H blocks (skips[0]
        // is S(h) when a backup produced, miner is S(h) otherwise).
        let scheduledName = null
        if (schedule && schedule.shuffle && c.leaders) {
            const scheduled = schedule.shuffle[(h - 1) % c.leaders]
            if (scheduled && scheduled.name) scheduledName = scheduled.name
        }
        if (!scheduledName)
            scheduledName = skips.length ? skips[0] : block.miner
        if (scheduledName)
            leaderHealth.get(scheduledName).lastScheduledTurn = h

        leaderHealth.recordProduced(block.miner, h)
        for (let i = 0; i < skips.length; i++)
            leaderHealth.recordSkip(skips[i], h, i)

        // Heartbeat: type 18 from the account clears jail (Layer H).
        for (let i = 0; i < block.txs.length; i++) {
            const tx = block.txs[i]
            if (tx && tx.type === 18 && tx.sender)
                leaderHealth.heartbeat(tx.sender, h)
        }

        // Auto-expire jail at block boundary. `active` must be cleared as well:
        // isJailed() already returns false past untilBlock, but maybeJail()
        // checks jail.active and would otherwise refuse to ever re-jail this
        // leader (it stays in probation until it produces, which it cannot do
        // while absent from the rotation).
        for (const name in leaderHealth.leaders)
            if (leaderHealth.leaders[name].jail
            && leaderHealth.leaders[name].jail.active
            && leaderHealth.leaders[name].jail.untilBlock <= h) {
                leaderHealth.leaders[name].jail.active = false
                leaderHealth.leaders[name].jail.probation = true
            }
    },

    // Rebuild from an array of blocks (used at startup / rebuildState).
    rebuild: (blocks, scheduleFn) => {
        leaderHealth.leaders = {}
        if (!Array.isArray(blocks)) return
        for (const block of blocks) {
            const sched = typeof scheduleFn === 'function' ? scheduleFn(block) : null
            leaderHealth.processBlock(block, sched)
        }
    },

    // == R5: persisted jail checkpoint ==
    // Jail/absence/backoff are DERIVED state, but re-folding every block since
    // 13,325,000 on every restart is O(history) and grows without bound. We keep
    // a single Mongo document with the fully folded state plus the height AND
    // hash of the block it represents. Startup then folds only
    // `lastProcessedHeight + 1 .. head`, but only after verifying that hash.
    //
    // The checkpoint lives in its own collection which is part of state
    // snapshots (R8/R9): a rollback restores the checkpoint at/below the common
    // ancestor together with the rest of derived state, so the replay that
    // follows starts from an already-correct jail state. It is NOT the rollback
    // marker collection and is safe to copy/swap.
    checkpointCollection: 'jailCheckpoint',
    checkpointId: 0,
    // R39: checkpoint writes are serialized and carry a monotone sequence. The
    // sequence is assigned in program order, stored in the document, and checked
    // on every conditional update, so a timed-out write that completes late can
    // only match the exact document it read — never a newer one, and never one
    // restored by a rollback.
    _checkpointTail: Promise.resolve(),
    _checkpointSeq: 0,

    // Deep-copy helpers so callers/tests cannot mutate the live fold by holding
    // a reference to the persisted object.
    //
    // R13: a height alone is not enough. After an operator rollback followed by a
    // sync to a different branch, a checkpoint from the abandoned branch can name
    // the SAME height with a DIFFERENT block. The hash binds the folded state to
    // one exact chain, so a foreign checkpoint can never seed the jail fold.
    serialize: (height, hash) => ({
        _id: leaderHealth.checkpointId,
        lastProcessedHeight: height,
        lastProcessedHash: hash,
        leaders: JSON.parse(JSON.stringify(leaderHealth.leaders))
    }),

    // Every checkpoint loader MUST go through here. Restore only when the
    // document carries a valid hash and it matches the hash of the LOCAL block
    // at that height. Anything else is discarded with an explicit warning and
    // leaves an empty fold so the caller rebuilds from local block history.
    restore: (doc, localBlockHash) => {
        const height = doc && Number.isInteger(doc.lastProcessedHeight)
            ? doc.lastProcessedHeight : null
        const hash = doc && typeof doc.lastProcessedHash === 'string' && doc.lastProcessedHash
            ? doc.lastProcessedHash : null
        const discard = (reason) => {
            logr.warn('jail checkpoint discarded: ' + reason + ' — rebuilding from local block history')
            leaderHealth.leaders = {}
            return null
        }
        if (height === null) return discard('missing or invalid height')
        if (!hash) return discard('legacy checkpoint #' + height + ' has no block hash')
        if (!localBlockHash) return discard('block #' + height + ' is missing from the local chain')
        if (localBlockHash !== hash)
            return discard('block #' + height + ' hash mismatch (checkpoint ' + hash
                + ', local ' + localBlockHash + ')')
        if (!doc.leaders || typeof doc.leaders !== 'object' || Array.isArray(doc.leaders))
            return discard('checkpoint #' + height + ' has no leader state')
        leaderHealth.leaders = JSON.parse(JSON.stringify(doc.leaders))
        if (Number.isInteger(doc.writeSeq) && doc.writeSeq > leaderHealth._checkpointSeq)
            leaderHealth._checkpointSeq = doc.writeSeq
        return height
    },

    // Persist the checkpoint for the block at `height`, using its LOCAL hash.
    // Uses the explicit arguments instead of chain.getLatestBlock(): the
    // in-memory head may still be behind/at a different branch while a replay or
    // rollback is in flight. Best-effort: a write failure must never fail block
    // application — a restart simply replays a longer tail. Refuses to write a
    // hashless checkpoint rather than creating a future legacy document.
    //
    // R39: writes are serialized and bounded (maxTimeMS + a wall-clock timeout).
    // Each write reads the current document, then updates it CONDITIONALLY on the
    // exact (height, hash, writeSeq) it read. A write that times out but completes
    // late therefore cannot match a newer checkpoint, nor one restored by a
    // rollback (markCheckpointRestored bumps writeSeq above every in-flight one).
    persistCheckpoint: (height, hash, database) => {
        const dbRef = database || (typeof db !== 'undefined' ? db : null)
        if (!dbRef || !Number.isInteger(height) || typeof hash !== 'string' || !hash) {
            logr.warn('jail checkpoint not written: height and local block hash are both required')
            return Promise.resolve(false)
        }
        const timeoutMs = persistTimeout.persistMaxMs()
        const run = async () => {
            const col = dbRef.collection(leaderHealth.checkpointCollection)
            if (!col) return false
            let current = null
            try {
                current = await withTimeout(Promise.resolve(
                    col.findOne({ _id: leaderHealth.checkpointId }, { maxTimeMS: timeoutMs })),
                timeoutMs)
            } catch (e) {
                return false
            }
            const currentSeq = current && Number.isInteger(current.writeSeq)
                ? current.writeSeq : 0
            const seq = Math.max(leaderHealth._checkpointSeq || 0, currentSeq) + 1
            leaderHealth._checkpointSeq = seq
            const doc = leaderHealth.serialize(height, hash)
            try {
                if (!current) {
                    // A late insert racing another writer fails on the duplicate
                    // _id instead of overwriting it; any error is best-effort.
                    const inserted = Object.assign({}, doc, { writeSeq: seq })
                    await withTimeout(Promise.resolve(
                        col.insertOne(inserted, { maxTimeMS: timeoutMs })), timeoutMs)
                    return true
                }
                const filter = {
                    _id: leaderHealth.checkpointId,
                    lastProcessedHeight: current.lastProcessedHeight,
                    lastProcessedHash: current.lastProcessedHash
                }
                if (Number.isInteger(current.writeSeq)) filter.writeSeq = current.writeSeq
                // Legacy checkpoint written before R39: it has no sequence. The
                // first conditional write must match only the un-upgraded
                // document; a rollback restore adds writeSeq, so a late legacy
                // write must not match the restored document.
                else filter.writeSeq = { $exists: false }
                const res = await withTimeout(Promise.resolve(col.updateOne(
                    filter,
                    { $set: {
                        lastProcessedHeight: doc.lastProcessedHeight,
                        lastProcessedHash: doc.lastProcessedHash,
                        leaders: doc.leaders,
                        writeSeq: seq
                    } },
                    { maxTimeMS: timeoutMs })), timeoutMs)
                // The document changed while this write was in flight (a newer
                // checkpoint or a rollback restore): leave it untouched.
                if (res && res.matchedCount === 0) return false
                return true
            } catch (e) {
                return false
            }
        }
        // One checkpoint write runs at a time. A timed-out write does not hold
        // the tail: `run` settles on the wall-clock timeout and the next write
        // starts; the conditional filter fences the late completion.
        const result = leaderHealth._checkpointTail.then(run, run).catch(() => false)
        leaderHealth._checkpointTail = result.then(() => undefined, () => undefined)
        return result
    },

    // R39: a rollback/startup replay restored a checkpoint document from a state
    // snapshot. Bump the sequence so any write issued before the restore (still
    // in flight) can no longer match and overwrite it.
    markCheckpointRestored: (database) => {
        const dbRef = database || (typeof db !== 'undefined' ? db : null)
        leaderHealth._checkpointSeq = (leaderHealth._checkpointSeq || 0) + 1
        const seq = leaderHealth._checkpointSeq
        if (!dbRef) return Promise.resolve(false)
        const col = dbRef.collection(leaderHealth.checkpointCollection)
        if (!col || typeof col.updateOne !== 'function') return Promise.resolve(false)
        const timeoutMs = persistTimeout.persistMaxMs()
        return withTimeout(Promise.resolve(col.updateOne(
            { _id: leaderHealth.checkpointId },
            { $set: { writeSeq: seq } },
            { maxTimeMS: timeoutMs })), timeoutMs).then(() => true).catch(() => false)
    },

    loadCheckpoint: (database) => {
        const dbRef = database || (typeof db !== 'undefined' ? db : null)
        if (!dbRef) return Promise.resolve(null)
        try {
            const col = dbRef.collection(leaderHealth.checkpointCollection)
            if (!col || !col.findOne) return Promise.resolve(null)
            return Promise.resolve(col.findOne({ _id: leaderHealth.checkpointId }))
                .then(doc => {
                    if (doc && Number.isInteger(doc.writeSeq)
                    && doc.writeSeq > leaderHealth._checkpointSeq)
                        leaderHealth._checkpointSeq = doc.writeSeq
                    return doc || null
                }).catch(() => null)
        } catch (e) {
            return Promise.resolve(null)
        }
    },

    // Snapshot for /consensus and /debug/statehash.
    snapshot: (h) => {
        const out = {}
        for (const name in leaderHealth.leaders) {
            const l = leaderHealth.leaders[name]
            out[name] = {
                produced: l.produced,
                missed: l.missed,
                streak: l.streak,
                absent: l.absent,
                lastProduced: l.lastProduced,
                lastScheduledTurn: l.lastScheduledTurn,
                jailed: leaderHealth.isJailed(name, h),
                jailUntil: l.jail ? l.jail.untilBlock : -1,
                probation: l.jail ? l.jail.probation : false
            }
        }
        return out
    }
}

module.exports = leaderHealth
