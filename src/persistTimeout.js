// == Validated persistence timeouts ==
//
// Every Mongo write that holds the serial block-apply path (block store, state
// flush, jail checkpoint) must be bounded. `parseInt(process.env.X)` with no
// validation silently produced `NaN`, and the driver ignores `maxTimeMS: NaN`,
// leaving the operation unbounded — a stalled pool or network then parked the
// apply queue forever.
//
// These helpers are read lazily so tests can change the environment at runtime,
// while `validatePersistTimeouts()` is called once at startup to make the
// effective values (and any fallback) visible before the first write.

const DEFAULT_PERSIST_MAX_MS = 30000
const MAX_PERSIST_MS = 10 * 60 * 1000
const DEFAULT_CHECKPOINT_WAIT_MS = 2000

const warned = new Set()

function warnOnce(key, message) {
    if (warned.has(key)) return
    warned.add(key)
    if (typeof logr !== 'undefined' && logr && typeof logr.warn === 'function')
        logr.warn(message)
}

function positiveInt(name, fallback, max) {
    const raw = process.env[name]
    if (raw === undefined || raw === '')
        return fallback
    const n = parseInt(raw, 10)
    if (!Number.isFinite(n) || n <= 0) {
        warnOnce(name, name + ' must be a positive integer (got '
            + JSON.stringify(raw) + '); using ' + fallback + ' ms')
        return fallback
    }
    if (Number.isFinite(max) && n > max) {
        warnOnce(name + ':max', name + ' is ' + n + ' ms, above the safe maximum '
            + max + '; clamping to ' + max + ' ms')
        return max
    }
    return n
}

// Bound for a single Mongo write (`maxTimeMS`) and for server selection /
// connection / pool-wait. Coherent with cache.js and chain.js, which use the
// same PERSIST_MAX_MS for block and state writes.
function persistMaxMs() {
    return positiveInt('PERSIST_MAX_MS', DEFAULT_PERSIST_MAX_MS, MAX_PERSIST_MS)
}

// How long the serial block-apply path waits for the best-effort jail
// checkpoint. The write itself may keep running in the background; it is
// monotone and fenced, so finishing late cannot overwrite newer state.
function checkpointWaitMs() {
    const wait = positiveInt('PERSIST_CHECKPOINT_WAIT_MS',
        DEFAULT_CHECKPOINT_WAIT_MS, MAX_PERSIST_MS)
    return Math.min(wait, persistMaxMs())
}

// Socket-level timeout. Deliberately much larger than a single write: genesis
// import, snapshots and rebuilds legitimately run one large server-side
// operation for minutes, and aborting the socket crashes callsites that do not
// recover from a driver error. Still finite, and still bounded by the
// per-operation maxTimeMS on the serial apply path.
function dbSocketTimeoutMs() {
    return positiveInt('DB_SOCKET_TIMEOUT_MS', MAX_PERSIST_MS, MAX_PERSIST_MS)
}

function validatePersistTimeouts() {
    return {
        persistMaxMs: persistMaxMs(),
        checkpointWaitMs: checkpointWaitMs(),
        dbSocketTimeoutMs: dbSocketTimeoutMs()
    }
}

// Bound a Mongo promise with a wall-clock timeout. The underlying operation may
// still be in flight; callers that need monotonicity must fence it in the
// document (see the jail checkpoint and the durable finality write).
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

module.exports = {
    persistMaxMs, checkpointWaitMs, dbSocketTimeoutMs, validatePersistTimeouts, withTimeout
}
