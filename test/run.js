// == Unit-test runner ==
// `npm test`
//
// Runs every test file in a fresh child process so a crashing module cannot
// hide the results of the others, and exits with a non-zero code if any suite
// fails. No DB, no network, no globals setup required beyond what each test
// stubs for itself.

const { spawnSync } = require('child_process')
const path = require('path')

const tests = [
    'quorum-lock.js',
    'qc-shadow.js',
    'qc-wiring.js',
    'qc-justify.js',
    'vote-state.js',
    'observer-finalize.js',
    'monotone-ff.js',
    'leader-health.js',
    'skip-attestation.js',
    'events.js',
    'schedule-determinism.js',
    'consensus-invariants.js',
    'audit-fixes.js',
    'force-finalize.js',
    'pending-blocks.js',
    'force-finalize-fetch.js',
    'halt-breaker.js',
    'ff-eligible-votes.js',
    'eligibility-live-history.js',
    'consensus-endpoints.js',
    'count-endpoint.js',
    'schedule-endpoint.js',
    'block-rank.js',
    'schedule-persist.js',
    'skip-early.js',
    'skip-catchup-and-schedule.js',
    'tx-limits.js',
    'layer-h.js',
    'poss-block-prune.js',
    'block-apply-serialization.js',
    'block-apply-bson-retry.js',
    'block-apply-partial-flush-bson.js',
    'block-apply-partial-flush-mongo.js',
    'jail-determinism.js',
    'jail-checkpoint.js',
    'jail-checkpoint-monotonic.js',
    'competing-candidate-finalize.js',
    'single-vote-handover.js',
    'slow-leader-view-change-drill.js',
    'divergence-rollback.js',
    'state-snapshot.js',
    'p2p-rollback-integration.js',
    'finality-restart.js',
    'mongo-init-promise.js',
    'recover-retry.js',
    'recover-buffer-deadlock.js',
    'recover-stale-pending.js',
    'recover-caught-up.js',
    'recover-buffer-drain.js',
    'recover-cursor.js',
    'r43-false-head.js',
    'mine-block-cap.js',
    'rollback-checkpoint-gap.js',
    'rollback-no-double-apply.js',
    'new-block-relay.js',
    'rollback-rebuild-bson.js',
    'rollback-rebuild-mongo.js',
    'rollback-marker-crash.js',
    'commit-hash.js',
    'vote-proof-wiring.js',
    'force-finalize-relay.js',
    'ff-message-validation.js',
    'p2p-malformed-messages.js',
    'ff-fetch-relay-budget.js',
    'query-block-errors.js',
    'http-r49.js',
    'image-sharp.js'
]

let failed = 0
let passed = 0

// Optional argv filter: `node test/run.js consensus-invariants schedule` runs
// only the suites whose name contains one of the given substrings. No arguments
// (what `npm test` does) runs every suite.
const filters = process.argv.slice(2)
const selected = filters.length
    ? tests.filter(t => filters.some(f => t.indexOf(f) !== -1))
    : tests

for (const t of selected) {
    console.log('\n==> running ' + t)
    const res = spawnSync(process.execPath, [path.join(__dirname, t)], {
        stdio: 'inherit',
        // 60s was not enough for the express-loading audit-fixes suite under
        // host I/O pressure (a transient ETIMEDOUT, while the suite passes
        // standalone in <1s). 120s keeps a genuine hang bounded but removes
        // that flake from an otherwise green run.
        timeout: 120000
    })
    if (res.status !== 0) {
        failed++
        console.log('==> ' + t + ' FAILED')
    } else {
        passed++
        console.log('==> ' + t + ' passed')
    }
}

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' suite(s) FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
