// == MongoDB driver 7: /count must use the promise API ==
// node test/count-endpoint.js
//
// Driver 7 removed the callback overload of collection.findOne(). This route
// was the last direct driver call site still passing a callback: on v7 the
// callback is ignored and the request never answers. The test pins both the
// promise call and the response shape with a fake collection.

const assert = require('assert')

global.blocks = { isOpen: false }
require.cache[require.resolve('../src/blocks')] = { exports: global.blocks }

let seenQuery = null
let seenOptions = null
global.db = {
    collection: (name) => {
        assert.strictEqual(name, 'blocks')
        return {
            findOne: (query, options) => {
                seenQuery = query
                seenOptions = options
                return Promise.resolve({ _id: 42 })
            }
        }
    }
}

const count = require('../src/http/count')
const routes = {}
count.init({ get: (path, handler) => { routes[path] = handler } })

async function main() {
    assert.ok(routes['/count'], 'the /count route must be registered')
    const response = {
        statusCode: 200,
        send: (body) => { response.body = body }
    }
    routes['/count']({}, response)

    // The handler answers from the promise microtask, not a callback.
    await new Promise(resolve => setImmediate(resolve))

    assert.deepStrictEqual(seenQuery, {})
    assert.deepStrictEqual(seenOptions, { sort: { _id: -1 }, projection: { _id: 1 } })
    assert.deepStrictEqual(response.body, { count: 42 })

    global.db.collection = () => ({
        findOne: () => Promise.reject(new Error('mongo down'))
    })
    const failed = {
        statusCode: 200,
        status: (code) => { failed.statusCode = code; return failed },
        send: (body) => { failed.body = body }
    }
    routes['/count']({}, failed)
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(failed.statusCode, 500)
    assert.strictEqual(failed.body.error, 'could not get latest block')

    console.log('ALL PASS (count endpoint promise path)')
}

main().catch(e => {
    console.error(e)
    process.exit(1)
})
