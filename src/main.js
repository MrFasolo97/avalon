// starting sub modules
logr = require('./logger.js')
config = require('./config.js').read(0)
p2p = require('./p2p.js')
chain = require('./chain.js')
transaction = require('./transaction.js')
cache = require('./cache.js')
validate = require('./validate')
eco = require('./economics.js')
rankings = require('./rankings.js')
consensus = require('./consensus')
leaderStats = require('./leaderStats')
leaderHealth = require('./leaderHealth')

const dao = require('./dao')
const daoMaster = require('./daoMaster')
const blocks = require('./blocks')
const mongo = require('./mongo')
const http = require('./http')

// verify node version
const currentNodeV = parseInt(process.versions.node.split('.')[0])
if (currentNodeV < 24) {
    logr.fatal('Wrong NodeJS version. Allowed versions: >= v24')
    process.exit(1)
} else logr.info('Correctly using NodeJS v'+process.versions.node)

// R39: validate the persistence timeouts at startup, so a bad PERSIST_MAX_MS
// (NaN/0/negative) or a clamped socket timeout is visible before the first
// write instead of silently becoming an unbounded Mongo operation.
const persistTimeout = require('./persistTimeout')
const persistLimits = persistTimeout.validatePersistTimeouts()
logr.info('Persistence timeouts: write=' + persistLimits.persistMaxMs
    + 'ms checkpointWait=' + persistLimits.checkpointWaitMs
    + 'ms socket=' + persistLimits.dbSocketTimeoutMs + 'ms')

let erroredRebuild = false

// init the database and load most recent blocks in memory directly
mongo.init(async function(state) {
    // init blocks BSON if not using mongodb for blocks
    await blocks.init(state)

    // Warmup accounts
    let timeStart = new Date().getTime()
    await cache.warmup('accounts', parseInt(process.env.WARMUP_ACCOUNTS))
    logr.info(Object.keys(cache.accounts).length+' accounts loaded in RAM in '+(new Date().getTime()-timeStart)+' ms')
    
    // Warmup contents
    timeStart = new Date().getTime()
    await cache.warmup('contents', parseInt(process.env.WARMUP_CONTENTS))
    logr.info(Object.keys(cache.contents).length+' contents loaded in RAM in '+(new Date().getTime()-timeStart)+' ms')
    
    // Warmup leaders
    timeStart = new Date().getTime()
    let leaderCount = await cache.warmupLeaders()
    logr.info(leaderCount+' leaders loaded in RAM in '+(new Date().getTime()-timeStart)+' ms')

    // Warmup leader stats
    await leaderStats.loadIndex()

    // Load proposal head ID and active proposals
    await dao.loadID()
    await dao.loadActiveFundRequests()
    await dao.loadActiveChainUpdateProposals()
    await dao.loadGovConfig()
    await daoMaster.loadID()

    // Rebuild chain state if specified
    let rebuildResumeBlock = state && state.headBlock ? state.headBlock+1 : 0
    let isResumingRebuild = process.env.REBUILD_STATE === '1' && rebuildResumeBlock

    // alert when rebuild without validation/signture verification, only use if you know what you are doing
    if (process.env.REBUILD_STATE === '1')
        if (process.env.REBUILD_NO_VALIDATE === '1')
            logr.info('Rebuilding without validation. Only use this if you know what you are doing!')
        else if (process.env.REBUILD_NO_VERIFY === '1')
            logr.info('Rebuilding without signature verification. Only use this if you know what you are doing!')

    if (process.env.REBUILD_STATE === '1' && !isResumingRebuild) {
        logr.info('Chain state rebuild requested'+(process.env.UNZIP_BLOCKS === '1' && !blocks.isOpen ? ', unzipping blocks.zip...' : ''))
        if (!blocks.isOpen)
            mongo.restoreBlocks((e)=>{
                if (e) return logr.error(e)
                startRebuild(0)
            })
        else
            startRebuild(0)
        return
    }

    let block = blocks.isOpen ? blocks.lastBlock() : await mongo.lastBlock()
    // Resuming an interrupted rebuild
    if (isResumingRebuild) {
        logr.info('Resuming interrupted rebuild from block ' + rebuildResumeBlock)
        config = require('./config').read(rebuildResumeBlock - 1)
        chain.restoredBlocks = block._id
        let blkScheduleStart = rebuildResumeBlock-1 - (rebuildResumeBlock-1)%config.leaders
        if (!blocks.isOpen)
            mongo.fillInMemoryBlocks(() =>
                db.collection('blocks').findOne({_id:rebuildResumeBlock-1 - (rebuildResumeBlock-1)%config.leaders}).then(b => {
                    chain.schedule = chain.minerSchedule(b)
                    chain.saveSchedule()
                    startRebuild(rebuildResumeBlock)
                }, e => {
                    logr.error('Could not load the rebuild schedule block', e)
                    throw e
                }),rebuildResumeBlock)
        else {
            blocks.fillInMemoryBlocks(rebuildResumeBlock)
            chain.schedule = chain.minerSchedule(blocks.read(blkScheduleStart))
            chain.saveSchedule()
            startRebuild(rebuildResumeBlock)
        }
        return
    }
    logr.info('#' + block._id + ' is the latest block in our db')
    config = require('./config.js').read(block._id)

    const startAfterRecovery = () => {
        if (blocks.isOpen) {
            blocks.fillInMemoryBlocks()
            startDaemon()
        } else
            mongo.fillInMemoryBlocks(startDaemon)
    }

    ;(async () => {
        // R9: marker lives in its own collection and survives a state swap.
        // All recovery decisions (including a crash between the swap and the
        // `swapped` transition) are centralized in rollbackRecovery.
        const result = await require('./rollbackRecovery').recover({ mongo, blocks, logr })
        if (result && result.head) {
            // Reload head after truncation so startup continues from consistent state.
            block = result.head
            config = require('./config.js').read(block._id)
            logr.info('Rollback recovery truncated blocks to #' + result.ancestor + '; head is now #' + block._id)
        }

        // R39: an apply can be interrupted after the block was stored but before
        // the state flush (and its durable marker) completed. The store head is
        // then ahead of `state.appliedHead`. Re-executing the block on top of a
        // partial flush would double balances/rewards, so restore a verified
        // checkpoint at/below the marker and replay the canonical blocks.
        const storeHead = block && Number.isInteger(block._id) ? block._id : null
        const appliedHead = state && Number.isInteger(state.appliedHead)
            ? state.appliedHead
            : (state && Number.isInteger(state.headBlock) ? state.headBlock : null)
        if (state && !Number.isInteger(state.applyVersion) && storeHead !== null)
            // Databases written before this marker have the old "state head lags
            // the store head by one" shape. Adopt the store head once; from here
            // on the marker is written only after the data writes succeed.
            await db.collection('state').updateOne({ _id: 0 },
                { $set: { appliedHead: storeHead, headBlock: storeHead, applyVersion: 2 } },
                { upsert: true })
        else if (storeHead !== null && appliedHead !== null) {
            const reconciled = await chain.reconcileIncompleteApply({
                blockStoreHead: storeHead,
                appliedHead: appliedHead,
                restoreSnapshot: (h) => mongo.resetDerivedState(h),
                replay: (from, to) => new Promise((rs, rj) => chain.rebuildState(from, to,
                    (e, head) => e ? rj(new Error(String(e))) : rs(head)))
            })
            if (reconciled && reconciled.action === 'replayed')
                logr.warn('Incomplete apply recovered: replayed #' + (reconciled.from + 1)
                    + '..#' + reconciled.head + ' from a verified state checkpoint')
        }

    })().then(startAfterRecovery).catch(e => {
        logr.fatal('Incomplete rollback recovery failed; refusing to start with possibly inconsistent state: ' + (e && e.message ? e.message : e))
        process.exit(1)
    })
})

function startRebuild(startBlock) {
    let rebuildStartTime = new Date().getTime()
    chain.lastRebuildOutput = rebuildStartTime
    // Startup rebuild is unbounded: replay every block in the store.
    chain.rebuildState(startBlock, Infinity, (e,headBlockNum) => {
        if (e) {
            erroredRebuild = true
            logr.error('Error rebuilding chain at block',headBlockNum, e)
            // A failed rebuild must exit, not hang. This path used to `return`
            // after logging: with no daemon started and the event loop still
            // holding handles (Mongo, logger, ...), a bad artifact/state left
            // the process alive forever — a silent stall instead of a visible
            // failure. Exit non-zero so the operator/supervisor sees it; the
            // periodic on-disk checkpoints let a re-run resume from
            // state.headBlock+1.
            if (blocks.isOpen)
                blocks.close()
            return process.exit(1)
        } else if (headBlockNum <= chain.restoredBlocks)
            logr.info('Rebuild interrupted at block '+headBlockNum+', so far it took ' + (new Date().getTime() - rebuildStartTime) + ' ms.')
        else
            logr.info('Rebuilt ' + headBlockNum + ' blocks successfully in ' + (new Date().getTime() - rebuildStartTime) + ' ms')
        logr.info('Writing rebuild data to disk...')
        let cacheWriteStart = new Date().getTime()
        cache.writeToDisk(true,() => {
            logr.info('Rebuild data written to disk in ' + (new Date().getTime() - cacheWriteStart) + ' ms')
            if (chain.shuttingDown || process.env.TERMINATE_AFTER_REBUILD === '1') {
                if (blocks.isOpen)
                    blocks.close()
                return process.exit(0)
            }
            startDaemon()
        })
    })
}

async function startDaemon() {
    // R40: now that fillInMemoryBlocks() has loaded the head, restore the durable
    // local-finality floor — but only after verifying the stored hash against the
    // canonical block at that height. Until then (or on any doubt)
    // consensus.localFinality() keeps the conservative head fallback. The floor
    // is read from originalDb(), because it lives outside the temp rebuild/swap
    // set and must survive an interrupted-apply reconcile.
    try {
        const canonicalDb = mongo.originalDb ? mongo.originalDb() : db
        const finality = await require('./consensus').loadLocalFinality(canonicalDb)
        if (finality && finality.verified)
            logr.info('Local finality floor ready at #' + finality.height
                + ' (durable, verified against the canonical block)')
        else
            logr.warn('Local finality floor not durable yet ('
                + ((finality && finality.reason) || 'unknown')
                + ') — using the conservative head fallback until it is recorded and verified')
    } catch (e) {
        logr.warn('Local finality restore failed: ' + (e && e.message ? e.message : e)
            + ' — using the conservative head fallback')
    }
    // R8: warn at startup if automatic snapshots are enabled on a node with
    // leader signing keys: snapshot creation pauses block application and can
    // make a leader miss turns / get jailed.
    const snapshot = require('./stateSnapshot')
    if (snapshot.warnIfLeaderNode) snapshot.warnIfLeaderNode()
    // Make sure a proof-gated rollback always has a snapshot to restore, even
    // on a node started from an existing database before the first interval.
    // Await so snapshot creation is serialized with block application.
    try {
        await snapshot.ensure(chain.getLatestBlock()._id)
    } catch (e) {
        logr.warn('Initial state snapshot failed: ' + (e && e.message ? e.message : e))
    }
    // Layer S/H: leaderHealth (streaks, jail, absence) is derived state. It must
    // exist before the schedule/active set is computed or this node would rotate
    // jailed leaders back in and diverge from its peers.
    //
    // R5: load the persisted checkpoint first so a restart folds only the tail
    // after `lastProcessedHeight` instead of every block since 13,325,000. A
    // missing/stale checkpoint is handled by chain.rebuildLeaderHealth(), which
    // falls back to the full fold and re-persists it for the next boot.
    const jailCheckpoint = await leaderHealth.loadCheckpoint()
    chain.rebuildLeaderHealth((e, n) => {
        if (e) {
            // H1: starting with an empty jail state would give this node a
            // different activeLeaderSet/schedule from its peers — i.e. a fork.
            // Fail closed and let the supervisor retry instead of joining.
            logr.fatal('leaderHealth rebuild failed — refusing to start with divergent jail state', e)
            if (blocks.isOpen) blocks.close()
            return process.exit(1)
        }
        logr.info('leaderHealth rebuilt from ' + n + ' recent blocks'
            + (jailCheckpoint ? ' (jail checkpoint candidate #' + jailCheckpoint.lastProcessedHeight
                + ', verified against the local block)' : ' (full jail fold)'))
        startDaemonAfterLeaderHealth()
    }, jailCheckpoint)
}

function startDaemonAfterLeaderHealth() {
    // start miner schedule
    // Layer S/H: prefer the persisted schedule to avoid restart divergence (F7).
    // It is written atomically on every block and reloaded when the head height
    // matches the persisted height.
    const persisted = chain.loadSchedule && chain.loadSchedule()
    const head = chain.getLatestBlock()
    // R35: the persisted schedule describes the rotation generated from the epoch
    // anchor block, i.e. `head - head % leaders`. Matching on `persisted.height`
    // never worked for a running node: saveSchedule() runs before the head
    // advances, so it always recorded the PREVIOUS height while describing the
    // next rotation, and every restart recomputed. chain.persistedScheduleMatches
    // accepts the file when its anchor is the epoch start, which is exactly the
    // block minerSchedule() would be recomputed from below.
    const epochStart = head._id - (head._id % config.leaders)
    const persistedUsable = chain.persistedScheduleMatches(head._id, persisted)
    if (persistedUsable) {
        chain.schedule = persisted.schedule
        logr.info('Restored persisted miner schedule for height ' + head._id
            + ' (anchor #' + epochStart + ')')
    } else {
        let blkScheduleStart = epochStart
        if (blocks.isOpen)
            chain.schedule = chain.minerSchedule(blocks.read(blkScheduleStart))
        else
            db.collection('blocks').findOne({_id: blkScheduleStart}).then(block => {
                chain.schedule = chain.minerSchedule(block)
                chain.saveSchedule()
            }, err => { throw err })
        if (blocks.isOpen) chain.saveSchedule()
    }

    // init hot/trending
    rankings.init()
    // start the http server
    http.init()
    // start the websocket server
    p2p.init()
    // and connect to peers
    p2p.connect(process.env.PEERS ? process.env.PEERS.split(',') : [], true)
    // keep peer connection alive
    setTimeout(p2p.keepAlive,3000)

    // Always-on halt watchdog. Normally minerWorker() is driven by addBlock(),
    // so if every leader gives up its slot (e.g. the master→miner transition, or
    // a restart at a halted head) or the chain stalls, nothing ever retries and
    // it freezes for good. When the head goes stale, nudge the scheduler; the
    // scheduled leader (ladder position 0) is the only one allowed to produce
    // into a halted chain, so a single candidate is produced and it resumes.
    // No-op while the head is fresh, so a healthy chain is untouched.
    setInterval(function() {
        const head = chain.getLatestBlock()
        const stale = (new Date().getTime() - head.timestamp) > config.blockTime * config.leaders
        // Do NOT nudge while a worker timer is already scheduled: the watchdog
        // runs every blockTime, and a staggered backup waits pos*blockTime, so
        // re-nudging would clear its timer before it fires and the backup would
        // never mine (the scheduled leader alone kept the chain alive).
        if (stale && !p2p.recovering && !chain.workerPending)
            chain.minerWorker(head)
    }, config.blockTime)

    // regularly clean up old txs from mempool
    setInterval(function() {
        transaction.cleanPool()
    }, config.blockTime*0.9)
}

process.on('SIGINT', function() {
    if (typeof closing !== 'undefined') return
    closing = true
    chain.shuttingDown = true
    if (!erroredRebuild && chain.restoredBlocks && chain.getLatestBlock()._id < chain.restoredBlocks) return
    process.stdout.write('\r')
    logr.info('Received SIGINT, completing writer queue...')
    setInterval(() => {
        blocks.close()
        if (cache.writerQueue.queue.length === 0 && !cache.writerQueue.processing) {
            logr.info('Avalon exitted safely')
            process.exit(0)
        }
    },1000)
})

// R42: last-resort handler for errors outside the P2P message try/catch.
// Structured logging plus a controlled non-zero exit lets Docker/supervisor
// restart the process (restart: on-failure in the production compose).
let fatalHandling = false
function handleFatalProcessError(kind, err, origin) {
    if (fatalHandling) return
    fatalHandling = true
    const detail = {
        event: kind,
        message: err && err.message ? err.message : String(err),
        stack: err && err.stack ? err.stack : null,
        origin: origin || null,
        pid: process.pid,
        uptimeSeconds: Math.round(process.uptime())
    }
    try { logr.error('FATAL_PROCESS_ERROR ' + JSON.stringify(detail)) } catch (e) {}
    try { if (typeof chain !== 'undefined' && chain) chain.shuttingDown = true } catch (e) {}
    try {
        if (typeof p2p !== 'undefined' && p2p && Array.isArray(p2p.sockets))
            for (const ws of p2p.sockets)
                try {
                    if (ws && typeof ws.close === 'function')
                        ws.close(1011, 'fatal process error')
                } catch (e) {}
    } catch (e) {}
    try {
        if (typeof blocks !== 'undefined' && blocks && blocks.isOpen
        && typeof blocks.close === 'function') blocks.close()
    } catch (e) {}
    setTimeout(() => process.exit(1), 1000)
}
process.on('uncaughtException', (err, origin) => handleFatalProcessError('uncaughtException', err, origin))
process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    handleFatalProcessError('unhandledRejection', err, 'unhandledRejection')
})
