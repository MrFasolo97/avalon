const crypto = require('crypto')
const { randomBytes } = crypto
const secp256k1 = require('secp256k1')
const bs58 = require('base-x')(config.b58Alphabet)
const series = require('run-series')
const cloneDeep = require('clone-deep')
const fs = require('fs')
const path = require('path')
const SerialQueue = require('./serialQueue')
const dao = require('./dao')
const daoMaster = require('./daoMaster')
const transaction = require('./transaction.js')
const notifications = require('./notifications.js')
const txHistory = require('./txHistory')
const blocks = require('./blocks')
const stateSnapshot = require('./stateSnapshot')
const leaderHealth = require('./leaderHealth')
const GrowInt = require('growint')
const default_replay_output = 100
const replay_output = process.env.REPLAY_OUTPUT || default_replay_output
// Temporal check bypass for specific block heights during migrations/forks.
// Authority is config.skipEarlyCheckBlocks (chain data, identical on every node).
// The old per-node SKIP_EARLY_CHECK_BLOCKS env var is deprecated and ignored: it
// let two nodes disagree on block validity at that height (F5, plan §2.2).
if (process.env.SKIP_EARLY_CHECK_BLOCKS && typeof logr !== 'undefined')
    logr.warn('SKIP_EARLY_CHECK_BLOCKS is deprecated and ignored — set '
        + 'skipEarlyCheckBlocks in config.history instead (consensus parameter)')
const max_batch_blocks = 10000
// R37 follow-up: bound a block/state persist so a starved Mongo cannot wedge the
// serial apply queue indefinitely. A received block that never finishes its
// write keeps the whole chain behind it; aborting the operation lets the recovery
// retry path run. The retry is idempotent (the duplicate insert is resumed below).
const persistMaxMs = require('./persistTimeout').persistMaxMs()

class Block {
    constructor(index, phash, timestamp, txs, miner, missedBy, dist, burn, signature, hash, skips) {
        this._id = index
        this.phash = phash.toString()
        this.timestamp = timestamp
        this.txs = txs
        this.miner = miner
        if (missedBy) this.missedBy = missedBy
        if (skips && skips.length) this.skips = skips
        if (dist) this.dist = dist
        if (burn) this.burn = burn
        this.hash = hash
        this.signature = signature
    }
}

let chain = {
    blocksToRebuild: [],
    restoredBlocks: 0,
    schedule: null,
    recentBlocks: [],
    // H2: one block at a time, in FIFO order. Recovery, the pending-block timer,
    // local finalisation and force-finalize can all submit the same height
    // concurrently; this queue is the single serialization point for the whole
    // validate → execute → persist → commit path.
    applyQueue: new SerialQueue(),
    // R39: the block whose apply did not complete (storage or state flush failed).
    // It carries the phases already done and a copy of the staged cache write set,
    // so a retry of the SAME block resumes instead of re-executing transactions
    // and bookkeeping (which would double balances, rewards, streaks and IDs).
    // A different hash at the same height is a fork and is reported as such.
    pendingApply: null,
    worker: null,
    workerPending: false,
    // Set by p2p when a recovery batch finishes. A node that just caught up
    // must not immediately mine from its (freshly rebuilt) head: a backup may
    // already have proposed a candidate for the next height while we were
    // offline. Mining from that stale view creates a competing block and a
    // 4-4 split that the forward-only recovery cannot heal (F8).
    lastCatchUpAt: 0,
    markCatchUp: () => {
        chain.lastCatchUpAt = Date.now()
    },
    recentTxs: {},
    getNewKeyPair: () => {
        let privKey, pubKey
        do {
            privKey = randomBytes(config.randomBytesLength)
            pubKey = secp256k1.publicKeyCreate(privKey)
        } while (!secp256k1.privateKeyVerify(privKey))
    
        return {
            pub: bs58.encode(pubKey),        
            priv: bs58.encode(privKey)
        }
    },
    getGenesisBlock: () => {
        return new Block(
            0,
            '0',
            0,
            [],
            config.masterName,
            null,
            null,
            null,
            '0000000000000000000000000000000000000000000000000000000000000000',
            config.originHash
        )
    },
    prepareBlock: () => {
        let previousBlock = chain.getLatestBlock()
        let nextIndex = previousBlock._id + 1
        let nextTimestamp = new Date().getTime()
        // grab all transactions and sort by ts
        let txs = []
        let mempool = transaction.pool.sort(function(a,b){return a.ts-b.ts})
        const maxPerSender = Math.max(1, Math.floor(config.maxTxPerBlock / 10))
        // pass 1: at most 1 tx per unique sender (fairness)
        loopOne:
        for (let i = 0; i < mempool.length; i++) {
            if (txs.length === config.maxTxPerBlock)
                break
            for (let y = 0; y < txs.length; y++)
                if (txs[y].sender === mempool[i].sender)
                    continue loopOne
            txs.push(mempool[i])
        }

        // pass 2: fill remaining slots with a per-sender cap
        const senderCounts = {}
        loopTwo:
        for (let i = 0; i < mempool.length; i++) {
            if (txs.length === config.maxTxPerBlock)
                break
            for (let y = 0; y < txs.length; y++)
                if (txs[y].hash === mempool[i].hash)
                    continue loopTwo
            const sender = mempool[i].sender || 'unknown'
            senderCounts[sender] = (senderCounts[sender] || 0) + 1
            if (senderCounts[sender] > maxPerSender)
                continue loopTwo
            txs.push(mempool[i])
        }
        txs = txs.sort(function(a,b){return a.ts-b.ts})
        transaction.removeFromPool(txs)
        // Layer S/H: attach our skip attestation here, before canMineBlock()
        // pre-validates the block. The ladder only depends on (height, schedule,
        // recentBlocks) which are unchanged between prepareBlock() and mineBlock(),
        // so the strict "backup miner must attest skips" rule was rejecting every
        // single block a node tried to mine as a backup (permanent stall whenever
        // the scheduled leader was late/down).
        const ladder = chain.leaderLadder(nextIndex)
        const myPos = ladder.indexOf(process.env.NODE_OWNER)
        const skips = myPos > 0 ? ladder.slice(0, myPos) : null
        // NOTE: do NOT create the block first and append missedBy/skips afterwards.
        // blockHashSerialization 2 hashes JSON.stringify(block), so the insertion
        // order of the optional fields is part of the signed payload. Passing them
        // through the constructor (fixed order: missedBy, skips, dist, burn) keeps
        // the producer's serialization identical to the one every validator
        // rebuilds from the wire/DB.
        return new Block(nextIndex, previousBlock.hash, nextTimestamp, txs,
            process.env.NODE_OWNER, skips ? skips[0] : null, null, null, null, null, skips)
    },
    hashAndSignBlock: (block) => {
        // Hash the canonical form (hash/signature removed): that is exactly what
        // isValidHashAndSignature() recomputes on every validator, so signing any
        // other serialization makes the block unverifiable by everyone else.
        let nextHash = chain.calculateHashForBlock(block, true)
        let signature = secp256k1.ecdsaSign(Buffer.from(nextHash, 'hex'), bs58.decode(process.env.NODE_OWNER_PRIV))
        signature = bs58.encode(signature.signature)
        return new Block(block._id, block.phash, block.timestamp, block.txs, block.miner, block.missedBy, block.dist, block.burn, signature, nextHash, block.skips)
    },
    canMineBlock: (cb) => {
        if (chain.shuttingDown) {
            cb(true, null); return
        }
        let newBlock = chain.prepareBlock()
        // run the transactions and validation
        // pre-validate our own block (not the hash and signature as we dont have them yet)
        // nor transactions because we will filter them on execution later
        chain.isValidNewBlock(newBlock, false, false, function(isValid) {
            if (!isValid) {
                cb(true, newBlock); return
            }
            cb(null, newBlock)
        })
    },
    mineBlock: (cb) => {
        if (chain.shuttingDown) return
        chain.canMineBlock(function(err, newBlock) {
            if (err) {
                cb(true, newBlock); return
            }

            // One self-mined candidate per height. `prepareBlock()` gives every
            // attempt a fresh timestamp (hence a hash), so a leader that cannot
            // finalise minted a new candidate on every worker tick: possBlocks
            // filled with colliding candidates of one miner, `isBestCandidate()`
            // ranked by timestamp picked the OLDEST (fewest votes), and the
            // height stalled waiting for a quorum that candidate could never get.
            //
            // R20: count only votes from OTHER nodes. endRound() records the
            // producer's own name in possBlock[round] as soon as it broadcasts,
            // so a raw length is almost always >= 1 and the cap could never fire
            // — the candidate was never replaced, even when nobody else had seen
            // it. Our own vote proves nothing about network acceptance.
            const ownHeight = newBlock._id
            const own = consensus.possBlocks.find(function(pb) {
                return pb && pb.block && pb.block._id === ownHeight
                    && pb.block.miner === process.env.NODE_OWNER
            })
            if (own) {
                const me = process.env.NODE_OWNER
                let peerVotes = 0
                for (let r = 0; r < config.consensusRounds; r++)
                    if (Array.isArray(own[r]))
                        for (let v = 0; v < own[r].length; v++)
                            if (own[r][v] !== me) peerVotes++
                if (peerVotes > 0) {
                    // Someone else already voted for it: it is a real candidate
                    // the network may still finalise, so keep it. R20: re-broadcast
                    // instead of returning silently — a peer that restarted lost
                    // its in-memory candidates, and without this re-send the height
                    // could stall with a proposal only half the network knows.
                    logr.debug('mineBlock: own candidate for ' + ownHeight
                        + ' has ' + peerVotes + ' peer vote(s); keeping and re-broadcasting it')
                    if (!p2p.recovering && p2p.broadcastBlock)
                        p2p.broadcastBlock(own.block)
                    cb(null, newBlock)
                    return
                }
                // Only our own vote (or none): nobody else has seen it, so
                // replacing it cannot lose a live quorum.
                consensus.possBlocks = consensus.possBlocks.filter(function(pb) {
                    return !(pb && pb.block && pb.block._id === ownHeight
                        && pb.block.miner === process.env.NODE_OWNER)
                })
                logr.debug('mineBlock: replacing own candidate for ' + ownHeight
                    + ' (no peer votes)')
            }

            // at this point transactions in the pool seem all validated
            // BUT with a different ts and without checking for double spend
            // so we will execute transactions in order and revalidate after each execution
            chain.executeBlockTransactions(newBlock, true, function(validTxs, distributed, burned) {
                cache.rollback()
                dao.resetID()
                daoMaster.resetID()
                // always record the failure of others
                const finalHeight = newBlock._id
                const ladder = chain.leaderLadder(finalHeight)
                const myPos = ladder.indexOf(process.env.NODE_OWNER)
                let skips = null
                let missedBy = null
                if (myPos > 0) {
                    skips = ladder.slice(0, myPos)
                    missedBy = skips[0]
                } else {
                    const scheduled = chain.schedule.shuffle[(finalHeight-1)%config.leaders]
                    // fallback for the legacy field only
                    if (scheduled && scheduled.name !== process.env.NODE_OWNER)
                        missedBy = scheduled.name
                }

                // Rebuild the block instead of mutating it: the field order is part
                // of the v2 hash (JSON.stringify), so dist/burn/missedBy/skips must
                // be inserted in constructor order on the producer as well.
                newBlock = new Block(finalHeight, newBlock.phash, newBlock.timestamp, validTxs,
                    newBlock.miner, missedBy, distributed, burned, null, null, skips)

                // hash and sign the block with our private key
                newBlock = chain.hashAndSignBlock(newBlock)
                
                // push the new block to consensus possible blocks
                // and go straight to end of round 0 to skip re-validating the block
                let possBlock = {
                    block: newBlock
                }
                for (let r = 0; r < config.consensusRounds; r++)
                    possBlock[r] = []

                logr.debug('Mined a new block, proposing to consensus')

                // own vote is recorded and broadcast by endRound()
                consensus.possBlocks.push(possBlock)
                if (config.forceFinalize)
                    consensus.scheduleForceFinalize()
                consensus.endRound(0, newBlock)
                cb(null, newBlock)
            })
        })
    },
    // R39: snapshot the staged cache write set (the documents that a flush would
    // write) so it survives the caller's cache.rollback() and can be replayed on
    // a same-block retry without re-executing the transactions.
    captureStagedCache: () => {
        const docs = {}
        const addDoc = (collection, key) => {
            if (!collection || key === undefined || !cache[collection]) return
            if (cache[collection][key] === undefined) return
            if (!docs[collection]) docs[collection] = {}
            docs[collection][key] = cloneDeep(cache[collection][key])
        }
        for (const collection of Object.keys(cache.copy || {}))
            for (const key of Object.keys(cache.copy[collection] || {}))
                addDoc(collection, key)
        for (const change of (cache.changes || []))
            addDoc(change.collection, change.query && change.query[cache.keyByCollection(change.collection)])
        return {
            changes: cloneDeep(cache.changes || []),
            inserts: cloneDeep(cache.inserts || []),
            copy: cloneDeep(cache.copy || {}),
            docs: docs,
            leaderChanges: cloneDeep(cache.leaderChanges || []),
            leaders: cloneDeep(cache.leaders || {})
        }
    },
    restoreStagedCache: (staged) => {
        if (!staged) return
        cache.changes = cloneDeep(staged.changes || [])
        cache.inserts = cloneDeep(staged.inserts || [])
        cache.copy = cloneDeep(staged.copy || {})
        cache.leaderChanges = cloneDeep(staged.leaderChanges || [])
        cache.leaders = cloneDeep(staged.leaders || {})
        for (const collection of Object.keys(staged.docs || {}))
            for (const key of Object.keys(staged.docs[collection]))
                cache[collection][key] = cloneDeep(staged.docs[collection][key])
        // rollback() deleted the inserted documents; put them back so the retry
        // flushes the same full write set.
        for (const insert of (staged.inserts || [])) {
            const key = cache.keyByCollection(insert.collection)
            cache[insert.collection][insert.document[key]] = cloneDeep(insert.document)
        }
    },
    clearPendingApply: () => {
        chain.pendingApply = null
    },
    blockConflictError: (height) => {
        const e = new Error('conflicting block at height ' + height)
        e.conflict = true
        return e
    },
    // R39: persist the block idempotently. A retry after a failed flush finds the
    // block already in the BSON store (whose height advanced) or in Mongo (whose
    // insert succeeded); the same hash is a no-op, a different hash is a fork.
    // This is the guard that used to `process.exit(1)` inside blocks.appendBlock.
    persistBlock: async (block) => {
        if (blocks.isOpen) {
            if (block._id <= blocks.height) {
                let existing = null
                try { existing = blocks.read(block._id) } catch (e) { existing = null }
                if (!existing)
                    throw new Error('block store has no block #' + block._id + ' below its height')
                if (existing.hash && block.hash && existing.hash !== block.hash)
                    throw chain.blockConflictError(block._id)
                logr.debug('block #' + block._id + ' already in the BSON store — resuming')
                return false
            }
            if (block._id !== blocks.height + 1)
                throw new Error('block #' + block._id + ' is not the next block store height #'
                    + (blocks.height + 1))
            blocks.appendBlock(block)
            return true
        }
        let existing = await db.collection('blocks').findOne(
            { _id: block._id }, { projection: { hash: 1 }, maxTimeMS: persistMaxMs })
        if (existing) {
            if (existing.hash && block.hash && existing.hash !== block.hash)
                throw chain.blockConflictError(block._id)
            logr.debug('block #' + block._id + ' already persisted — resuming')
            return false
        }
        try {
            await db.collection('blocks').insertOne(block, { maxTimeMS: persistMaxMs })
            return true
        } catch (e) {
            if (e && e.code === 11000) {
                const again = await db.collection('blocks').findOne(
                    { _id: block._id }, { projection: { hash: 1 }, maxTimeMS: persistMaxMs })
                if (again && again.hash && block.hash && again.hash === block.hash)
                    return false
                throw chain.blockConflictError(block._id)
            }
            throw e
        }
    },
    // R39: startup reconciliation for an apply interrupted after the block was
    // stored but before the state flush completed. The durable marker
    // (`state.appliedHead`) is behind the block-store head. A partial flush
    // cannot be undone by re-executing the block on top of it, so a verified
    // checkpoint at/below the marker is required: restore it and replay the
    // canonical blocks up to the store head. Fail closed when no checkpoint is
    // available rather than risk double-applying balances or rewards.
    reconcileIncompleteApply: async ({ blockStoreHead, appliedHead, restoreSnapshot, replay }) => {
        if (!Number.isInteger(appliedHead) || !Number.isInteger(blockStoreHead)
            || blockStoreHead <= appliedHead)
            return { action: 'none', head: blockStoreHead }
        if (typeof restoreSnapshot !== 'function' || typeof replay !== 'function')
            throw new Error('incomplete apply at #' + blockStoreHead + ' but no checkpoint restore is available')
        const snapshotHeight = await restoreSnapshot(appliedHead)
        if (!Number.isInteger(snapshotHeight))
            throw new Error('no verified state checkpoint at or below #' + appliedHead)
        await replay(snapshotHeight + 1, blockStoreHead)
        return { action: 'replayed', from: snapshotHeight, head: blockStoreHead }
    },
    validateAndAddBlock: (newBlock, revalidate, cb, opts) => {
        // when we receive an outside block and check whether we should add it to our chain or not
        // H2: the whole path mutates shared state (head, cache, tx pool) and is
        // entered from several async sources at once. Run it strictly one block
        // at a time so a concurrent recovery/consensus call cannot validate
        // against the same head and persist the same height twice.
        const done = (err, block) => {
            if (typeof cb === 'function') cb(err, block || newBlock)
        }
        if (chain.shuttingDown) {
            done(new Error('node is shutting down'))
            return
        }
        chain.applyQueue.run(() => new Promise((resolve, reject) => {
            // We may have waited in the queue while shutdown started.
            if (chain.shuttingDown) {
                reject(new Error('node is shutting down'))
                return
            }

            // R39: resolve a height we already hold BEFORE validation/execution.
            // The old duplicate check lived inside addBlock, after the block's
            // transactions and bookkeeping had already run again. recentBlocks
            // covers the normal duplicate (head/window); BSON covers the store.
            // For Mongo, a height at/below the head outside the window is
            // rejected by isValidNewBlock as "not next", so it never executes.
            const appliedHead = chain.getLatestBlock()
            if (appliedHead && newBlock._id <= appliedHead._id) {
                let existing = null
                for (let i = chain.recentBlocks.length - 1; i >= 0; i--)
                    if (chain.recentBlocks[i] && chain.recentBlocks[i]._id === newBlock._id) {
                        existing = chain.recentBlocks[i]
                        break
                    }
                if (!existing && blocks.isOpen && newBlock._id <= blocks.height)
                    try { existing = blocks.read(newBlock._id) } catch (e) { existing = null }
                if (existing) {
                    if (existing.hash && newBlock.hash && existing.hash !== newBlock.hash) {
                        chain.pendingApply = null
                        reject(chain.blockConflictError(newBlock._id))
                        return
                    }
                    logr.debug('block #' + newBlock._id + ' already applied — skipping duplicate')
                    chain.pendingApply = null
                    resolve(newBlock)
                    return
                }
            }

            // R39: resolve an interrupted apply BEFORE validating/executing again.
            // The cursor is keyed by height AND hash:
            //  - same block: resume the storage/flush from the staged write set;
            //  - different hash: a fork, reported to the existing divergence path;
            //  - different height: the previous attempt was abandoned, drop it.
            const previous = chain.pendingApply
            let resume = false
            if (previous && previous.height === newBlock._id) {
                if (previous.hash !== newBlock.hash) {
                    chain.pendingApply = null
                    reject(chain.blockConflictError(newBlock._id))
                    return
                }
                resume = true
            } else if (previous)
                chain.pendingApply = null
            if (!resume)
                chain.pendingApply = {
                    height: newBlock._id,
                    hash: newBlock.hash,
                    executed: false,
                    bookkept: false,
                    stored: false,
                    staged: null
                }
            else if (previous.staged) {
                // The caller may have run cache.rollback() between attempts.
                // Restore the exact write set that was staged before the failed
                // flush so the retry writes the real state, not the rolled-back one.
                chain.restoreStagedCache(previous.staged)
                previous.staged = null
            }

            const fail = (err) => {
                // Invalid block/transactions are not retryable: discard the
                // partial in-memory effects and the journal.
                try { cache.rollback() } catch (e) {}
                chain.pendingApply = null
                reject(err)
            }

            const finish = () => {
                const adding = chain.addBlock(newBlock, function(err) {
                    // H2: a failed persist used to be reported as success to
                    // consensus/P2P, which then cleared their buffers and
                    // believed the block was applied.
                    if (err) {
                        // A storage/flush failure is retryable: keep the journal
                        // (and its staged write set) for the same-block retry.
                        reject(err)
                        return
                    }
                    // and broadcast to peers (if not replaying)
                    if (!p2p.recovering)
                        p2p.broadcastBlock(newBlock)

                    // process notifications and leader stats (non blocking)
                    notifications.processBlock(newBlock)

                    // emit event to confirm new transactions in the http api
                    if (!p2p.recovering)
                        for (let i = 0; i < newBlock.txs.length; i++)
                            transaction.eventConfirmation.emit(newBlock.txs[i].hash)

                    resolve(newBlock)
                })
                // addBlock is async: an exception outside its own try/catch
                // must not leave this promise pending forever.
                if (adding && typeof adding.catch === 'function') adding.catch(reject)
            }

            // Transactions and bookkeeping already ran on the previous attempt:
            // do not execute them again (balances, rewards, jail, IDs).
            if (resume && chain.pendingApply.executed) {
                finish()
                return
            }
            // A previous attempt failed before finishing execution; undo whatever
            // its partial execution staged, then run the block from a clean cache.
            if (resume)
                try { cache.rollback() } catch (e) {}

            chain.isValidNewBlock(newBlock, revalidate, false, function(isValid) {
                if (!isValid) {
                    fail(new Error('invalid block #' + (newBlock && newBlock._id)))
                    return
                }

                // straight execution
                chain.executeBlockTransactions(newBlock, revalidate, function(validTxs, distributed, burned) {
                    // if any transaction is wrong, thats a fatal error
                    if (newBlock.txs.length !== validTxs.length) {
                        logr.error('Invalid tx(s) in block')
                        fail(new Error('Invalid tx(s) in block')); return
                    }

                    // error if distributed or burned computed amounts are different than the reported one
                    let blockDist = newBlock.dist || 0
                    if (blockDist !== distributed) {
                        logr.error('Wrong dist amount', blockDist, distributed)
                        fail(new Error('Wrong dist amount')); return
                    }
                    let blockBurn = newBlock.burn || 0
                    if (blockBurn !== burned) {
                        logr.error('Wrong burn amount', blockBurn, burned)
                        fail(new Error('Wrong burn amount')); return
                    }

                    // add txs to recents
                    chain.addRecentTxsInBlock(newBlock.txs)

                    // remove all transactions from this block from our transaction pool
                    transaction.removeFromPool(newBlock.txs)

                    chain.pendingApply.executed = true
                    finish()
                })
            }, opts)
        })).then(
            (block) => done(null, block),
            (err) => done(err)
        )
    },
    addRecentTxsInBlock: (txs = []) => {
        for (let t = 0; t < txs.length; t++)
            chain.recentTxs[txs[t].hash] = txs[t]
    },
    pendingBlocks: [],
    pendingBlockTimer: null,
    addPendingBlock: (block) => {
        if (!block || !block.hash) return
        for (let i = 0; i < chain.pendingBlocks.length; i++)
            if (chain.pendingBlocks[i].block.hash === block.hash)
                return
        if (chain.pendingBlocks.length >= 100) {
            logr.warn('Pending block queue at capacity, dropping oldest')
            chain.pendingBlocks.shift()
        }
        chain.pendingBlocks.push({ block: block, added: new Date().getTime() })
        chain.schedulePendingBlocks()
    },
    schedulePendingBlocks: () => {
        if (chain.pendingBlockTimer) return
        if (chain.pendingBlocks.length === 0) return
        const next = chain.pendingBlocks[0].block.timestamp - new Date().getTime()
        const delay = Math.max(50, Math.min(next, 5000))
        chain.pendingBlockTimer = setTimeout(() => {
            chain.pendingBlockTimer = null
            chain.processPendingBlocks()
        }, delay)
    },
    processPendingBlocks: () => {
        if (chain.pendingBlocks.length === 0) return
        const now = new Date().getTime()
        const kept = []
        for (const item of chain.pendingBlocks) {
            // Drop stale entries: if it was ever going to validate it would have
            // done so quickly after its timestamp (pendingBlockMaxMs, plan §5.4).
            if (item.added + (config.pendingBlockMaxMs || 30000) < now) {
                logr.debug('Dropping stale pending block ' + item.block._id + '#'
                    + String(item.block.hash || '??').substr(0, 8))
                continue
            }
            // If still too far in the future, keep it.
            if (item.block.timestamp > now + config.maxDrift) {
                kept.push(item)
                continue
            }
            // Try to validate it now. If it is the next block, add it.
            chain.isValidNewBlock(item.block, true, true, function(isValid) {
                if (isValid && item.block._id === chain.getLatestBlock()._id + 1 && p2p && p2p.addRecursive)
                    p2p.addRecursive(item.block)
                else if (!isValid)
                    // Guard the hash: a queued block can be malformed (a peer
                    // relayed a partial one), and `.substr` on undefined killed
                    // the node here — same class as the FF-resolver crash.
                    logr.debug('Pending block ' + item.block._id + '#'
                        + String(item.block.hash || '??').substr(0, 8) + ' still invalid')
            })
        }
        chain.pendingBlocks = kept
        chain.schedulePendingBlocks()
    },
    minerWorker: (block) => {
        if (p2p.recovering) return
        clearTimeout(chain.worker)
        chain.workerPending = false

        if (chain.schedule.shuffle.length === 0) {
            logr.fatal('All leaders gave up their stake? Chain is over')
            process.exit(1)
        }

        const height = block._id + 1
        const ladder = chain.leaderLadder(height)
        const pos = ladder.indexOf(process.env.NODE_OWNER)
        if (pos === -1) return

        let mineInMs = (pos + 1) * config.blockTime
        if (pos > 0) mineInMs += config.skipGraceMs || 0

        mineInMs -= (new Date().getTime()-block.timestamp)
        mineInMs += 20
        logr.debug('Trying to mine in '+mineInMs+'ms (ladder pos '+pos+')')
        consensus.observer = false
        // A node that JUST finished recovery has a STALE VIEW: a backup may have
        // already proposed the next height while we were offline. Gate the
        // one-proposer and pending_head checks on that BOUNDED grace window only.
        // Using the permanent `chainHalted` state instead would make every node
        // yield forever on a stale, unfinalisable possBlock (e.g. one held by an
        // observer) and deadlock the chain after an all-leaders-down restart.
        const catchUpGraceMs = config.blockTime * config.leaders
        const recentCatchUp = chain.lastCatchUpAt > 0
            && (Date.now() - chain.lastCatchUpAt) < catchUpGraceMs
        const chainHalted = (new Date().getTime() - block.timestamp) > config.blockTime * config.leaders
        if (mineInMs < config.blockTime/2) {
            // Giving up the slot is only safe if somebody else can take it.
            // With no other miner in the recent history (genesis, a 1-node
            // testnet, or a network where the others are down) this return
            // stops the chain permanently: the next scheduled slot belongs
            // to the same node, and it will be late again.
            const recent = chain.recentBlocks.slice(-2*config.leaders)
            const othersProducing = recent.some(b => b.miner && b.miner !== process.env.NODE_OWNER)
            // If the head itself is stale the chain is HALTED: nobody else is
            // going to produce instead of us, so giving up the slot here (the D3
            // fix for a healthy chain) would freeze it forever. Mine anyway.
            if (chainHalted) {
                // Head is old: the ladder timing is meaningless (every slot is
                // already "due"). Instead of making the backups give up — which
                // froze the chain forever whenever the scheduled leader was down
                // — stagger them by position (pos*blockTime from now) and let the
                // one-proposer check in the timer callback make later backups
                // yield once an earlier one produced. That keeps ONE candidate per
                // round (no scatter) while letting a backup take over when the
                // scheduled leader is absent.
                // A recent catch-up is a STALE VIEW: give in-flight candidates
                // time to arrive before proposing from the freshly rebuilt head.
                const stallMs = recentCatchUp ? catchUpGraceMs : 20
                mineInMs = stallMs + pos * config.blockTime
                logr.warn((recentCatchUp ? 'Recent catch-up' : 'Chain halted')
                    + ' (head is old): '
                    + (pos === 0 ? 'scheduled leader' : 'backup pos ' + pos)
                    + (recentCatchUp
                        ? ' staggering in ' + mineInMs + 'ms to avoid a stale-head fork'
                        : ' will try to mine'))
            } else if (othersProducing) {
                logr.warn('Slow performance detected, will not try to mine next block')
                return
            } else {
                logr.warn('Slow performance detected and no other leader is producing: mining anyway')
                // keep the computed delay: it lands the block exactly on
                // prev.timestamp + blockTime. Clamping to "now" would produce a
                // block that is too early and be rejected by validation.
                mineInMs = Math.max(mineInMs, 20)
            }
        }
        chain.workerPending = true
        chain.worker = setTimeout(function(){
            chain.workerPending = false
            // One proposer per round: a BACKUP proposes only if no candidate block
            // for this height has been seen yet — i.e. the leader's (and earlier
            // backups') slots are proven empty. A node inside its POST-CATCH-UP
            // GRACE window applies the same rule even at ladder position 0: a
            // backup may have filled the slot while we were offline, and
            // proposing from that stale view would create a competing block.
            const candidateSeen = (pos > 0 || recentCatchUp) && consensus.possBlocks.some(function(pb) {
                return pb && pb.block && pb.block._id === height
            })
            if (candidateSeen) {
                logr.debug('one-proposer: candidate for ' + height + ' already seen; '
                    + (pos > 0 ? 'backup pos ' + pos : 'recently recovered leader') + ' yields')
                return
            }
            // A peer may be holding a candidate for this height that we have not
            // received yet (it was produced while we were catching up). Its
            // NODE_STATUS advertises `pending_head`; during the grace window we
            // yield instead of mining from a view we know is behind. The check is
            // deliberately bounded to the grace window: after it expires we MUST
            // propose again, otherwise a stale unfinalisable candidate would
            // freeze the chain forever (all-leaders-down recovery deadlock).
            // R43: a peer's `pending_head` is an untrusted hint too. Only a
            // status within the time/height plausibility budget may make this
            // node yield; an implausible claim must never stop production.
            if (recentCatchUp && p2p.sockets && p2p.sockets.some(function(ws) {
                return ws && ws.node_status
                    && (!p2p.isPeerPendingHeadPlausible
                        || p2p.isPeerPendingHeadPlausible(ws.node_status))
                    && ws.node_status.pending_head >= height
            })) {
                logr.warn('Recently recovered node yields: a peer already has a candidate for ' + height)
                return
            }
            chain.mineBlock(function(error, finalBlock) {
                if (error)
                    logr.warn('miner worker trying to mine but couldnt', finalBlock)
            })
        }, mineInMs)
    },
    addBlock: async (block, cb) => {
        // R39: resuming an interrupted apply. The journal is keyed by height AND
        // hash: the same block resumes without re-running the bookkeeping, a
        // different block at that height is a fork and is reported as such.
        const pending = chain.pendingApply
            && chain.pendingApply.height === block._id
            && chain.pendingApply.hash === block.hash ? chain.pendingApply : null
        // A block can reach addBlock twice: once when it is finalised locally
        // and again from the P2P recovery query for the same height. Inserting
        // it twice crashed the node with E11000 (an unhandled promise
        // rejection). Treat the already-persisted identical block as a no-op;
        // a DIFFERENT block at the same height is a real fork and must fail.
        // Fast path: the head and the recentBlocks window are already in RAM,
        // so the usual duplicate (same height as the local head, arriving from
        // the recovery query right after local finalisation) costs no DB read.
        const head = chain.getLatestBlock ? chain.getLatestBlock() : null
        if (head && block._id <= head._id) {
            let existing = null
            for (let i = chain.recentBlocks.length - 1; i >= 0; i--)
                if (chain.recentBlocks[i]._id === block._id) {
                    existing = chain.recentBlocks[i]
                    break
                }
            if (!existing && blocks.isOpen && block._id <= blocks.height)
                existing = blocks.read(block._id)
            if (existing) {
                if (existing.hash && block.hash && existing.hash !== block.hash) {
                    logr.error('conflicting block at height ' + block._id + ' — refusing duplicate')
                    chain.pendingApply = null
                    cb(chain.blockConflictError(block._id)); return
                }
                logr.debug('block #' + block._id + ' already in memory — skipping duplicate')
                chain.pendingApply = null
                cb(null, block); return
            }
            // Not in the in-memory window (a very old height): fall through to
            // the DB read below instead of appending a duplicate.
        }

        // R39: idempotent block storage. On a retry after a failed flush the
        // BSON height (or the Mongo document) is already there; persistBlock
        // verifies the hash instead of calling process.exit / re-inserting.
        if (!pending || !pending.stored)
            try {
                await chain.persistBlock(block)
                if (pending) pending.stored = true
            } catch (e) {
                if (e && e.conflict) {
                    logr.error(e.message + ' — refusing duplicate insert')
                    chain.pendingApply = null
                    cb(e); return
                }
                logr.error('could not persist block #' + block._id + ': ' + (e && e.message))
                if (pending) pending.staged = chain.captureStagedCache()
                cb(e); return
            }

        // R39: run the derived-state bookkeeping exactly once per block. On a
        // retry it is already applied in memory, so re-running it would double
        // rewards, jail streaks and proposal IDs.
        if (!pending || !pending.bookkept) {
            // push cached accounts and contents to mongodb
            chain.cleanMemory()

            // update the config if an update was scheduled (remove stale keys)
            const freshConfig = require('./config.js').read(block._id)
            for (const k of Object.keys(config))
                if (!(k in freshConfig))
                    delete config[k]
            Object.assign(config, freshConfig)
            chain.applyHardforkPostBlock(block._id)
            eco.appendHistory(block)
            eco.nextBlock()
            dao.nextBlock()
            daoMaster.nextBlock()
            leaderHealth.processBlock(block, chain.schedule)
            leaderStats.processBlock(block)
            txHistory.processBlock(block)

            // if block id is mult of n leaders, reschedule next n blocks
            if (block._id % config.leaders === 0) {
                chain.schedule = chain.minerSchedule(block)
                chain.saveSchedule()
            }
            if (pending) pending.bookkept = true
        }

        // H2/R39: wait for the state flush and surface persistence errors. The
        // flush writes the durable applied-state marker (state.appliedHead = this
        // block) only after every data write has succeeded (see cache.js), so a
        // partial flush can never claim the block is applied.
        //
        // The in-memory head (recentBlocks), miner worker and output MUST only
        // advance after a successful flush.
        try {
            await new Promise((resolve, reject) => {
                cache.writeToDisk(false, (err) => {
                    if (err) reject(err)
                    else resolve()
                }, block._id)
            })
        } catch (e) {
            logr.error('could not persist state for block #' + block._id + ': ' + (e.message || e))
            // Keep the staged write set so the caller's cache.rollback() cannot
            // lose it; a same-block retry restores it and only re-runs the flush.
            if (pending) pending.staged = chain.captureStagedCache()
            cb(e)
            return
        }
        chain.recentBlocks.push(block)
        chain.minerWorker(block)
        chain.output(block)
        // R5/R13: persist the folded jail state at this EXPLICIT height and with
        // this exact block hash. The in-memory head has just advanced, but using
        // chain.getLatestBlock() here would still be correct; the explicit pair
        // keeps the checkpoint tied to the state that was just flushed even if
        // the head window is trimmed concurrently. Best-effort: a failed write
        // only costs a longer replay tail on the next restart.
        //
        // R39: the write is bounded (maxTimeMS + wall-clock timeout) and monotone.
        // Wait only for a SHORT checkpoint window: a slow/pending checkpoint must
        // not hold the serial apply queue. If it finishes later it is fenced by
        // its writeSeq, so it cannot overwrite a newer (or rollback-restored)
        // checkpoint; it may finish after the snapshot, which only costs a longer
        // jail refold on restore.
        const checkpointWait = require('./persistTimeout').checkpointWaitMs()
        const checkpointWrite = leaderHealth.persistCheckpoint(block._id, block.hash)
            .catch(() => false)
        await Promise.race([
            checkpointWrite,
            new Promise((resolve) => {
                const timer = setTimeout(() => resolve(false), checkpointWait)
                if (timer.unref) timer.unref()
            })
        ])
        // Bounded snapshot for proof-gated reorgs: a rollback restores this state
        // and replays only the short canonical prefix instead of all of history.
        // Awaited so snapshot creation is serialized with block application and
        // the captured state matches this exact block height.
        await stateSnapshot.maybeSave(block._id)
        chain.pendingApply = null
        cb(null, block)
    },
    output: (block,rebuilding) => {
        chain.nextOutput.txs += block.txs.length
        if (block.dist)
            chain.nextOutput.dist += block.dist
        if (block.burn)
            chain.nextOutput.burn += block.burn

        if (block._id%replay_output === 0 || (!rebuilding && !p2p.recovering)) {
            let currentOutTime = new Date().getTime()
            let output = ''
            if (rebuilding)
                output += 'Rebuilt '

            output += '#'+block._id

            if (rebuilding)
                output += '/' + chain.restoredBlocks
            else
                // eslint-disable-next-line no-control-regex
                output += '  by '+(block.miner||'').replace(/[\x00-\x1f]/g, '')

            output += '  '+chain.nextOutput.txs+' tx'
            if (chain.nextOutput.txs>1)
                output += 's'

            output += '  dist: '+eco.round(chain.nextOutput.dist)
            output += '  burn: '+eco.round(chain.nextOutput.burn)
            output += '  delay: '+ (currentOutTime - block.timestamp)

            if (block.missedBy && !rebuilding)
                output += '  MISS: '+block.missedBy
            else if (rebuilding) {
                output += '  Performance: ' + Math.floor(replay_output/(currentOutTime-chain.lastRebuildOutput)*1000) + 'b/s'
                chain.lastRebuildOutput = currentOutTime
            }

            logr.info(output)
            chain.nextOutput = {
                txs: 0,
                dist: 0,
                burn: 0
            }
        }
            
    },
    nextOutput: {
        txs: 0,
        dist: 0,
        burn: 0
    },
    lastRebuildOutput: 0,
    isValidPubKey: (key) => {
        try {
            return secp256k1.publicKeyVerify(bs58.decode(key))
        } catch (error) {
            return false
        }
    },
    isValidSignature: (user, txType, hash, sign, cb) => {
        // verify signature and bandwidth
        cache.findOne('accounts', {name: user}, async function(err, account) {
            try {
                if (err) throw err
                if (!account) {
                    cb(false); return
                } else if (chain.restoredBlocks && chain.getLatestBlock()._id < chain.restoredBlocks && process.env.REBUILD_NO_VERIFY === '1')
                // no verify rebuild mode, only use if you trust the contents of blocks.zip
                    return cb(account)

                // main key can authorize all transactions
                let allowedPubKeys = [[account.pub, account.pub_weight || 1]]
                let threshold = 1
                // add all secondary keys having this transaction type as allowed keys
                if (account.keys && typeof txType === 'number' && Number.isInteger(txType))
                    for (let i = 0; i < account.keys.length; i++) 
                        if (account.keys[i].types.indexOf(txType) > -1)
                            allowedPubKeys.push([account.keys[i].pub, account.keys[i].weight || 1])
                // account authorities
                if (account.auths && Array.isArray(account.auths) && typeof txType === 'number' && Number.isInteger(txType))
                    for (let i = 0; i < account.auths.length; i++)
                        if (account.auths[i].types.indexOf(txType) > -1) {
                            let authorizedAcc = await cache.findOnePromise('accounts',{name: account.auths[i].user})
                            if (authorizedAcc && authorizedAcc.keys && Array.isArray(authorizedAcc.keys))
                                for (let a = 0; a < authorizedAcc.keys.length; a++)
                                    if (authorizedAcc.keys[a].id === account.auths[i].id) {
                                        allowedPubKeys.push([authorizedAcc.keys[a].pub, account.auths[i].weight || 1])
                                        break
                                    }
                        }

                // if there is no transaction type
                // it means we are verifying a block signature
                // so only the leader key is allowed
                if (txType === null)
                    if (account.pub_leader)
                        allowedPubKeys = [[account.pub_leader, 1]]
                    else
                        allowedPubKeys = []
                // compute required signature threshold otherwise
                else if (account.thresholds && account.thresholds[txType])
                    threshold = account.thresholds[txType]
                else if (account.thresholds && account.thresholds.default)
                    threshold = account.thresholds.default

                // multisig transactions
                if (config.multisig && Array.isArray(sign))
                    return chain.isValidMultisig(account,threshold,allowedPubKeys,hash,sign,cb)
            
                // single signature
                try {
                    for (let i = 0; i < allowedPubKeys.length; i++) {
                        let bufferHash = Buffer.from(hash, 'hex')
                        let b58sign = bs58.decode(sign)
                        let b58pub = bs58.decode(allowedPubKeys[i][0])
                        if (secp256k1.ecdsaVerify(b58sign, bufferHash, b58pub) && allowedPubKeys[i][1] >= threshold) {
                            cb(account)
                            return
                        }
                    }
                } catch (e) {}
                cb(false)
            } catch (e) {
                logr.error('Unhandled error in isValidSignature', e)
                cb(false)
            }
        })
    },
    isValidMultisig: (account,threshold,allowedPubKeys,hash,signatures,cb) => {
        if (!Array.isArray(signatures) || signatures.length > 50) 
            return cb(false, 'invalid signature count')
        
        let validWeights = 0
        let validSigSet = new Set()
        try {
            let allowedPubSet = {}
            for (let p = 0; p < allowedPubKeys.length; p++)
                allowedPubSet[allowedPubKeys[p][0]] = true
            let hashBuf = Buffer.from(hash, 'hex')
            for (let s = 0; s < signatures.length; s++) {
                let signBuf = bs58.decode(signatures[s][0])
                let recoveredPub = bs58.encode(secp256k1.ecdsaRecover(signBuf,signatures[s][1],hashBuf))
                if (!allowedPubSet[recoveredPub] || validSigSet.has(recoveredPub))
                    continue
                for (let p = 0; p < allowedPubKeys.length; p++)
                    if (allowedPubKeys[p][0] === recoveredPub) {
                        validWeights += allowedPubKeys[p][1]
                        validSigSet.add(recoveredPub)
                    }
            }
        } catch (e) {
            return cb(false, 'invalid signatures: ' + e.toString())
        }
        if (validWeights >= threshold)
            cb(account)
        else
            cb(false, 'insufficient signature weight ' + validWeights + ' to reach threshold of ' + threshold)
    },
    isValidHashAndSignature: (newBlock, cb) => {
        // and that the hash is correct
        let theoreticalHash = chain.calculateHashForBlock(newBlock,true)
        if (theoreticalHash !== newBlock.hash) {
            logr.debug(typeof (newBlock.hash) + ' ' + typeof theoreticalHash)
            logr.error('invalid hash: ' + theoreticalHash + ' ' + newBlock.hash)
            cb(false); return
        }

        // finally, verify the signature of the miner
        chain.isValidSignature(newBlock.miner, null, newBlock.hash, newBlock.signature, function(legitUser) {
            if (!legitUser) {
                logr.error('invalid miner signature')
                cb(false); return
            }
            cb(true)
        })
    },
    isValidBlockTxs: (newBlock, cb) => {
        chain.executeBlockTransactions(newBlock, true, function(validTxs, dist, burn) {
            cache.rollback()
            dao.resetID()
            daoMaster.resetID()
            if (validTxs.length !== newBlock.txs.length) {
                logr.error('invalid block transaction')
                cb(false); return
            }
            let blockDist = newBlock.dist || 0
            if (blockDist !== dist) {
                logr.error('Wrong dist amount',blockDist,dist)
                return cb(false)
            }

            let blockBurn = newBlock.burn || 0
            if (blockBurn !== burn) {
                logr.error('Wrong burn amount',blockBurn,burn)
                return cb(false)
            }
            cb(true)
        })
    },
    isValidNewBlock: (newBlock, verifyHashAndSignature, verifyTxValidity, cb, opts) => {
        if (!newBlock) return
        // verify all block fields one by one
        if (!newBlock._id || typeof newBlock._id !== 'number') {
            logr.error('invalid block _id')
            cb(false); return
        }
        if (!newBlock.phash || typeof newBlock.phash !== 'string') {
            logr.error('invalid block phash')
            cb(false); return
        }
        if (!newBlock.timestamp || typeof newBlock.timestamp !== 'number') {
            logr.error('invalid block timestamp')
            cb(false); return
        }
        if (!newBlock.txs || typeof newBlock.txs !== 'object' || !Array.isArray(newBlock.txs)) {
            logr.error('invalid block txs')
            cb(false); return
        }
        if (newBlock.txs.length > config.maxTxPerBlock) {
            logr.error('invalid block too many txs')
            cb(false); return
        }
        if (!newBlock.miner || typeof newBlock.miner !== 'string') {
            logr.error('invalid block miner')
            cb(false); return
        }
        if (verifyHashAndSignature && (!newBlock.hash || typeof newBlock.hash !== 'string')) {
            logr.error('invalid block hash')
            cb(false); return
        }
        if (verifyHashAndSignature && (!newBlock.signature || typeof newBlock.signature !== 'string')) {
            logr.error('invalid block signature')
            cb(false); return
        }
        // Layer S/H: validate the optional skip attestation. Bounds are checked on
        // every node; the canonical-prefix check is warn-mode in Layer S and a hard
        // reject in Layer H (§4.1 / §5.3). A scheduled leader may omit `skips`
        // entirely (an empty array is not serialised by the Block constructor); a
        // backup that omits it is only a hard error in Layer H.
        const ladder = chain.leaderLadder(newBlock._id)
        const myPos = ladder.indexOf(newBlock.miner)
        const expectedSkips = myPos > 0 ? ladder.slice(0, myPos) : []
        const skipsCheck = chain.checkSkipAttestation(newBlock.skips, expectedSkips, newBlock.miner)
        // R31: during REPLAY the skip attestation cannot be adjudicated.
        //
        // `expectedSkips` is derived from `leaderLadder()`, which embeds the epoch
        // schedule AND the last `config.leaders` entries of `chain.recentBlocks` —
        // both node-local. A node that is catching up rebuilds its head one block
        // at a time, so its ladder for the height it is replaying is not the one
        // the producer used. Treating the mismatch as fatal there is a permanent
        // stall: the node rejects the block it is trying to reach, retries the
        // same height forever, and never catches up.
        //
        // Observed on the 2026-12-09 run right after G6 recreated two nodes with
        // libfaketime: miner4 froze at 313 while the network was at 588, logging
        // `invalid block skips at 314 (mismatch)` and `Recover attempt #N` without
        // ever advancing.
        //
        // Replay is not the safety authority: the block already carries a quorum
        // of COMMITs and its hash/signature/state execution are still verified
        // here. Skip enforcement stays strict for live blocks, where the ladder
        // IS the authoritative local view.
        //
        // R35: but "replaying" alone is not a reason to stop checking. The ladder
        // is provably the producer's whenever (a) our in-memory tip is exactly
        // this block's parent -- same height AND same hash -- and (b) the epoch
        // schedule is anchored where it should be. In that case
        // `leaderLadder(height)` reads [parent, grandparent, ...] from the same
        // blocks the producer used, so `expectedSkips` is authoritative and a
        // mismatch is a real fault, not an artifact of catching up. That is the
        // normal sequential catch-up, and it now enforces instead of skipping.
        // The escape hatch is kept only when the ladder demonstrably is not ours.
        const replaying = !!(opts && opts.replay)
        const ladderTrustworthy = chain.ladderTrustworthyFor(newBlock)
        const lenient = replaying && !ladderTrustworthy
        if (!skipsCheck.ok && lenient)
            logr.warn('skip attestation not verifiable while replaying #' + newBlock._id
                + ' (' + skipsCheck.reason + '): local ladder is not the producer\'s, proceeding')
        else if (!skipsCheck.ok) {
            const fatal = config.skipStrict && skipsCheck.reason !== 'absent'
            const missingBackupAttestation = config.skipStrict && myPos > 0 && skipsCheck.reason === 'absent'
            if (fatal || missingBackupAttestation) {
                logr.error('invalid block skips at '+newBlock._id+' ('+skipsCheck.reason+')'
                    + (replaying ? ' [replay, ladder verified]' : ''))
                cb(false)
                return
            }
            if (skipsCheck.reason !== 'absent')
                logr.warn('invalid block skips at '+newBlock._id+' ('+skipsCheck.reason+'): '
                    +JSON.stringify(newBlock.skips)+' expected '+JSON.stringify(expectedSkips))
        }
        


        if (newBlock.missedBy && typeof newBlock.missedBy !== 'string')
            logr.error('invalid block missedBy')

        // verify that its indeed the next block
        let previousBlock = chain.getLatestBlock()
        if (previousBlock._id + 1 !== newBlock._id) {
            logr.error('invalid index')
            cb(false); return
        }
        // from the same chain
        if (previousBlock.hash !== newBlock.phash) {
            logr.error('invalid phash')
            cb(false); return
        }

        // check if miner isnt trying to fast forward time
        // this might need to be tuned in the future to allow for network delay / clocks desync / etc
        if (newBlock.timestamp > new Date().getTime() + config.maxDrift) {
            // Layer S/H: queue future-dated blocks instead of hard-rejecting them.
            // A block that is only slightly ahead of our clock will validate once
            // its timestamp is in the allowed drift window. Hard-rejecting was a
            // major source of stalls on Docker testnets with clock skew.
            if (config.skipRecording || config.haltBreaker) {
                logr.warn('timestamp from the future, queuing for later', newBlock._id, newBlock.timestamp, new Date().getTime())
                chain.addPendingBlock(newBlock)
            } else
                logr.error('timestamp from the future', newBlock.timestamp, new Date().getTime())
            cb(false); return
        }

        // check if miner is normal scheduled one or a backup
        // (ladder already computed above for skip validation)
        const minerPriority = ladder.indexOf(newBlock.miner) + 1
        if (minerPriority === 0) {
            logr.error('unauthorized miner')
            cb(false); return
        }

        // check if new block isnt too early (bypass list is chain data, see F5)
        if (newBlock.timestamp - previousBlock.timestamp < minerPriority*config.blockTime && !chain.isEarlyCheckSkipped(newBlock._id)) {
            logr.error('block too early for miner with priority #'+minerPriority)
            cb(false); return
        }

        if (!verifyTxValidity) {
            if (!verifyHashAndSignature) {
                cb(true); return
            }
            chain.isValidHashAndSignature(newBlock, function(isValid) {
                if (!isValid) {
                    cb(false); return
                }
                cb(true)
            })
        } else
            chain.isValidBlockTxs(newBlock, function(isValid) {
                if (!isValid) {
                    cb(false); return
                }
                if (!verifyHashAndSignature) {
                    cb(true); return
                }
                chain.isValidHashAndSignature(newBlock, function(isValid) {
                    if (!isValid) {
                        cb(false); return
                    }
                    cb(true)
                })
            })
    },
    isValidNewBlockPromise: (newBlock, verifyHashAndSig, verifyTxValidity) => new Promise((rs) => chain.isValidNewBlock(newBlock, verifyHashAndSig, verifyTxValidity, rs)),
    executeBlockTransactions: (block, revalidate, cb) => {
        // revalidating transactions in orders if revalidate = true
        // adding transaction to recent transactions (to prevent tx re-use) if isFinal = true
        let executions = []
        for (let i = 0; i < block.txs.length; i++) 
            executions.push(function(callback) {
                let tx = block.txs[i]
                if (revalidate)
                    transaction.isValid(tx, block.timestamp, function(isValid, error) {
                        if (isValid) 
                            transaction.execute(tx, block.timestamp, function(executed, distributed, burned) {
                                if (!executed) {
                                    logr.fatal('Tx execution failure', tx)
                                    process.exit(1)
                                }
                                callback(null, {
                                    executed: executed,
                                    distributed: distributed,
                                    burned: burned
                                })
                            })
                        else {
                            logr.error(error, tx)
                            callback(null, false)
                        }
                    })
                else
                    transaction.execute(tx, block.timestamp, function(executed, distributed, burned) {
                        if (!executed)
                            logr.fatal('Tx execution failure', tx)
                        callback(null, {
                            executed: executed,
                            distributed: distributed,
                            burned: burned
                        })
                    })
            })
        executions.push((callback) => chain.applyHardfork(block,callback))
        
        let blockTimeBefore = new Date().getTime()
        series(executions, async function(err, results) {
            let string = 'executed'
            if(revalidate) string = 'validated & '+string
            logr.debug('Block '+string+' in '+(new Date().getTime()-blockTimeBefore)+'ms')
            if (err) throw err
            let executedSuccesfully = []
            let distributedInBlock = 0
            let burnedInBlock = 0
            for (let i = 0; i < results.length; i++) {
                if (results[i].executed)
                    executedSuccesfully.push(block.txs[i])
                if (results[i].distributed)
                    distributedInBlock += results[i].distributed
                if (results[i].burned)
                    burnedInBlock += results[i].burned
            }

            // execute periodic burn
            let additionalBurn = await chain.decayBurnAccount(block)

            // execute dao triggers
            let daoBurn = await dao.runTriggers(block.timestamp)

            // add rewards for the leader who mined this block
            chain.leaderRewards(block.miner, block.timestamp, function(dist) {
                distributedInBlock += dist
                distributedInBlock = Math.round(distributedInBlock*1000) / 1000
                burnedInBlock += additionalBurn
                burnedInBlock += daoBurn
                burnedInBlock = Math.round(burnedInBlock*1000) / 1000
                cb(executedSuccesfully, distributedInBlock, burnedInBlock)
            })
        })
    },
    // Canonical turn ladder for height h (Layer S/H).
    // Deterministic: every node with the same schedule and recentBlocks computes
    // the same array. Position 0 is the scheduled leader S(h); positions 1..L are
    // recent producers used as backups; position p implies gap >= (p+1)*blockTime.
    leaderLadder: (height) => {
        const L = config.leaders
        const out = []
        if (chain.schedule && chain.schedule.shuffle) {
            const s = chain.schedule.shuffle[(height - 1) % L]
            if (s && s.name && out.indexOf(s.name) === -1) out.push(s.name)
        }
        for (let i = 1; i <= L; i++) {
            const b = chain.recentBlocks[chain.recentBlocks.length - i]
            if (!b || !b.miner) break
            if (out.indexOf(b.miner) === -1) out.push(b.miner)
        }
        return out
    },

    // Pure skip-attestation check (Layer S/H, plan §4.1/§5.3). `expectedSkips`
    // is the canonical ladder prefix before the producer. Returns { ok, reason }:
    //   'absent'   -> skips undefined (fine for the scheduled leader; a miss for a backup)
    //   'not-array'/'too-many'/'bad-name'/'duplicate'/'miner-in-skips' -> structurally invalid
    //   'mismatch' -> well-formed but not the canonical prefix
    // The caller decides warn (Layer S) vs reject (Layer H); this is pure so it
    // is unit-testable without the block-validation machinery.
    checkSkipAttestation: (skips, expectedSkips, miner) => {
        if (skips === undefined) return { ok: false, reason: 'absent' }
        if (!Array.isArray(skips)) return { ok: false, reason: 'not-array' }
        const max = config.leaders + (config.leaderStandbys || 0)
        if (skips.length > max) return { ok: false, reason: 'too-many' }
        for (let i = 0; i < skips.length; i++) {
            const name = skips[i]
            if (typeof name !== 'string'
            || name.length < (config.accountMinLength || 1)
            || name.length > (config.accountMaxLength || 50))
                return { ok: false, reason: 'bad-name' }
        }
        if (new Set(skips).size !== skips.length) return { ok: false, reason: 'duplicate' }
        if (skips.indexOf(miner) !== -1) return { ok: false, reason: 'miner-in-skips' }
        const expected = Array.isArray(expectedSkips) ? expectedSkips : []
        const same = skips.length === expected.length && skips.every((n, i) => n === expected[i])
        if (!same) return { ok: false, reason: 'mismatch' }
        return { ok: true }
    },

    // R35: is `leaderLadder(block._id)` provably the ladder the producer used?
    //
    // `leaderLadder()` = [scheduled leader for the epoch, then the last `leaders`
    // block miners]. It is our own view, and during catch-up it can differ from
    // the producer's. It is provably identical when both hold:
    //   * the epoch schedule is anchored at this height's epoch start, and
    //   * our in-memory tip is exactly this block's parent (same height AND hash).
    // Then the "recent blocks" part of the ladder is literally the parent chain
    // the producer saw, so a skip mismatch is a real fault and may be enforced
    // even while replaying.
    ladderTrustworthyFor: (block) => {
        if (!block || !Number.isInteger(block._id)) return false
        const schedAnchor = chain.schedule && chain.schedule.block
            && Number.isInteger(chain.schedule.block._id) ? chain.schedule.block._id : null
        const epochStart = block._id - (block._id % config.leaders)
        if (schedAnchor !== epochStart) return false
        const tip = chain.recentBlocks && chain.recentBlocks[chain.recentBlocks.length - 1]
        if (!tip || tip._id !== block._id - 1) return false
        if (typeof tip.hash !== 'string' || !tip.hash) return false
        return tip.hash === block.phash
    },
    // F5: the "block too early" bypass list is chain data (config), identical on
    // every node. It is deliberately NOT an env var: a per-node value lets two
    // nodes disagree on block validity at that height (plan §2.2, F5).
    isEarlyCheckSkipped: (blockId) => {
        const list = config.skipEarlyCheckBlocks
        return Array.isArray(list) && list.indexOf(blockId) !== -1
    },

    // View-change: the round (view) of a candidate is the ladder position of its
    // proposer. Round 0 = scheduled leader, 1.. = backups, in the deterministic
    // order leaderLadder() already defines. Every node derives the same round for
    // the same proposer (the ladder is chain-derived).
    roundFor: (height, name) => {
        const pos = chain.leaderLadder(height).indexOf(name)
        return pos >= 0 ? pos : 999
    },

    // Deterministic, chain-derived rank for a candidate block. Used by
    // force-finalize and halt-breaker to make sure every node picks the same
    // winner when timestamps collide. Lower rank = preferred.
    deriveBlockRank: (block) => {
        const ladder = chain.leaderLadder(block._id)
        const pos = ladder.indexOf(block.miner)
        return {
            timestamp: block.timestamp,
            ladderPos: pos >= 0 ? pos : 999,
            hash: block.hash || ''
        }
    },

    compareBlockRank: (a, b) => {
        if (a.timestamp !== b.timestamp)
            return a.timestamp - b.timestamp
        if (a.ladderPos !== b.ladderPos)
            return a.ladderPos - b.ladderPos
        return String(a.hash).localeCompare(String(b.hash))
    },

    // Persist the current epoch schedule to disk. This fixes F7 restart
    // divergence: after a restart every node reloads the exact schedule it was
    // using, instead of recomputing it from a block that may not be in memory.
    schedulePersistPath: process.env.SCHEDULE_PERSIST_PATH || './state/schedule.json',
    saveSchedule: () => {
        if (!chain.schedule) return
        const file = chain.schedulePersistPath
        try {
            const dir = path.dirname(file)
            if (!fs.existsSync(dir))
                fs.mkdirSync(dir, { recursive: true })
            const data = JSON.stringify({
                // R35: the ANCHOR is the block the shuffle was generated from, and
                // it is what makes the file reusable. `height` is written BEFORE
                // the head advances (saveSchedule() runs before recentBlocks.push),
                // so it always names the previous block while describing the next
                // schedule's rotation: a loader matching on it never accepts the
                // file and every restart recomputes instead.
                anchor: chain.schedule.block && Number.isInteger(chain.schedule.block._id)
                    ? chain.schedule.block._id : null,
                height: chain.getLatestBlock()._id,
                schedule: chain.schedule,
                // H1: fork-activation fingerprint. A schedule generated under
                // different gates must not be restored by a node whose chain
                // data encodes different activation heights.
                activation: {
                    jail: leaderHealth.jailActivationHeight(),
                    standby: chain.standbyActivationHeight()
                }
            })
            fs.writeFileSync(file + '.tmp', data)
            fs.renameSync(file + '.tmp', file)
        } catch (e) {
            logr.error('Failed to persist schedule', e)
        }
    },
    // R35: decide whether a persisted schedule can be restored for `headId`.
    //
    // A schedule describes the rotation generated from the epoch anchor block,
    // `headId - headId % leaders`. Files written from R35 on carry that anchor
    // explicitly. Older files carry only `height`, which was written before the
    // head advanced (saveSchedule() runs ahead of recentBlocks.push), so it names
    // the previous block: such a file is only usable when the head has not moved
    // since, which is the stalled-node case it was originally written for.
    persistedScheduleMatches: (headId, persisted) => {
        if (!persisted || !persisted.schedule || !persisted.schedule.shuffle) return false
        if (!Number.isInteger(headId)) return false
        const epochStart = headId - (headId % config.leaders)
        if (Number.isInteger(persisted.anchor)) return persisted.anchor === epochStart
        return persisted.height === headId
    },
    loadSchedule: () => {
        const file = chain.schedulePersistPath
        try {
            if (!fs.existsSync(file)) return null
            const raw = fs.readFileSync(file, 'utf8')
            const parsed = JSON.parse(raw)
            if (!parsed || !parsed.schedule || !parsed.schedule.shuffle
            || !Array.isArray(parsed.schedule.shuffle)) return null
            // Legacy files have no fingerprint: accept them, but never restore
            // a schedule written under different activation heights (H1).
            if (parsed.activation
            && (parsed.activation.jail !== leaderHealth.jailActivationHeight()
             || parsed.activation.standby !== chain.standbyActivationHeight())) {
                logr.error('Persisted schedule fork gates differ from local config, ignoring')
                return null
            }
            return parsed
        } catch (e) {
            logr.error('Failed to load persisted schedule', e)
            return null
        }
    },

    // Leader rotation set for the current epoch.
    // Layer S: uses generateLeaders() (approval order, top N).
    // Layer H: canonical order (node_appr desc, name asc), jail filter, and
    // standby promotion. The standby pool is the slice immediately below the
    // active set; jailed actives are replaced by standbys at epoch boundaries.
    //
    // `config.masterLeaderUntil` (testnet/drill knob, default null = never):
    // the master account is a leader from genesis by construction (its own
    // balance seeds node_appr), which is required to bootstrap a fresh chain
    // before any miner node exists. Once enough real leaders have been voted in
    // it leaves the rotation, otherwise it would permanently occupy one of the L
    // slots (and, on the drills, hide the standbys behind it).
    // The "enough real leaders" guard makes it impossible to deadlock: the
    // master only steps out when the rotation can be filled without it.
    // H1/H2: rotation gates come from chain config history, never from a bare
    // local boolean. `standbyEnabled` is set at H_standby (13,400,000 on
    // mainnet); before it the jail filter must not touch the rotation even if
    // CONFIG_OVERLAY or a stale build sets canonicalLeaderOrder=true.
    standbyActivationHeight: () => {
        if (typeof config.activationHeight === 'function')
            return config.activationHeight('standbyEnabled')
        if (typeof config.standbyActivationHeight === 'number')
            return config.standbyActivationHeight
        return 0 // legacy unit-test stubs
    },
    jailFilterActiveAt: (h) => Number.isFinite(h) && h >= chain.standbyActivationHeight(),
    masterIsLeaderNow: (height, others) => {
        if (typeof config.masterLeaderUntil !== 'number') return true
        if (height <= config.masterLeaderUntil) return true
        return others < config.leaders
    },
    filterMaster: (list, height) => {
        const others = list.filter(l => l.name !== config.masterName)
        if (chain.masterIsLeaderNow(height, others.length)) return list
        return others
    },
    // `height` is optional. Fork-choice proof verification asks for the leader
    // set at a CONTESTED height, not the local head's adaptive view; passing it
    // keeps jail/standby gates height-specific. Existing callers keep the old
    // head-relative behaviour.
    activeLeaderSet: (height) => {
        const headHeight = Number.isInteger(height) ? height : chain.getLatestBlock()._id
        if (!config.canonicalLeaderOrder || !chain.jailFilterActiveAt(headHeight))
            return chain.filterMaster(chain.generateLeaders(true, false, config.leaders, 0), headHeight)

        const need = config.leaders
        const standbyCount = config.leaderStandbys || 0
        const all = chain.generateLeaders(true, false, need + standbyCount + 20, 0)

        // Canonical ordering: approval descending, then name ascending for
        // deterministic tie-breaking.
        all.sort((a, b) => {
            if (b.node_appr !== a.node_appr)
                return b.node_appr - a.node_appr
            if (a.name < b.name) return -1
            if (a.name > b.name) return 1
            return 0
        })

        // Filter jailed leaders. Layer H jail state is derived from skips[].
        const notJailed = chain.filterMaster(all, headHeight).filter(l => !leaderHealth.isJailed(l.name, headHeight))

        let actives = notJailed.slice(0, need)
        // If jailing shrunk the active set, promote standbys from the ordered
        // pool below the active cut.
        if (actives.length < need)
            actives = notJailed.slice(0, need)

        return actives
    },

    // Standby pool for Layer H: leaders immediately below the active cut that
    // are not jailed. Exposed via /consensus and used at epoch boundaries.
    standbyLeaderSet: () => {
        const headHeight = chain.getLatestBlock()._id
        if (!config.canonicalLeaderOrder || !chain.jailFilterActiveAt(headHeight)) return []
        const need = config.leaders
        const standbyCount = config.leaderStandbys || 0
        const all = chain.generateLeaders(true, false, need + standbyCount + 20, 0)
        all.sort((a, b) => {
            if (b.node_appr !== a.node_appr)
                return b.node_appr - a.node_appr
            if (a.name < b.name) return -1
            if (a.name > b.name) return 1
            return 0
        })
        const notJailed = chain.filterMaster(all, headHeight).filter(l => !leaderHealth.isJailed(l.name, headHeight))
        return notJailed.slice(need, need + standbyCount)
    },

    minerSchedule: (block) => {
        let hash = block.hash
        let rand = parseInt('0x'+hash.substr(hash.length-config.leaderShufflePrecision))
        if (!p2p.recovering)
            logr.debug('Generating schedule... NRNG: ' + rand)
        let miners = chain.activeLeaderSet()
        miners = miners.sort(function(a,b) {
            if(a.name < b.name) return -1
            if(a.name > b.name) return 1
            return 0
        })
        logr.debug('Schedule leaders (' + miners.length + '): ' + miners.map(l => l.name).join(','))
        if (miners.length === 0) {
            // No eligible leader: a schedule cannot be built. Return an empty
            // shuffle — consensus.activeLeaders() and minerWorker() both handle it
            // (clean halt) — instead of padding with `undefined`, which crashed
            // every node with "Cannot read properties of undefined (reading 'name')".
            logr.error('minerSchedule: active leader set is empty at height ' + block._id
                + ' — no leader can produce')
            consensus.observer = false
            return { block: block, shuffle: [] }
        }
        let shuffledMiners = []
        while (miners.length > 0) {
            let i = rand%miners.length
            shuffledMiners.push(miners[i])
            miners.splice(i, 1)
        }
        
        let y = 0
        while (shuffledMiners.length < config.leaders) {
            shuffledMiners.push(shuffledMiners[y % shuffledMiners.length])
            y++
        }

        // reset observer flag so nodes can re-evaluate their active status
        consensus.observer = false

        return {
            block: block,
            shuffle: shuffledMiners
        }
    },
    generateLeaders: (withLeaderPub, withWs, limit, start) => {
        let leaders = []
        let leaderAccs = withLeaderPub ? cache.leaders : cache.accounts
        Object.keys(leaderAccs).forEach(key => {
            if (!Object.prototype.hasOwnProperty.call(leaderAccs, key)) return
            if (!cache.accounts[key] || !cache.accounts[key].node_appr || cache.accounts[key].node_appr <= 0)
                return
            if (withLeaderPub && !cache.accounts[key].pub_leader)
                return
            let leader = cache.accounts[key]
            let leaderDetails = {
                name: leader.name,
                pub: leader.pub,
                pub_leader: leader.pub_leader,
                balance: leader.balance,
                approves: leader.approves,
                node_appr: leader.node_appr,
            }
            if (withWs && leader.json && leader.json.node && typeof leader.json.node.ws === 'string')
                leaderDetails.ws = leader.json.node.ws
            leaders.push(leaderDetails)
        })
        // Canonical, deterministic ordering: approval descending, then name
        // ascending. The name tie-break is essential (F6): equal node_appr
        // entries previously kept the input order (cache / Mongo insertion
        // order), which differs between nodes and makes minerSchedule() build a
        // different shuffle on each one — nodes then disagree on who the round
        // leader is and produce different blocks.
        leaders = leaders.sort(function(a,b) {
            if (b.node_appr !== a.node_appr) return b.node_appr - a.node_appr
            if (a.name < b.name) return -1
            if (a.name > b.name) return 1
            return 0
        })
        return leaders.slice(start, limit)
    },
    leaderRewards: (name, ts, cb) => {
        // rewards leaders with 'free' voting power in the network
        cache.findOne('accounts', {name: name}, function(err, account) {
            let newBalance = account.balance + config.leaderReward
            let newVt = new GrowInt(account.vt, {growth:account.balance/(config.vtGrowth)}).grow(ts)
            let newBw = new GrowInt(account.bw, {
                growth: Math.max(account.baseBwGrowth || 0, account.balance)/(config.bwGrowth),
                max: config.bwMax
            }).grow(ts)
            if (!newVt || !newBw) 
                logr.debug('error growing grow int', account, ts)
            
            if (config.leaderRewardVT)
                newVt.v += config.leaderRewardVT

            if (config.leaderReward > 0 || config.leaderRewardVT > 0)
                cache.updateOne('accounts', 
                    {name: account.name},
                    {$set: {
                        vt: newVt,
                        bw: newBw,
                        balance: newBalance
                    }},
                    function(err) {
                        if (err) throw err
                        if (config.leaderReward > 0)
                            transaction.adjustNodeAppr(account, config.leaderReward, function() {
                                cb(config.leaderReward)
                            })
                        else
                            cb(0)
                    }
                )
            else cb(0)
        },true)
    },
    decayBurnAccount: (block) => {
        return new Promise((rs) => {
            if (!config.burnAccount || config.burnAccountIsBlackhole || block._id % config.ecoBlocks !== 0)
                return rs(0)
            // offset inflation
            let rp = eco.rewardPool()
            let burnAmount = Math.floor(rp.dist)
            if (burnAmount <= 0)
                return rs(0)
            cache.findOne('accounts', {name: config.burnAccount}, (e,burnAccount) => {
                // do nothing if there is none to burn
                if (burnAccount.balance <= 0)
                    return rs(0)
                // burn only up to available balance
                burnAmount = Math.min(burnAmount,burnAccount.balance)
                cache.updateOne('accounts', {name: config.burnAccount}, {$inc: {balance: -burnAmount}},() =>
                    transaction.updateGrowInts(burnAccount, block.timestamp, () => {
                        transaction.adjustNodeAppr(burnAccount, -burnAmount, () => {
                            logr.econ('Burned ' + burnAmount + ' periodically from ' + config.burnAccount)
                            return rs(burnAmount)
                        })
                    })
                )
            })
        })
    },
    calculateHashForBlock: (block,deleteExisting) => {
        if (config.blockHashSerialization === 1)
            return chain.calculateHashV1(block._id, block.phash, block.timestamp, block.txs, block.miner, block.missedBy, block.dist, block.burn)
        else if (config.blockHashSerialization === 2) {
            let clonedBlock
            if (deleteExisting) {
                clonedBlock = cloneDeep(block)
                delete clonedBlock.hash
                delete clonedBlock.signature
            }
            return crypto.createHash('sha256').update(JSON.stringify(deleteExisting ? clonedBlock : block)).digest('hex')
        }
    },
    calculateHashV1: (index, phash, timestamp, txs, miner, missedBy, distributed, burned) => {
        let string = index + phash + timestamp + txs + miner
        if (missedBy) string += missedBy
        if (distributed) string += distributed
        if (burned) string += burned

        return crypto.createHash('sha256').update(string).digest('hex')
    },    
    getLatestBlock: () => {
        return chain.recentBlocks[chain.recentBlocks.length-1]
    },    
    getFirstMemoryBlock: () => {
        return chain.recentBlocks[0]
    },
    cleanMemory: () => {
        chain.cleanMemoryBlocks()
        chain.cleanMemoryTx()
        eco.cleanHistory()
    },
    cleanMemoryBlocks: () => {
        if (config.ecoBlocksIncreasesSoon) {
            logr.trace('Keeping old blocks in memory because ecoBlocks is changing soon')
            if (chain.recentBlocks.length > config.ecoBlocks * 2) {
                let overflow = chain.recentBlocks.length - config.ecoBlocks * 2
                while (overflow > 0) {
                    chain.recentBlocks.shift()
                    overflow--
                }
            }
            return
        }
            
        let extraBlocks = chain.recentBlocks.length - config.ecoBlocks
        while (extraBlocks > 0) {
            chain.recentBlocks.shift()
            extraBlocks--
        }
    },
    cleanMemoryTx: () => {
        Object.keys(chain.recentTxs).forEach(hash => {
            if (chain.recentTxs[hash].ts + config.txExpirationTime < chain.getLatestBlock().timestamp)
                delete chain.recentTxs[hash]
        })
    },
    applyHardfork: (block,cb) => {
        // Do something on hardfork block after tx executions and before leader rewards distribution
        // As this is not a real transaction, no actual transaction is considered executed here
        if (block._id === 17150000)
            // Clear @dtube.airdrop account
            cache.findOne('accounts', {name: config.burnAccount}, (e,burnAccount) => {
                let burned = burnAccount.balance
                cache.updateOne('accounts',
                    {name: config.burnAccount},
                    {$set: {
                        balance: 0,
                        bw: { v: 0, t: block.timestamp },
                        vt: { v: 0, t: block.timestamp }
                    }}, () => cb(null, { executed: false, distributed: 0, burned: burned })
                )
            })
        else
            cb(null, { executed: false, distributed: 0, burned: 0 })
    },
    applyHardforkPostBlock: (blockNum) => {
        // Do something after executing hardfork block
        if (blockNum === 4860000)
            eco.loadHistory() // reset previous votes
    },
    // Rebuild leaderHealth from finalised blocks (startup path).
    //
    // Jail/streak/absence are DERIVED state: a node that restarts with an empty
    // leaderHealth would compute a different activeLeaderSet (jailed leaders
    // back in rotation) than its peers, i.e. a different schedule and a
    // different shuffle — a fork. A full blockchain rebuild gets this for free
    // (processBlock runs on every block); this startup fold covers restarts.
    //
    // H1: the fold MUST cover the entire jail history since the chain-data jail
    // activation height. A bounded tail window loses jail backoff levels once the
    // chain is more than that window past activation, so restarted nodes would
    // compute a different jail state than long-running nodes. The activation
    // height is deterministic chain config, so every node folds the same block
    // range in the same order.
    // `cp` is an optional checkpoint document loaded by the caller (startup is
    // async; the fold itself stays synchronous so unit tests and the rollback
    // path can call it directly). R5: fold from `cp.lastProcessedHeight + 1`
    // instead of the whole jail history when a usable checkpoint is supplied.
    // Fall back to the full fold from the activation height when the checkpoint
    // is absent, ahead of the head, hashless (legacy), or its hash does not match
    // the local block at that height (a checkpoint from an abandoned branch must
    // never seed this chain's jail state — R13).
    // R13: hash of the LOCAL canonical block at `height`. A checkpoint is only
    // trusted when it matches this value. In Mongo mode a rollback temporarily
    // swaps the global `db`, so blocks must be read from the original database.
    readBlockHashAt: (height, cb) => {
        if (!Number.isInteger(height)) return cb(null, null)
        if (blocks.isOpen) {
            let b
            try { b = blocks.read(height) } catch (e) { return cb(e) }
            return cb(null, b && typeof b.hash === 'string' && b.hash ? b.hash : null)
        }
        const mongo = require('./mongo')
        const blocksDb = mongo.originalDb ? mongo.originalDb() : db
        if (!blocksDb) return cb(null, null)
        blocksDb.collection('blocks').findOne({ _id: height }).then(
            b => cb(null, b && typeof b.hash === 'string' && b.hash ? b.hash : null),
            e => cb(e))
    },
    // Rebuild the jail/health fold from local blocks.
    //
    // Two call sites, two very different jobs:
    //   * startup (`main.js`) calls it with no explicit bounds to fold every
    //     block up to the head;
    //   * a rollback calls it with (startHeight, endHeight) to refold ONLY the
    //     window the snapshot could not cover, without re-executing any
    //     transaction (R21).
    //
    // `startHeight` is INCLUSIVE and defaults to the value derived from the
    // checkpoint. `endHeight` is INCLUSIVE too and defaults to the head: during a
    // rollback the head is still the orphaned tip, so an unbounded fold would
    // process the losing branch and persist a checkpoint for a block that is
    // about to be truncated.
    rebuildLeaderHealth: (cb, cp, startHeight, endHeight) => {
        // Legacy call shape: (cb, cp) — both bounds default to the old behaviour.
        if (typeof cp === 'function' && startHeight === undefined) {
            cb = cp
            cp = null
        }
        const headBlock = chain.getLatestBlock()
        const head = headBlock._id
        const stopAt = Number.isInteger(endHeight) ? Math.min(endHeight, head) : head
        const activation = Math.max(leaderHealth.jailActivationHeight(), 1)
        const cpHeight = cp && Number.isInteger(cp.lastProcessedHeight)
            ? cp.lastProcessedHeight : null
        const cpHash = cp && typeof cp.lastProcessedHash === 'string' && cp.lastProcessedHash
            ? cp.lastProcessedHash : null
        const finish = (localHash) => {
            let restored = null
            if (cpHeight === null) {
                leaderHealth.leaders = {}
                logr.warn('jail checkpoint discarded: missing or invalid height — rebuilding from local block history')
            } else if (cpHeight < activation - 1 || cpHeight > stopAt) {
                leaderHealth.leaders = {}
                logr.warn('jail checkpoint #' + cpHeight + ' discarded: height outside ['
                    + (activation - 1) + ', ' + stopAt + '] — rebuilding from local block history')
            } else
                // restore() validates the hash, the local block's existence, the
                // exact equality, and the leader state; it logs and empties the
                // fold on any failure. A hashless legacy checkpoint stops here.
                restored = leaderHealth.restore(cp, localHash)
            // An explicit startHeight wins: the caller already knows the state it
            // restored and only wants the missing window folded.
            let from = restored !== null ? restored + 1 : activation
            if (Number.isInteger(startHeight)) from = Math.max(from, startHeight)
            if (stopAt < from) return cb(null, 0)
            const fold = (bs) => {
                for (let i = 0; i < bs.length; i++)
                    leaderHealth.processBlock(bs[i], null)
                // R13: the new checkpoint MUST name the local block we folded to.
                // With an explicit endHeight that is the end, not the head: the
                // head may be an orphaned tip that is about to be truncated.
                const boundBlock = stopAt === head
                    ? headBlock : { _id: stopAt, hash: null }
                const advance = (hash) => {
                    if (!hash) {
                        logr.warn('jail checkpoint not advanced at #' + stopAt
                            + ': local block hash unavailable')
                        return cb(null, bs.length)
                    }
                    leaderHealth.persistCheckpoint(stopAt, hash).catch(() => {})
                    cb(null, bs.length)
                }
                if (boundBlock.hash) return advance(boundBlock.hash)
                chain.readBlockHashAt(stopAt, (e, hash) => {
                    if (e) return cb(e)
                    advance(hash)
                })
            }
            if (blocks.isOpen) {
                let range
                try {
                    range = blocks.readRange(from, stopAt) || []
                } catch (e) {
                    return cb(e)
                }
                return fold(range)
            }
            db.collection('blocks').find({_id: { $gte: from, $lte: stopAt }}).sort({_id: 1}).toArray()
                .then(bs => fold(bs || []), e => cb(e))
        }
        // No local block lookup is needed when the checkpoint is already unusable.
        if (cpHeight === null || cpHeight < activation - 1 || cpHeight > stopAt || !cpHash)
            return finish(null)
        chain.readBlockHashAt(cpHeight, (e, localHash) => {
            if (e) return cb(e)
            finish(localHash)
        })
    },
    // Load one batch for a state replay. `endHeight` is INCLUSIVE: blocks above
    // it are never returned, even if they are already buffered or still present
    // in the block store. A rollback replay must stop at the common ancestor and
    // must never read the orphaned tail into the rebuilt state.
    //
    // Mongo-stored blocks are read through mongo.originalDb(), NOT the global
    // `db`: during a rollback the global points at the empty temporary rebuild
    // database while the canonical blocks stay in the original one.
    batchLoadBlocks: (blockNum, endHeight, cb) => {
        if (typeof endHeight === 'function') {
            cb = endHeight
            endHeight = Infinity
        }
        if (typeof cb !== 'function') return
        if (!Number.isInteger(endHeight)) endHeight = Infinity
        if (!Number.isInteger(blockNum) || blockNum < 0 || endHeight < blockNum) {
            cb()
            return
        }
        // Discard stale entries left by an earlier (unbounded) replay.
        while (chain.blocksToRebuild.length && chain.blocksToRebuild[0]._id < blockNum)
            chain.blocksToRebuild.shift()
        if (chain.blocksToRebuild.length && chain.blocksToRebuild[0]._id > endHeight) {
            chain.blocksToRebuild = []
            cb()
            return
        }
        if (chain.blocksToRebuild.length === 0) {
            const last = Math.min(blockNum + max_batch_blocks - 1, endHeight)
            if (blocks.isOpen)
                chain.blocksToRebuild = blocks.readRange(blockNum, last) || []
            else {
                const mongo = require('./mongo')
                const blocksDb = mongo.originalDb ? mongo.originalDb() : db
                blocksDb.collection('blocks').find({_id: {$gte: blockNum, $lte: last}}, {
                    sort: {_id: 1}
                }).toArray().then(loadedBlocks => {
                    chain.blocksToRebuild = (loadedBlocks || []).filter(b => b._id <= endHeight)
                    cb(chain.blocksToRebuild.shift())
                }, e => { throw e })
                return
            }
        }
        const next = chain.blocksToRebuild[0]
        if (!next || next._id > endHeight) {
            chain.blocksToRebuild = []
            cb()
            return
        }
        cb(chain.blocksToRebuild.shift())
    },
    // Replay blocks from `blockNum` up to and INCLUDING `endHeight`. Omitting
    // `endHeight` keeps the legacy unbounded startup rebuild.
    rebuildState: (blockNum, endHeight, cb) => {
        if (typeof endHeight === 'function') {
            cb = endHeight
            endHeight = Infinity
        }
        if (typeof cb !== 'function') return
        if (!Number.isInteger(endHeight)) endHeight = Infinity
        // The restored snapshot already covers the ancestor: nothing to replay.
        if (blockNum > endHeight) {
            cb(null, Math.max(endHeight, 0))
            return
        }
        // If chain shutting down, stop rebuilding and output last number for resuming
        if (chain.shuttingDown)
            return cb(null,blockNum)
            
        // Genesis block is handled differently
        if (blockNum === 0) {
            eco.history = [{_id: 0, votes: 0, cDist: 0, cBurn: 0}]
            chain.recentBlocks = [chain.getGenesisBlock()]
            chain.schedule = chain.minerSchedule(chain.getGenesisBlock())
            chain.saveSchedule()
            chain.rebuildState(blockNum+1, endHeight, cb)
            return
        }

        chain.batchLoadBlocks(blockNum, endHeight, async (blockToRebuild) => {
            if (!blockToRebuild)
                // Rebuild is complete
                return cb(null, Math.min(blockNum, endHeight))

            // A stale buffer must never push replay past the common ancestor.
            if (blockToRebuild._id > endHeight)
                return cb(null, endHeight)

            // Validate block and transactions, then execute them
            if (process.env.REBUILD_NO_VALIDATE !== '1') {
                let isValidBlock = await chain.isValidNewBlockPromise(blockToRebuild,true,false)
                if (!isValidBlock)
                    return cb(true, blockNum)
            }
            chain.executeBlockTransactions(blockToRebuild,false,(validTxs,dist,burn) => {
                // if any transaction is wrong, thats a fatal error
                // matching consensus validation: skip revalidation, trust miner
                if (blockToRebuild.txs.length !== validTxs.length) {
                    logr.fatal('Invalid tx(s) in block found after starting execution')
                    return cb('Invalid tx(s) in block found after starting execution', blockNum)
                }

                // error if distributed or burned computed amounts are different than the reported one
                let blockDist = blockToRebuild.dist || 0
                if (blockDist !== dist)
                    return cb('Wrong dist amount ' + blockDist + ' ' + dist, blockNum)

                let blockBurn = blockToRebuild.burn || 0
                if (blockBurn !== burn) 
                    return cb('Wrong burn amount ' + blockBurn + ' ' + burn, blockNum)
                
                // update the config if an update was scheduled
                chain.addRecentTxsInBlock(blockToRebuild.txs)
                Object.assign(config, require('./config.js').read(blockToRebuild._id))
                chain.applyHardforkPostBlock(blockToRebuild._id)
                dao.nextBlock()
                daoMaster.nextBlock()
                eco.nextBlock()
                eco.appendHistory(blockToRebuild)
                chain.cleanMemory()
                leaderHealth.processBlock(blockToRebuild, chain.schedule)
                leaderStats.processBlock(blockToRebuild)
                txHistory.processBlock(blockToRebuild)

                let writeInterval = parseInt(process.env.REBUILD_WRITE_INTERVAL)
                if (isNaN(writeInterval) || writeInterval < 1)
                    writeInterval = 10000

                cache.processRebuildOps(() => {
                    if (blockToRebuild._id % config.leaders === 0) {
                        chain.schedule = chain.minerSchedule(blockToRebuild)
                        chain.saveSchedule()
                    }
                    chain.recentBlocks.push(blockToRebuild)
                    chain.output(blockToRebuild, true)
                    
                    // process notifications and leader stats (non blocking)
                    notifications.processBlock(blockToRebuild)

                    // next block (bounded by the common ancestor)
                    chain.rebuildState(blockNum+1, endHeight, cb)
                }, blockToRebuild._id % writeInterval === 0, blockToRebuild._id)
            })
        })
    }
}

module.exports = chain
