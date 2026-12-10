// == R37: a reply is not progress until the block is APPLIED ==
// node test/recover-cursor.js
//
// `recover()` advances its cursor when a request is SENT, and the BLOCK handler
// clears the per-height `pendingRequests` entry when the reply ARRIVES. If the
// received block then waits in the serial apply queue (`chain.applyQueue`, e.g.
// behind a slow `cache.writeToDisk`), the cursor has already run to the peer's
// head while the local head has not moved at all:
//
//     recovering = 65, head = 1, pendingRequests = {}   <- reply received
//
// The guard `recovering + 1 <= peer.head_block` is now false, so no request is
// issued. `refresh()` sees "recovering set, nothing pending, nothing ticking",
// calls the recovery ABANDONED, resets the cursor to the head and re-requests
// #2..#65 -- while the copy of #2 is still queued for application. Measured on
// avalon-drills-miner1 in the 2026-12-10 run: `query block #2..#65 -- head block:
// 65` repeated every ~6 s for 8.5 minutes, head stuck at #1, and hundreds of
// duplicate #2 applications flushed at once when the queue finally moved.
//
// The fix has two sides:
//   1. a reply handed to addRecursive() is tracked as in-flight until the apply
//      callback fires (`applyingBlocks`), so the watchdog does not treat a slow
//      apply as an abandoned recovery and does not re-request the same height;
//   2. when the sweep HAS ended and `head+1` is backed by nothing (no pending
//      request, no apply, no held copy), the cursor is rewound so the guard asks
//      for `head+1` again instead of stopping silently.

const assert = require('assert')

global.config = {
    b58Alphabet: '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
    originHash: 'origin-hash',
    leaders: 5,
    blockTime: 3000,
    maxDrift: 200,
    consensusRounds: 2,
    read: () => global.config
}

let headId = 1
let peerHead = 65
global.chain = {
    getLatestBlock: () => ({ _id: headId, hash: 'h' + headId }),
    recentBlocks: [],
    markCatchUp: () => {},
    getNewKeyPair: () => ({ pub: 'pub', priv: 'priv' })
}

const warnings = []
global.logr = {
    info() {}, warn: (m) => warnings.push(m), debug() {}, error() {},
    cons() {}, trace() {}, fatal() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }
global.events = { emit() {} }
global.blocks = { isOpen: false }
global.cache = { rollback() {} }
global.dao = { resetID() {} }
global.daoMaster = { resetID() {} }
global.transaction = { isPoolFull: () => false }

process.env.NODE_OWNER = 'me'
process.env.NODE_OWNER_PUB = 'pub'

const p2p = require('../src/p2p.js')

const sent = []
function fakeSocket(headBlock) {
    return {
        node_status: { head_block: headBlock, origin_block: global.config.originHash },
        challengeHash: 'c',
        send(data) { sent.push(JSON.parse(data)) },
        close() {},
        _socket: { remoteAddress: '127.0.0.1' }
    }
}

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

const tick = () => new Promise(r => setTimeout(r, 10))
const settle = async () => { await tick(); await tick(); await tick() }

// The BLOCK handler lives inside the ws 'message' closure; capture the callback
// so the duplicate-reply dedupe is exercised through the real code path.
function messageSocket() {
    const handlers = {}
    return {
        handlers,
        on(ev, cb) { handlers[ev] = cb },
        send() {},
        close() {},
        _socket: { remoteAddress: '127.0.0.1' }
    }
}

function reset() {
    headId = 1
    peerHead = 65
    sent.length = 0
    warnings.length = 0
    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
    p2p.recoverRetryTimeout = null
    p2p._drainAt = null
    p2p.sockets = [fakeSocket(peerHead)]
    p2p.recovering = false
    p2p.recoveringBlocks = []
    p2p.recoveredBlocks = {}
    p2p.pendingRequests = null
    p2p.applyingBlocks = null
    p2p._applyWarnAt = null
    p2p.recoverAttempt = 0
    p2p._recoverTicking = false
    p2p.headChangedAt = Date.now() - 120000
    p2p.lastRefreshHead = headId
    // The apply path is exercised through chain.js; pin the side effects here.
    p2p.addRecursive = (block) => {
        p2p.applyCompleted = (p2p.applyCompleted || [])
        p2p.applyCompleted.push(block._id)
    }
}

async function main() {
    console.log('=== R37: cursor ahead, application pending ===\n')

    await test('a slow apply is NOT an abandoned recovery (watchdog leaves it alone)', async () => {
        reset()
        // Exact shape: the sweep reached the peer head, every reply is gone from
        // pendingRequests, and #2 is still queued for application.
        p2p.recovering = 65
        p2p.markApplying(2)

        p2p.refresh()
        await settle()

        assert.strictEqual(p2p.recovering, 65,
            'the cursor must not be reset while a received block is being applied')
        assert.deepStrictEqual(sent.map(m => m.d), [],
            'the watchdog must not re-request the range while an apply is in flight')
    })

    await test('recover() does not re-request a height that is already applying', async () => {
        reset()
        p2p.recovering = 1
        p2p.markApplying(2)

        p2p.recover()
        await settle()

        assert.strictEqual(p2p.recovering, 1,
            'the cursor must not advance onto a height already queued for apply')
        assert.ok(!p2p.pendingRequests || !p2p.pendingRequests.has(2),
            'no second request must be queued for the applying height')
        assert.deepStrictEqual(sent.map(m => m.d), [],
            'nothing is sent while head+1 is already in the apply queue')
    })

    await test('an orphaned cursor rewinds and asks for head+1 again', async () => {
        reset()
        // The sweep ended at the peer head, but nothing backs head+1: no pending
        // request, no apply, no held copy. This is the state that used to stop
        // issuing requests forever.
        p2p.recovering = 65

        p2p.recover()
        await settle()

        assert.strictEqual(p2p.recovering, 2,
            'the cursor must rewind to the head and advance to head+1')
        assert.ok(p2p.pendingRequests && p2p.pendingRequests.has(2),
            'head+1 must be requested again')
        assert.ok(sent.map(m => m.d).includes(2),
            'a QUERY_BLOCK for head+1 must be emitted, got ' + JSON.stringify(sent.map(m => m.d)))
        assert.ok(warnings.some(w => /outran the applied head/.test(w)),
            'the rewind must be logged')
    })

    await test('a healthy mid-sweep request is not rewound', async () => {
        reset()
        peerHead = 80
        p2p.sockets = [fakeSocket(peerHead)]
        p2p.recovering = 5
        p2p.markPendingRequest(2) // a real in-flight request for the missing block

        p2p.recover()
        await settle()

        assert.strictEqual(p2p.recovering, 6,
            'the cursor must simply advance to the next height')
        assert.ok(sent.map(m => m.d).includes(6),
            'the next height must still be requested')
    })

    await test('a stalled apply is surfaced without re-requesting the range', async () => {
        reset()
        p2p.recovering = 65
        p2p.applyingBlocks = new Map([[2, { count: 1, since: Date.now() - 60000 }]])

        p2p.refresh()
        await settle()

        assert.ok(warnings.some(w => /slow apply of #2/.test(w)),
            'a slow apply must be logged, not silently waited on')
        assert.deepStrictEqual(sent.map(m => m.d), [],
            'the warning must not turn into another request')
    })

    await test('a duplicate reply for head+1 is dropped while one copy is applying', async () => {
        reset()
        headId = 1
        p2p.recovering = 1
        p2p.recoveringBlocks = [2]
        p2p.pendingRequests = new Map([[2, Date.now()]])
        p2p.markApplying(2)
        const applies = []
        p2p.addRecursive = (b) => applies.push(b._id)

        const ws = messageSocket()
        p2p.messageHandler(ws)
        ws.handlers.message(JSON.stringify({ t: 3, d: { _id: 2, hash: 'h2' } }))

        assert.deepStrictEqual(applies, [], 'a second copy must not be queued')
        assert.ok(!p2p.pendingRequests.has(2), 'the pending marker is still cleared')
        assert.ok(!p2p.recoveringBlocks.includes(2), 'the request is no longer listed')
        assert.ok(p2p.isApplying(2), 'the copy already queued is still in flight')
    })

    await test('the first reply for head+1 is queued normally', async () => {
        reset()
        headId = 1
        p2p.recovering = 1
        p2p.recoveringBlocks = [2]
        p2p.pendingRequests = new Map([[2, Date.now()]])
        const applies = []
        p2p.addRecursive = (b) => applies.push(b._id)

        const ws = messageSocket()
        p2p.messageHandler(ws)
        ws.handlers.message(JSON.stringify({ t: 3, d: { _id: 2, hash: 'h2' } }))

        assert.deepStrictEqual(applies, [2], 'the first copy must be queued')
    })

    await test('apply tracking is counted, so duplicate replies do not clear it early', async () => {
        reset()
        p2p.markApplying(7)
        p2p.markApplying(7)
        assert.ok(p2p.isApplying(7), 'two queued copies keep the height in flight')
        p2p.clearApplying(7)
        assert.ok(p2p.isApplying(7), 'one callback leaves the second copy in flight')
        p2p.clearApplying(7)
        assert.ok(!p2p.isApplying(7), 'the height is no longer in flight')
    })

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main()
