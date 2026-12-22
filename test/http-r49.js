/* eslint-disable no-magic-numbers */
// == R49: two web requests must not crash an API node ==
// node test/http-r49.js
//
// /feed/:username/:author/:link used to read `content.ts` from a null post; and
// /image/avatar|cover used to call `.startsWith()` on numeric profile metadata.
// Both threw inside promise callbacks that Express did not await, producing
// unhandled rejections on Node 24. The shared HTTP wrapper turns any remaining
// async route failure into a 500 without terminating the process.

const assert = require('assert')
const express = require('express')
const nodeHttp = require('http')
const { Readable } = require('stream')
const sharp = require('sharp')
const fetch = globalThis.fetch

global.logr = {
    info() {}, warn() {}, debug() {}, error() {}, cons() {}, trace() {}, fatal() {}, perf() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

let pngBuffer = null
let fetchCalls = 0
require.cache[require.resolve('node-fetch-commonjs')] = {
    exports: async () => {
        fetchCalls++
        return {
            status: 200,
            headers: {
                get: (name) => String(name).toLowerCase() === 'content-length'
                    ? String(pngBuffer.length) : null
            },
            body: Readable.from([pngBuffer])
        }
    }
}
require.cache[require.resolve('../src/http/ssrf')] = {
    exports: {
        isPrivateURL: async () => false,
        resolveAndPin: async () => '127.0.0.1',
        checkRebinding: async () => true
    }
}

let contentPost = null
let contentFindCalls = 0
const accounts = {
    user: { name: 'user', follows: ['bob'] },
    numericAvatar: { name: 'numericAvatar', json: { profile: { avatar: 12345 } } },
    numericCover: { name: 'numericCover', json: { profile: { cover_image: 98765 } } }
}
global.db = {
    collection: (name) => ({
        findOne: (query) => {
            if (name === 'contents') return Promise.resolve(contentPost)
            if (name === 'accounts') return Promise.resolve(accounts[query.name] || null)
            return Promise.resolve(null)
        },
        find: () => {
            contentFindCalls++
            return { toArray: () => Promise.resolve([]) }
        }
    })
}

const httpRouter = require('../src/http')
const feed = require('../src/http/feed')
const image = require('../src/http/image')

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

function buildApp() {
    const app = express()
    httpRouter.wrapAppRoutes(app)
    feed.init(app)
    image.init(app)
    app.get('/boom', async () => { throw new Error('boom') })
    app.get('/sync-boom', () => { throw new Error('sync boom') })
    app.use(httpRouter.errorHandler)
    return app
}

async function main() {
    console.log('=== R49: HTTP malformed profile / feed requests ===\n')
    pngBuffer = await sharp({
        create: { width: 4, height: 4, channels: 3, background: { r: 10, g: 20, b: 30 } }
    }).png().toBuffer()

    const server = nodeHttp.createServer(buildApp())
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    const base = 'http://127.0.0.1:' + server.address().port

    async function request(path) {
        const res = await fetch(base + path)
        const body = Buffer.from(await res.arrayBuffer())
        return { status: res.status, headers: res.headers, body }
    }

    try {
        await test('missing post on the follow-list continuation returns []', async () => {
            contentPost = null
            contentFindCalls = 0
            const res = await request('/feed/user/author/link')
            assert.strictEqual(res.status, 200)
            assert.deepStrictEqual(JSON.parse(res.body.toString()), [])
            assert.strictEqual(contentFindCalls, 0,
                'the continuation query must not run for a missing post')
        })

        await test('a post without a valid timestamp also returns []', async () => {
            contentPost = { author: 'author', link: 'link' }
            contentFindCalls = 0
            const res = await request('/feed/user/author/link')
            assert.strictEqual(res.status, 200)
            assert.deepStrictEqual(JSON.parse(res.body.toString()), [])
            assert.strictEqual(contentFindCalls, 0)
        })

        await test('numeric avatar metadata falls back to the default image', async () => {
            fetchCalls = 0
            const res = await request('/image/avatar/numericAvatar/medium')
            assert.strictEqual(res.status, 200)
            assert.ok(res.headers.get('content-type').includes('image/png'))
            assert.ok(res.body.length > 0)
            assert.strictEqual(fetchCalls, 1, 'the default avatar must be fetched once')
        })

        await test('numeric cover metadata returns 404 instead of throwing', async () => {
            fetchCalls = 0
            const res = await request('/image/cover/numericCover')
            assert.strictEqual(res.status, 404)
            assert.deepStrictEqual(JSON.parse(res.body.toString()), { error: 'invalid cover image url' })
            assert.strictEqual(fetchCalls, 0)
        })

        await test('async route rejection returns 500 and leaves the node alive', async () => {
            const res = await request('/boom')
            assert.strictEqual(res.status, 500)
            assert.deepStrictEqual(JSON.parse(res.body.toString()), { error: 'internal server error' })
            const after = await request('/feed/user/author/link')
            assert.strictEqual(after.status, 200, 'the process must still serve requests')
        })

        await test('sync route throw is wrapped as 500', async () => {
            const res = await request('/sync-boom')
            assert.strictEqual(res.status, 500)
            assert.deepStrictEqual(JSON.parse(res.body.toString()), { error: 'internal server error' })
        })
    } finally {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
    }

    console.log('\n' + (failed === 0 ? 'ALL PASS' : failed + ' FAILED')
        + ' (' + passed + ' passed, ' + failed + ' failed)')
    process.exit(failed === 0 ? 0 : 1)
}

main().catch((err) => {
    console.error(err)
    process.exit(1)
})
