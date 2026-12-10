/* eslint-disable no-magic-numbers */
// == Q1: txLimits effective values and enforcement ==
// node test/tx-limits.js
//
// `config.read()` merges history entries with a SHALLOW Object.assign, so a
// `txLimits` entry replaces the whole table. The 241,600 fork used to be written
// as `{28: 0}`, which silently DROPPED every earlier key -- and in
// transaction.js a missing type is ALLOWED. The entry now spells the full table
// out. This test pins both the effective values and the enforcement semantics so
// that a future edit which drops a key fails here instead of on chain.

const assert = require('assert')

const logs = []
global.logr = {
    info: (m) => logs.push(String(m)), warn() {}, error() {}, debug() {},
    cons() {}, fatal() {}, trace() {}, econ() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

const config = require('../src/config.js')

// Transaction ids, from src/transactions/index.js.
const TX = {
    TRANSFER_VT: 14,
    TRANSFER_BW: 15,
    TIPPED_VOTE: 19,
    UNSET_SIG_THRESHOLD: 23,
    NEW_ACCOUNT_WITH_BW: 24,
    COMMENT_EDIT: 28
}
const ALL = Object.values(TX).sort((a, b) => a - b)

// The table from genesis: two master-only, one enabled, three disabled.
const GENESIS = { 14: 2, 15: 2, 19: 0, 23: 1, 24: 1, 28: 1 }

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

const heights = Object.keys(config.history).map(Number).sort((a, b) => a - b)

console.log('=== Q1: txLimits ===\n')
console.log('history heights: ' + heights.join(', ') + '\n')

test('the genesis table is what the comment claims', () => {
    assert.deepStrictEqual(config.read(0).txLimits, GENESIS)
})

test('nothing changes before 241,600', () => {
    assert.deepStrictEqual(config.read(241599).txLimits, GENESIS)
})

test('every type is present from 241,600 on (no key is silently dropped)', () => {
    // This is the regression: a shallow replace used to leave only `28` here, and
    // a missing key means ALLOWED, so 14/15 lost their master-only restriction and
    // 23/24 their disablement without any explicit decision.
    const eff = config.read(241600).txLimits
    for (const t of ALL)
        assert.ok(Object.prototype.hasOwnProperty.call(eff, t),
            'type ' + t + ' must be stated explicitly at 241,600, got ' + JSON.stringify(eff))
})

test('the 241,600 values preserve the behaviour of the old `{28: 0}` entry', () => {
    // Behaviour, not intent: a missing key and an explicit 0 both mean "allowed",
    // so spelling the table out must not change a single decision.
    const eff = config.read(241600).txLimits
    for (const t of ALL)
        assert.strictEqual(!!eff[t], false,
            'type ' + t + ' must be allowed (0) from 241,600, got ' + eff[t])
})

test('every later fork keeps a complete table', () => {
    for (const h of heights) {
        if (h < 241600) continue
        const eff = config.read(h).txLimits
        for (const t of ALL)
            assert.ok(Object.prototype.hasOwnProperty.call(eff, t),
                'type ' + t + ' missing from the effective table at height ' + h)
    }
})

console.log('\n--- enforcement semantics (src/transaction.js) ---')

// Mirror of the two guards in transaction.js:isValid, kept in step by the
// assertions below reading the real source text.
function verdict(table, type, sender, masterName) {
    if (table[type] && table[type] === 1) return 'disabled'
    if (table[type] && table[type] === 2 && sender !== masterName) return 'master-only'
    return 'allowed'
}

test('1 disables, 2 is master-only, 0 and missing are allowed', () => {
    const t = { 14: 2, 15: 1, 19: 0 }
    assert.strictEqual(verdict(t, 14, 'alice', 'dtube'), 'master-only')
    assert.strictEqual(verdict(t, 14, 'dtube', 'dtube'), 'allowed')
    assert.strictEqual(verdict(t, 15, 'alice', 'dtube'), 'disabled')
    assert.strictEqual(verdict(t, 19, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(t, 28, 'alice', 'dtube'), 'allowed', 'missing key = allowed')
})

test('the real transaction.js implements exactly those two guards', () => {
    const fs = require('fs')
    const path = require('path')
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'transaction.js'), 'utf8')
    assert.ok(/config\.txLimits\[tx\.type\] === 1[\s\S]{0,80}transaction type is disabled/.test(src),
        'the 1 = disabled guard must still be present')
    const masterGuard = /=== 2[\s\S]{0,160}can execute this transaction type/.test(src)
    assert.ok(masterGuard, 'the 2 = master-only guard must still be present')
})

test('the effective table at 241,600 allows the types it lifted', () => {
    const eff = config.read(241600).txLimits
    assert.strictEqual(verdict(eff, TX.TRANSFER_VT, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.TRANSFER_BW, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.UNSET_SIG_THRESHOLD, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.NEW_ACCOUNT_WITH_BW, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.COMMENT_EDIT, 'alice', 'dtube'), 'allowed')
})

console.log('\n--- the corrective fork at 13,377,670 ---')

const FIX_HEIGHT = 13377670

test('the corrective height is an epoch boundary like every other fork', () => {
    assert.ok(heights.indexOf(FIX_HEIGHT) !== -1, 'the fork must exist in history')
    assert.strictEqual(FIX_HEIGHT % 5, 0, 'fork heights are multiples of `leaders`')
    for (const h of heights) assert.strictEqual(h % 5, 0, 'fork ' + h + ' must be an epoch boundary')
})

test('one block before it, the 241,600 policy still stands', () => {
    // The window between the two forks must not change behaviour: the correction
    // takes effect exactly at the new height, never earlier.
    const eff = config.read(FIX_HEIGHT - 1).txLimits
    assert.strictEqual(verdict(eff, TX.TRANSFER_VT, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.TRANSFER_BW, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.UNSET_SIG_THRESHOLD, 'alice', 'dtube'), 'allowed')
    assert.strictEqual(verdict(eff, TX.NEW_ACCOUNT_WITH_BW, 'alice', 'dtube'), 'allowed')
})

test('from the corrective height the dropped restrictions are back', () => {
    for (const h of [FIX_HEIGHT, FIX_HEIGHT + 1, 13400000, 14000000]) {
        const eff = config.read(h).txLimits
        assert.strictEqual(verdict(eff, TX.TRANSFER_VT, 'alice', 'dtube'), 'master-only',
            'TRANSFER_VT must be master-only from ' + h)
        assert.strictEqual(verdict(eff, TX.TRANSFER_VT, 'dtube', 'dtube'), 'allowed',
            'the master must keep using it')
        assert.strictEqual(verdict(eff, TX.TRANSFER_BW, 'alice', 'dtube'), 'master-only',
            'TRANSFER_BW must be master-only from ' + h)
        assert.strictEqual(verdict(eff, TX.UNSET_SIG_THRESHOLD, 'alice', 'dtube'), 'disabled',
            'UNSET_SIG_THRESHOLD must be disabled from ' + h)
        assert.strictEqual(verdict(eff, TX.NEW_ACCOUNT_WITH_BW, 'alice', 'dtube'), 'disabled',
            'NEW_ACCOUNT_WITH_BW must be disabled from ' + h)
        // The intended part of the 241,600 change is kept.
        assert.strictEqual(verdict(eff, TX.COMMENT_EDIT, 'alice', 'dtube'), 'allowed',
            'COMMENT_EDIT must stay enabled')
        assert.strictEqual(verdict(eff, TX.TIPPED_VOTE, 'alice', 'dtube'), 'allowed')
    }
})

console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
    + ' (' + passed + ' passed, ' + failed + ' failed)')
process.exit(failed === 0 ? 0 : 1)
