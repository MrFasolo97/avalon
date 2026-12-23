let config = {
    history: {
        0: {
            // this is the block 0 configuration for mainnet
            accountPriceBase: 20000,
            accountPriceCharMult: 4,
            accountPriceChars: 5,
            accountPriceMin: 200,
            accountMaxLength: 50,
            accountMinLength: 1,
            // allowed username chars
            allowedUsernameChars: 'abcdefghijklmnopqrstuvwxyz0123456789',
            allowedUsernameCharsOnlyMiddle: '-.',
            // should we allow people to vote multiple times on the same content ?
            allowRevotes: false,
            // the base58 encoding alphabet
            b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
            // the block #0 genesis timestamp
            block0ts: 1601477849000,
            // the block hash serialization revision (overridden below)
            // the consensus message serialization version
            // 1: insertion order (no sort) — legacy
            // 2: sorted keys — prevents key-ordering mismatches
            consensusSigVersion: 1,
            // the block time in ms
            blockTime: 3000,
            // the number of ms needed for 0.01 DTC to generate 1 byte of bw
            bwGrowth: 36000000, // +10 bytes per hour per DTC (3600 * 1000 * 100 / 10)
            // the maximum bandwidth an account can have available
            bwMax: 64000,
            // the number of rounds of consensus before block is valid (min 2)
            consensusRounds: 2,
            // base rentability of votes
            ecoBaseRent: 0.50,
            // downvote rentability factor
            ecoDvRentFactor: 1,
            // the number of blocks from the past taken into consideration for econonomics
            ecoBlocks: 9600, // 8 hours
            // the precision of the claimable amounts
            ecoClaimPrecision: 3,
            // the required number of ms before a vote reward can be claimed
            ecoClaimTime: 604800000, // 7 days
            // can the first vote rewards be altered by downvotes like other votes
            ecoPunishAuthor: true,
            // the percentage of coins that are burnt when there are opposite votes with rewards
            ecoPunishPercent: 0.5,
            // the number of ms before a vote reaches 100% rentability
            ecoRentStartTime: 86400000,
            // the number of ms when a vote rentability starts going down
            ecoRentEndTime: 302400000,
            ecoRentPrecision: 6,
            // starting rentability of votes
            ecoStartRent: 0.75,
            // the maximum number of follows a single account can do
            followsMax: 2000,
            // F
            // overridden below
            // the max size of a stringified json input (content / user profile)
            // best if kept slightly lower than bwMax
            jsonMaxBytes: 60000,
            // the max length of a key identifier
            keyIdMaxLength: 25,
            // how many max leaders there can be, and how much tokens and VT they earn per "mined" block
            leaderReward: 1,
            leaderRewardVT: 100,
            leaders: 5,
            // how long of the end of the block hash is used for the leader pseudo random generator shuffle
            leaderShufflePrecision: 6,
            // the maximum number of leaders an account can vote for
            leaderMaxVotes: 5,
            // the "master" account starting stake (total starting supply)
            // not applied if starting from a genesis.zip file
            masterBalance: 10000000000,
            // the number of tokens distributed before master gets 1 free token printed.
            // masterFee = 2 => <33% fee
            // masterFee = 4 => <20% fee
            // masterFee = 9 => <10% fee
            // masterFee = 19 => <5% fee
            masterFee: 9,
            // the init account username
            masterName: 'dtube',
            // if false master can create accounts with usernames without burning tokens
            masterPaysForUsernames: false,
            // the master account public original key (irrelevant if using genesis)
            masterPub: 'dTuBhkU6SUx9JEx1f4YEt34X9sC7QGso2dSrqE8eJyfz',
            // the master account public leader key  (irrelevant if using genesis)
            masterPubLeader: 'dTuBhkU6SUx9JEx1f4YEt34X9sC7QGso2dSrqE8eJyfz',
            // Testnet/drill knob: the master account owns the largest node_appr at
            // genesis (it seeds its own balance), so it always sorts first in the
            // canonical leader order. null (default) = master participates forever,
            // exactly as before. A number = after that height the master leaves the
            // rotation as soon as `leaders` non-master candidates exist (the guard
            // makes it impossible for this to deadlock the chain).
            masterLeaderUntil: null,
            masterNoPreloadAcc: true,
            // the maximum time drift in ms before a block is invalid
            maxDrift: 200,
            // heights at which the "block too early" temporal check is bypassed
            // (historical migration incidents, e.g. block 3889058). This is chain
            // data, NOT an env var: a per-node SKIP_EARLY_CHECK_BLOCKS made two
            // nodes disagree on block validity at that height (F5, plan §2.2).
            skipEarlyCheckBlocks: [3889058],
            // the maximum number of transactions in a single block (overridden below)
            // the max length of a transfer memo
            memoMaxLength: 250,
            // defines how long it takes for a notification to get deleted, and how often the purge happens
            // e.g.: purge notifications older than 56*3600 blocks every 3600 blocks
            notifPurge: 3600,
            notifPurgeAfter: 56,
            // the maximum number of mentions triggering a notification
            notifMaxMentions: 10,
            // the sha256sum hash of block 0 (new origin hash -> new chain)
            originHash: '89b3b910f5a465a273d017b9df3d4ab3b4ba571e8e87dffdfecc39dfef2741dd',
            // the default number of random bytes to use for new key generation
            randomBytesLength: 32,
            // the maximum share of the reward pool a single distribution can generate
            rewardPoolMaxShare: 0.1,
            // theoretical max reward pool in a cycle including leader rewards
            rewardPoolAmount: 150001,
            // the maximum length of tags (on votes)
            tagMaxLength: 25,
            tagMaxPerContent: 5,
            // precision of author tip percentage
            // 1 => 10% step, 2 => 1% step, 3 => 0.1% step, 4 => 0.01% step
            tippedVotePrecision: 2,
            // the time after which transactions expire and wont be accepted by nodes anymore
            txExpirationTime: 60000,
            // the number of ms needed for 0.01 DTC to generate 1 vt
            vtGrowth: 360000000, // +1 vt per hour per DTC (3600 * 1000 * 100)
            vtPerBurn: 44, // can be updated in the future to modify incentives
            accountAuthEnabled: true,
            blockHashSerialization: 2,
            burnAccountIsBlackhole: true,

            // playlists
            playlistEnabled: true,
            playlistLinkMin: 3,
            playlistLinkMax: 50,
            playlistContentLinkMin: 1,
            playlistContentLinkMax: 101,
            playlistSequenceMax: 1000,
            playlistSequenceIdMax: 10000,

            // avalon dao
            daoEnabled: true,
            daoLeaderSnapshotBlocks: 30,
            daoMembers: [],
            daoVotingPeriodSeconds: 604800,
            daoVotingThreshold: 70000000,
            daoVotingLeaderBonus: 10000,
            chainUpdateFee: 30000,
            chainUpdateMaxParams: 20,
            chainUpdateGracePeriodSeconds: 86400,
            fundRequestBaseFee: 30000,
            fundRequestSubFee: 1,
            fundRequestSubMult: 1000,
            fundRequestSubStart: 100000,
            fundRequestContribPeriodSeconds: 1209600,
            fundRequestDeadlineSeconds: 7776000,
            fundRequestDeadlineExtSeconds: 7776000,
            fundRequestReviewPeriodSeconds: 2592000,

            // master dao
            masterDao: true,
            masterDaoTxs: [0,4,5,6,10,11,12,13,14,15,17,19,20,21,23,24,25,26,27,28,29,30,32],
            masterDaoTxExp: 259200000,

            // block size increase
            maxTxPerBlock: 200,

            // maximum tx expiration allowed (block ts + 1 hour)
            txExpirationMax: 3600000,
            // limit which transactions are available
            // key: transaction id (see transaction.js:TransactionType)
            // value: null/0 (default): enabled, 1: disabled, 2: master-only
            txLimits: {
                14: 2,
                15: 2,
                19: 0,
                23: 1,
                24: 1,
                28: 1
            },
            hotfix1: true,
            maxKeys: 25,
            disallowVotingInactiveLeader: true,
            burnAccount: 'dtube.airdrop',
            preloadVt: 50, // 50% of vtPerBurn
            preloadBwGrowth: 2, // x2 more time of bwGrowth
            multisig: true,
            // force finalize disabled in base config — enabled at hard fork height below
            // Layer S/H defaults (overridden at fork heights)
            skipRecording: false,
            skipStrict: false,
            skipGraceMs: 0,
            quorumMin: 3,
            quorumEligibility: 'activeLeaders',
            // Fork-choice reorg bound (chain data, not a per-node env var): the
            // maximum number of blocks a proof-gated rollback may walk back to
            // find a common ancestor. Small on purpose — COMMIT-finalized blocks
            // are final and must never be reverted; see
            // doc/mainnet-deployment-and-rollback.md for the confirmation depth
            // exchanges/bridges must wait for (2x this value).
            maxReorgDepth: 10,
            // H1: jail/absence accounting is a chain rule, OFF from genesis and
            // turned ON at exactly one height (H_S). Until then every node has
            // the same empty jail state regardless of restarts or local build.
            jailEnabled: false,
            jailMissThreshold: 30,
            jailBlocks: 200,
            jailBackoffMax: 4,
            haltBreaker: false,
            haltBreakerMs: 21000,
            leaderStandbys: 0,
            standbyEnabled: false,
            canonicalLeaderOrder: false,
            // max hold time for a future-dated block in the pending queue (plan §5.4)
            pendingBlockMaxMs: 30000,
            // S1' gates (single-vote INV-1 + shadow enforcement). Chain config,
            // NOT a per-node env: a lone node flipping either would refuse its
            // own votes and diverge (same rule as skipEarlyCheckBlocks, F5).
            // singleVote (INV-1, one hash per height/phase per signer) is
            // height-gated: OFF by default, activated at a future block height in
            // history so nodes converge deterministically. qcEnforce stays off: it
            // changes vote acceptance and still needs its own flag day.
            singleVote: false,
            qcEnforce: false,

            forceFinalize: false,
            // force finalize fallback: if backoff is exhausted without quorum among
            // active leaders, fallback to force finalizing anyway.
            // WARNING: enabling fallback can create a permanent fork during network
            // partitions. When false, the chain halts until quorum is reached — safer.
            forceFinalizeFallback: false,
        },
        // 241600: only txLimits change — matches existing new_net deploy.
        //
        // IMPORTANT — read() merges history entries with a SHALLOW Object.assign,
        // so a `txLimits` entry REPLACES the whole table instead of merging key by
        // key. Writing `{28: 0}` here therefore did not "enable COMMENT_EDIT and
        // leave everything else alone": it dropped every earlier key, and a missing
        // key means ALLOWED in transaction.js. The effective table from this height
        // is the full one spelled out below.
        //
        // It is spelled out on purpose so the security-relevant decision is
        // reviewable instead of being a side effect of an absent key. The VALUES
        // are exactly what `{28: 0}` already produced, so this is behaviour
        // preserving: TRANSFER_VT (14) and TRANSFER_BW (15) are no longer
        // master-only from here, and UNSET_SIG_THRESHOLD (23) and
        // NEW_ACCOUNT_WITH_BW (24) are enabled.
        //
        // This height is FINALISED on new_net/mainnet: changing any value here
        // would make every node that revalidates these blocks reject transactions
        // it previously accepted, i.e. a consensus fork. A different policy needs a
        // NEW fork height, not an edit to this one.
        241600: {
            txLimits: {
                14: 0,
                15: 0,
                19: 0,
                23: 0,
                24: 0,
                28: 0
            }
        },
        // Hard fork at 13,325,000 (just above the resume head 13,320,067, ~4 h after
        // the resume; moved down from 13,925,000 while the chain is halted):
        // - forceFinalize: enables anti-fork safety net if consensus stalls
        // - consensusSigVersion: 2 (sorted keys) prevents key-ordering mismatches
        // - Layer S: skips[] recording + warn-mode validation + deterministic ladder
        13325000: {
            forceFinalize: true,
            consensusSigVersion: 2,
            skipRecording: true,
            skipStrict: false,
            skipGraceMs: 500,
            quorumMin: 3,
            quorumEligibility: 'lastTurn',
            // H_S: first height at which jail state exists on any node.
            jailEnabled: true,
            jailMissThreshold: 30,
            jailBlocks: 200,
            jailBackoffMax: 4,
            // R45: mainnet resume ships with the halt breaker disabled. The
            // testnet overlay can opt in explicitly; even then runHaltBreaker
            // requires a non-movable COMMIT quorum and refuses conflicting
            // COMMIT evidence (no 3/5 fallback).
            haltBreaker: false,
            haltBreakerMs: 21000,
            leaderStandbys: 5
        },
        // Q1-fix: restore the transaction limits that the 241,600 entry dropped.
        //
        // `read()` merges history with a shallow Object.assign, so the 241,600
        // entry (which only named type 28) replaced the whole table and left
        // TRANSFER_VT (14) / TRANSFER_BW (15) unrestricted and
        // UNSET_SIG_THRESHOLD (23) / NEW_ACCOUNT_WITH_BW (24) enabled. That entry
        // is finalised, so the correction has to be a NEW fork height rather than
        // an edit: changing 241,600 would make every node revalidating those blocks
        // reject transactions it already accepted.
        //
        // Height: 2 days after the halt head 13,320,067 at 3 s per block
        // (57,600 blocks), rounded up to the next epoch boundary because every
        // other fork height is a multiple of `leaders` and the epoch schedule is
        // regenerated exactly at `height % leaders === 0`.
        //   13,320,067 + 57,600 = 13,377,667 -> 13,377,670
        //
        // The table is spelled out in full on purpose: a partial entry here would
        // drop the keys it omits, which is exactly the defect being corrected.
        // COMMENT_EDIT (28) stays enabled - that part of the 241,600 change was
        // intended and is not reverted.
        13377670: {
            txLimits: {
                14: 2,
                15: 2,
                19: 0,
                23: 1,
                24: 1,
                28: 0
            }
        },
        // Layer H flag day: strict skips validation + standby promotion.
        // Effective rotation change applies at the first epoch boundary >= H_standby.
        13400000: {
            skipStrict: true,
            standbyEnabled: true,
            canonicalLeaderOrder: true
        },
        // S1' single-vote (INV-1): one hash per (height, phase) per signer.
        // Height-gated so activation is deterministic and coordinated across nodes.
        14000000: {
            singleVote: true
        }
    },
    read: (blockNum) => {
        // NOTE: entries are merged with a SHALLOW Object.assign. A key whose value
        // is a plain object (txLimits, activation gates, …) is REPLACED wholesale
        // by a later history entry, never merged key by key. Spell the full object
        // out in that entry, or the keys you omit silently fall back to their
        // default (and for txLimits, a missing type means ALLOWED).
        let finalConfig = {}
        let latestHf = 0
        const historyKeys = Object.keys(config.history).map(Number)
        for (let hi = 0; hi < historyKeys.length; hi++) {
            const key = historyKeys[hi]
            if (blockNum >= key) {
                if (blockNum === key && blockNum !== 0)
                    logr.info('Hard Fork #'+key)
                Object.assign(finalConfig, config.history[key])
                latestHf = key
            } else {
                if (config.history[key].ecoBlocks > finalConfig.ecoBlocks
                && config.history[key].ecoBlocks - finalConfig.ecoBlocks >= key-blockNum)
                    finalConfig.ecoBlocksIncreasesSoon = config.history[key].ecoBlocks
                
                break
            }
        }
        if (typeof cache !== 'undefined' && cache.state && cache.state[1]) {
            let govConfig = cache.state[1]
            let allowedKeys = Object.values(config.history).flatMap(h => Object.keys(h))
            allowedKeys.push('_id')
            Object.keys(govConfig).forEach(k => {
                const override = govConfig[k]
                if (override && typeof override === 'object' && typeof override.effectiveBlock === 'number' && Object.prototype.hasOwnProperty.call(override, 'value')
                    && override.effectiveBlock >= latestHf
                    && allowedKeys.indexOf(k) !== -1)
                    finalConfig[k] = override.value
            })
        }
        
        // main.js assigns the global `config` to the result of read(0); other
        // modules (leaderHealth, consensus) still need the activation/read
        // helpers after that assignment. Keep them non-enumerable so config
        // iteration/serialization sees only consensus parameters.
        Object.defineProperties(finalConfig, {
            read: { value: config.read, enumerable: false },
            activationHeight: { value: config.activationHeight, enumerable: false },
            history: { value: config.history, enumerable: false }
        })
        return finalConfig
    },
    // Deterministic activation height for a boolean chain rule. Derived only
    // from `history` — chain data shared by every node (including CONFIG_OVERLAY
    // when a whole testnet uses one), never from env vars, wall clock or node
    // local state. The H1/H2 gates use this instead of testing a bare boolean,
    // which could otherwise be true on one node and false on another.
    activationHeight: (key) => {
        const keys = Object.keys(config.history).map(Number).sort((a, b) => a - b)
        for (let i = 0; i < keys.length; i++)
            if (config.history[keys[i]][key] === true) return keys[i]
        return Infinity
    }
}

// Optional runtime config overlay.
//
// The docker testnet / drill suite needs a slightly different fork schedule
// (Layer S/H active from block 10, extra master-DAO txs, more leader votes)
// than mainnet. It used to get it by rewriting this file at container start —
// which is destructive when src/ is bind-mounted (it edited the developer's
// working copy and could leak testnet-only fork heights into mainnet runs).
//
// Instead the testnet writes a JSON overlay and points CONFIG_OVERLAY at it.
// Unset (production) => nothing is read, behaviour is bit-identical.
const applyConfigOverlay = () => {
    if (!process.env.CONFIG_OVERLAY) return
    const fs = require('fs')
    try {
        // Fail loudly: a node missing the overlay would run a different fork
        // schedule from its peers (silent consensus divergence).
        if (!fs.existsSync(process.env.CONFIG_OVERLAY))
            throw new Error('CONFIG_OVERLAY is set but missing: ' + process.env.CONFIG_OVERLAY)
        const overlay = JSON.parse(fs.readFileSync(process.env.CONFIG_OVERLAY, 'utf8'))
        if (overlay && overlay.history && typeof overlay.history === 'object')
            for (const height of Object.keys(overlay.history)) {
                const base = config.history[height] || {}
                config.history[height] = Object.assign({}, base, overlay.history[height])
            }
    } catch (e) {
        console.error('Failed to load CONFIG_OVERLAY ' + process.env.CONFIG_OVERLAY + ': ' + e.message)
        process.exit(1)
    }
}

applyConfigOverlay()

module.exports = config
