/* eslint-disable no-magic-numbers */
// == H2: serialized block application + persistence error propagation ==
// node test/block-apply-serialization.js
//
// Two regressions are pinned here:
//  1. validateAndAddBlock used to have no lock. P2P recovery, the pending-block
//     timer, local finalisation and force-finalize can all submit the same
//     height concurrently; two calls could validate against the same head and
//     both persist it. The whole accept path now runs through a FIFO queue.
//  2. addBlock's error was discarded by validateAndAddBlock, which always
//     reported success. A failed block/state write therefore cleared P2P and
//     consensus buffers as if the block had been applied.

const assert = require('assert')

let passed = 0
let failed = 0

async function test(name, fn) {
    try {
        await fn()
        console.log('  PASS: ' + name)
        passed++
    } catch (e) {
        console.log('  FAIL: ' + name + ' — ' + e.message)
        failed++
    }
}

async function main() {
    // ---------------------------------------------------------------------------
    // 1. The serial executor itself (no chain globals involved).
    // ---------------------------------------------------------------------------
    const SerialQueue = require('../src/serialQueue')

    console.log('=== H2: block application serialization ===\n')

    await test('SerialQueue runs concurrent tasks one at a time in FIFO order', async () => {
        const q = new SerialQueue()
        let active = 0
        let maxActive = 0
        const order = []
        const tasks = []
        for (let i = 0; i < 5; i++) {
            const delay = 5
            tasks.push(q.run(async () => {
                active++
                maxActive = Math.max(maxActive, active)
                await new Promise(r => setTimeout(r, delay))
                order.push(i)
                active--
            }))
        }
        await Promise.all(tasks)
        assert.strictEqual(maxActive, 1, 'no two tasks may overlap')
        assert.deepStrictEqual(order, [0, 1, 2, 3, 4])
        assert.strictEqual(q.pending, 0)
    })

    await test('SerialQueue propagates a task error and still runs later tasks', async () => {
        const q = new SerialQueue()
        const first = q.run(async () => { throw new Error('save failed') })
        const second = q.run(async () => 'ok')
        let message = null
        try { await first } catch (e) { message = e.message }
        assert.strictEqual(message, 'save failed')
        assert.strictEqual(await second, 'ok')
        assert.strictEqual(q.pending, 0, 'a rejection must not poison the queue')
    })

    // ---------------------------------------------------------------------------
    // 2. chain-level: real addBlock / validateAndAddBlock with mocked persistence.
    // ---------------------------------------------------------------------------
    global.logr = { info(){}, warn(){}, debug(){}, error(){}, trace(){}, cons(){}, fatal(){}, econ(){} }
    global.config = {
        b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
        leaders: 5,
        blockTime: 3000,
        maxDrift: 5000,
        ecoBlocks: 1000,
        ecoBlocksIncreasesSoon: false
    }

    function stub(rel, exports) {
        require.cache[require.resolve(rel)] = { exports }
    }
    stub('../src/logger', global.logr)
    stub('../src/config.js', { read: () => ({}) })
    stub('../src/blocks', { isOpen: false, height: 0, read: () => null, appendBlock(){} })
    stub('../src/dao', { nextBlock(){}, resetID(){} })
    stub('../src/daoMaster', { nextBlock(){}, resetID(){} })
    stub('../src/transaction.js', { removeFromPool(){}, eventConfirmation: { emit(){} } })
    stub('../src/notifications.js', { processBlock(){} })
    stub('../src/txHistory', { processBlock(){} })
    stub('../src/leaderHealth', {
        processBlock(){},
        checkpointCollection: 'jailCheckpoint',
        persistCheckpoint: () => Promise.resolve(false),
        loadCheckpoint: () => Promise.resolve(null)
    })

    let insertFails = false
    let insertDuplicate = false
    let existingHash = null
    let inserts = 0
    let flushFails = false
    let flushCalls = 0
    let clearCalls = 0

    global.db = {
        collection(name) {
            if (name === 'blocks')
                return {
                    findOne: async () => existingHash ? { _id: 1, hash: existingHash } : null,
                    insertOne: async () => {
                        inserts++
                        if (insertFails) throw new Error('disk full')
                        if (insertDuplicate) {
                            const e = new Error('E11000 duplicate key')
                            e.code = 11000
                            throw e
                        }
                    }
                }
            return { updateOne: async () => {} }
        }
    }
    global.eco = { cleanHistory(){}, appendHistory(){}, nextBlock(){} }
    global.leaderStats = { processBlock(){} }
    global.p2p = { recovering: true, broadcastBlock(){}, addRecursive(){} }
    global.cache = {
        changes: [], inserts: [],
        writeToDisk(rebuild, cb) {
            flushCalls++
            if (flushFails) cb(new Error('mongo down'))
            else cb(null)
        },
        clear() { clearCalls++ },
        rollback() {}
    }

    const chain = require('../src/chain')
    const realAddBlock = chain.addBlock

    // Avoid timers and hardfork bookkeeping in this unit test.
    chain.applyHardforkPostBlock = () => {}
    chain.minerWorker = () => {}
    chain.output = () => {}
    chain.isValidNewBlock = (block, revalidate, checkTs, cb) => cb(true)
    chain.executeBlockTransactions = (block, revalidate, cb) => cb(block.txs || [], block.dist || 0, block.burn || 0)

    function reset(opts = {}) {
        chain.recentBlocks = [{ _id: 0, hash: 'genesis' }]
        chain.recentTxs = {}
        chain.applyQueue = new SerialQueue()
        chain.pendingApply = null
        insertFails = !!opts.insertFails
        insertDuplicate = !!opts.insertDuplicate
        existingHash = opts.existingHash || null
        flushFails = !!opts.flushFails
        inserts = 0
        flushCalls = 0
        clearCalls = 0
    }

    function apply(block) {
        return new Promise(resolve => chain.validateAndAddBlock(block, true, (err, applied) => resolve({ err, applied })))
    }

    function block(id, hash) {
        return { _id: id, hash: hash || ('h' + id), txs: [], dist: 0, burn: 0, timestamp: Date.now() }
    }

    await test('concurrent validations are serialized and persist in submission order', async () => {
        let active = 0
        let maxActive = 0
        const order = []
        chain.addBlock = async (b, cb) => {
            active++
            maxActive = Math.max(maxActive, active)
            await new Promise(r => setTimeout(r, 5))
            order.push(b._id)
            active--
            cb(null, b)
        }
        reset()
        const results = await Promise.all([1, 2, 3, 4].map(i => apply(block(i))))
        assert.strictEqual(maxActive, 1, 'addBlock must never run concurrently')
        assert.deepStrictEqual(order, [1, 2, 3, 4])
        assert.ok(results.every(r => !r.err), 'all queued blocks succeed')
        assert.strictEqual(chain.applyQueue.pending, 0)
    })

    await test('the same block submitted twice is persisted only once', async () => {
        chain.addBlock = realAddBlock // use the real implementation
        reset()
        const b = block(1)
        const results = await Promise.all([apply(b), apply(b)])
        assert.ok(results.every(r => !r.err))
        assert.strictEqual(inserts, 1, 'duplicate submission must not insert twice')
        assert.strictEqual(chain.recentBlocks.filter(x => x._id === 1).length, 1)
        assert.strictEqual(flushCalls, 1, 'the duplicate is a no-op before the state flush')
    })

    await test('block save failure is propagated and leaves head/state unchanged', async () => {
        chain.addBlock = realAddBlock
        reset({ insertFails: true })
        const r = await apply(block(1))
        assert.ok(r.err instanceof Error, 'caller receives the persistence error')
        assert.strictEqual(r.err.message, 'disk full')
        assert.strictEqual(inserts, 1)
        assert.strictEqual(chain.recentBlocks.length, 1, 'head did not advance')
        assert.strictEqual(flushCalls, 0, 'no state flush after a failed block write')
        assert.strictEqual(clearCalls, 0, 'pending cache changes are kept')

        // The failed task must not block the next block.
        insertFails = false
        const next = await apply(block(1))
        assert.ok(!next.err, 'queue continues after a failed block')
        assert.strictEqual(chain.recentBlocks.length, 2)
    })

    await test('state flush failure is propagated and does not discard cache changes', async () => {
        chain.addBlock = realAddBlock
        reset({ flushFails: true })
        const r = await apply(block(1))
        assert.ok(r.err instanceof Error)
        assert.strictEqual(r.err.message, 'mongo down')
        assert.strictEqual(flushCalls, 1)
        assert.strictEqual(clearCalls, 0, 'cache must not be cleared when the flush failed')
        assert.strictEqual(inserts, 1)
    })

    await test('R37: a duplicate insert after an interrupted flush resumes', async () => {
        chain.addBlock = realAddBlock
        // The block insert from the previous attempt succeeded; the bounded state
        // flush timed out. The retry re-inserts the same height and gets E11000.
        reset({ insertDuplicate: true, existingHash: 'h1' })
        const r = await apply(block(1))
        assert.ok(!r.err, 'a same-hash duplicate must resume, not spin: ' + (r.err && r.err.message))
        assert.strictEqual(flushCalls, 1, 'the interrupted state flush is retried')
        assert.strictEqual(chain.recentBlocks.filter(x => x._id === 1).length, 1,
            'the head advances exactly once')
    })

    await test('R37: a duplicate insert with a different hash is still a fork', async () => {
        chain.addBlock = realAddBlock
        reset({ insertDuplicate: true, existingHash: 'other' })
        const r = await apply(block(1))
        assert.ok(r.err instanceof Error, 'a conflicting block must not be resumed')
        assert.strictEqual(flushCalls, 0, 'a fork never reaches the flush')
    })

    // ---------------------------------------------------------------------------
    // R39: partial flush, retry, and the durable applied-state marker.
    // ---------------------------------------------------------------------------

    // A cache stub realistic enough for the journal: captureStagedCache() and the
    // caller's rollback() must both work, so the test can prove that a retry
    // resumes the staged write set instead of re-executing the block.
    function simCache() {
        return {
            accounts: { alice: { name: 'alice', balance: 100 } },
            contents: {}, distributed: {}, proposals: {}, playlists: {}, masterdao: {}, state: {},
            leaders: {}, leaderChanges: [],
            copy: { accounts: {} }, changes: [], inserts: [], pendingDerivedOps: [],
            keyByCollection: (c) => c === 'accounts' ? 'name' : '_id',
            writeToDisk(rebuild, cb) {
                flushCalls++
                if (flushFails) cb(new Error('mongo down'))
                else cb(null)
            },
            clear() { clearCalls++ },
            rollback() {
                for (const c in this.copy) {
                    for (const k in this.copy[c]) this[c][k] = JSON.parse(JSON.stringify(this.copy[c][k]))
                    this.copy[c] = {}
                }
                this.changes = []
                for (const ins of this.inserts) {
                    const key = this.keyByCollection(ins.collection)
                    delete this[ins.collection][ins.document[key]]
                }
                this.inserts = []
                this.leaderChanges = []
            }
        }
    }

    function freshSim() {
        return { balance: 100, rewards: 0, jail: 0, executes: 0, bookkeeps: 0 }
    }
    let sim = freshSim()

    function wireSim() {
        const leaderHealth = require('../src/leaderHealth')
        const dao = require('../src/dao')
        const daoMaster = require('../src/daoMaster')
        const txHistory = require('../src/txHistory')
        chain.executeBlockTransactions = (b, revalidate, cb) => {
            sim.executes++
            if (!cache.copy.accounts) cache.copy.accounts = {}
            if (!cache.copy.accounts.alice)
                cache.copy.accounts.alice = JSON.parse(JSON.stringify(cache.accounts.alice))
            cache.accounts.alice.balance -= 10
            cache.changes.push({
                collection: 'accounts',
                query: { name: 'alice' },
                changes: { $inc: { balance: -10 } }
            })
            cb(b.txs || [], 0, 0)
        }
        eco.appendHistory = () => { sim.rewards += 5 }
        eco.nextBlock = () => {}
        eco.cleanHistory = () => {}
        leaderHealth.processBlock = () => { sim.bookkeeps++; sim.jail += 1 }
        dao.nextBlock = () => {}
        daoMaster.nextBlock = () => {}
        leaderStats.processBlock = () => {}
        txHistory.processBlock = () => {}
    }

    function snapshotSim() {
        return {
            balance: cache.accounts.alice.balance,
            rewards: sim.rewards,
            jail: sim.jail,
            executes: sim.executes,
            bookkeeps: sim.bookkeeps,
            heads: chain.recentBlocks.filter(b => b._id === 1).length
        }
    }

    await test('R39: a partial flush + caller rollback + retry applies the block exactly once', async () => {
        chain.addBlock = realAddBlock

        // Clean reference run.
        global.cache = simCache()
        sim = freshSim()
        wireSim()
        reset()
        const clean = await apply(block(1))
        assert.ok(!clean.err, 'clean apply must succeed: ' + (clean.err && clean.err.message))
        const cleanState = snapshotSim()

        // Same block with a failed flush, the caller's rollback, then a retry.
        global.cache = simCache()
        sim = freshSim()
        wireSim()
        reset({ flushFails: true })
        const b = block(1)
        const first = await apply(b)
        assert.ok(first.err instanceof Error, 'the first attempt must report the flush failure')
        assert.strictEqual(first.err.message, 'mongo down')
        assert.strictEqual(snapshotSim().executes, 1, 'the first attempt executed the block')
        // The p2p/consensus error path rolls the cache back after the rejection.
        global.cache.rollback()
        assert.strictEqual(global.cache.accounts.alice.balance, 100,
            'rollback restores the pre-apply balance')
        assert.ok(chain.pendingApply && chain.pendingApply.staged,
            'the interrupted apply keeps its staged write set')

        flushFails = false
        const retry = await apply(b)
        assert.ok(!retry.err, 'the retry must succeed: ' + (retry.err && retry.err.message))
        assert.deepStrictEqual(snapshotSim(), cleanState,
            'the resumed state must equal a clean application (no duplicated effects)')
        assert.strictEqual(chain.pendingApply, null, 'the journal is cleared on success')
    })

    await test('R39: a different hash at the pending height is a fork, not a resume', async () => {
        chain.addBlock = realAddBlock
        global.cache = simCache()
        sim = freshSim()
        wireSim()
        reset({ flushFails: true })
        const first = await apply(block(1, 'h1'))
        assert.ok(first.err, 'the first attempt fails at the flush')
        const conflicting = await apply(block(1, 'other'))
        assert.ok(conflicting.err instanceof Error, 'a conflicting block must be refused')
        assert.ok(/conflicting block/.test(conflicting.err.message), conflicting.err.message)
        assert.strictEqual(chain.pendingApply, null, 'the conflicting journal is discarded')
    })

    await test('R39: the durable marker is written only after every data write succeeds', async () => {
        const realCache = require('../src/cache')
        const savedDb = global.db
        const markerWrites = []
        let delayedAt = 0
        let settledAt = 0
        global.db = {
            collection(name) {
                if (name === 'accounts') return {
                    insertOne: async () => {},
                    replaceOne: async () => { throw new Error('write failed') }
                }
                if (name === 'playlists') return {
                    insertOne: () => new Promise(resolve => setTimeout(() => {
                        delayedAt = Date.now()
                        resolve()
                    }, 40))
                }
                if (name === 'state') return {
                    updateOne: async (q, update) => {
                        markerWrites.push(update.$set)
                    }
                }
                return {}
            }
        }
        realCache.inserts = [
            { collection: 'accounts', document: { name: 'a' } },
            { collection: 'playlists', document: { _id: 'p' } }
        ]
        realCache.changes = [{ collection: 'accounts', query: { name: 'b' }, changes: { $set: { x: 1 } } }]
        realCache.copy = { accounts: { b: { name: 'b' } } }
        realCache.accounts.b = { name: 'b', x: 1 }
        realCache.pendingDerivedOps = []
        let cleared = 0
        realCache.clear = () => { cleared++ }
        try {
            await new Promise(resolve => {
                realCache.writeToDisk(false, (err) => {
                    settledAt = Date.now()
                    assert.ok(err, 'the failed write must be reported')
                    assert.ok(delayedAt > 0, 'the delayed write must run')
                    assert.ok(settledAt >= delayedAt,
                        'the flush must wait for every pending write before reporting')
                    assert.strictEqual(markerWrites.length, 0,
                        'the marker must not advance after a failed data write')
                    assert.strictEqual(cleared, 0, 'the cache must not be cleared on failure')
                    resolve()
                }, 7)
            })
        } finally {
            global.db = savedDb
        }
    })

    await test('R39: the marker carries the applied height once the writes succeed', async () => {
        const realCache = require('../src/cache')
        const savedDb = global.db
        const markerWrites = []
        global.db = {
            collection(name) {
                if (name === 'accounts') return { insertOne: async () => {} }
                if (name === 'state') return {
                    updateOne: async (q, update) => {
                        markerWrites.push(update.$set)
                    }
                }
                return {}
            }
        }
        realCache.inserts = [{ collection: 'accounts', document: { name: 'z' } }]
        realCache.changes = []
        realCache.copy = {}
        realCache.pendingDerivedOps = []
        let cleared = 0
        realCache.clear = () => { cleared++ }
        try {
            await new Promise(resolve => {
                realCache.writeToDisk(false, (err) => {
                    assert.strictEqual(err, null)
                    assert.strictEqual(markerWrites.length, 1)
                    assert.deepStrictEqual(markerWrites[0],
                        { headBlock: 9, appliedHead: 9, applyVersion: 2 })
                    assert.strictEqual(cleared, 1, 'a successful flush clears the cache')
                    resolve()
                }, 9)
            })
        } finally {
            global.db = savedDb
        }
    })

    await test('R39: a slow checkpoint write cannot hold the apply queue', async () => {
        chain.addBlock = realAddBlock
        global.cache = simCache()
        sim = freshSim()
        wireSim()
        reset()
        const leaderHealthStub = require('../src/leaderHealth')
        const originalPersist = leaderHealthStub.persistCheckpoint
        let checkpointDone = false
        leaderHealthStub.persistCheckpoint = () => new Promise(resolve => {
            setTimeout(() => {
                checkpointDone = true
                resolve(true)
            }, 200)
        })
        process.env.PERSIST_CHECKPOINT_WAIT_MS = '30'
        try {
            const started = Date.now()
            const r = await apply(block(1))
            const elapsed = Date.now() - started
            assert.ok(!r.err, 'the apply must succeed: ' + (r.err && r.err.message))
            assert.ok(elapsed < 150,
                'the apply must not wait for the slow checkpoint, took ' + elapsed + 'ms')
            assert.strictEqual(checkpointDone, false,
                'the checkpoint is still in flight when the apply returns')
            assert.strictEqual(chain.recentBlocks.filter(x => x._id === 1).length, 1)
            await new Promise(resolve => setTimeout(resolve, 230))
            assert.strictEqual(checkpointDone, true, 'the delayed checkpoint still completes')
        } finally {
            delete process.env.PERSIST_CHECKPOINT_WAIT_MS
            leaderHealthStub.persistCheckpoint = originalPersist
        }
    })

    await test('ProcessingQueue forwards task errors to its onError handler', async () => {
        const ProcessingQueue = require('../src/processingQueue')
        const q = new ProcessingQueue()
        const errors = []
        await new Promise(resolve => {
            q.push(done => done(new Error('write failed')), err => errors.push(err.message))
            setTimeout(resolve, 10)
        })
        assert.deepStrictEqual(errors, ['write failed'])
        assert.strictEqual(q.processing, false, 'queue recovers after an error')
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED') + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main().catch(e => { console.error(e); process.exit(1) })
