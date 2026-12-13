// == Phase 1: mongo.init on the promise driver API ==
// node test/mongo-init-promise.js
//
// mongo.init used the v4 callback overload of MongoClient.connect and
// Db.executeDbAdminCommand. Driver 7 removed both. This pins the converted
// sequence (promise connect, admin().command, state/genesis reads, one callback)
// with a fake driver, so the HTTP/unit suite does not need a live MongoDB.

const assert = require('assert')
const { makeDb } = require('./lib/fakeMongoDb')

global.logr = {
    info() {}, warn() {}, error() {}, debug() {}, trace() {}, cons() {}, fatal() {}
}
require.cache[require.resolve('../src/logger')] = { exports: global.logr }

const db = makeDb('avalon_test')
const adminCommands = []
db.admin = () => ({
    command: async (command) => {
        adminCommands.push(command)
        return { ok: 1 }
    }
})
const client = { db: () => db, close: async () => {} }
let connectCalls = 0
require.cache[require.resolve('mongodb')] = {
    exports: {
        MongoClient: {
            connect: async () => {
                connectCalls++
                return client
            }
        }
    }
}

process.env.DB_NAME = 'avalon_test'
process.env.DB_URL = 'mongodb://fake'
delete process.env.BLOCKS_DIR
delete process.env.REBUILD_STATE

global.config = { originHash: 'h0' }
global.chain = {}
global.eco = {}

const mongo = require('../src/mongo')

async function main() {
    await db.collection('state').insertOne({ _id: 0, headBlock: 0 })
    await db.collection('blocks').insertOne({ _id: 0, hash: 'h0' })

    let calls = 0
    const state = await new Promise((resolve, reject) => {
        try {
            mongo.init((s) => {
                calls++
                resolve(s)
            })
        } catch (e) { reject(e) }
    })

    assert.strictEqual(connectCalls, 1, 'connect must be called once')
    assert.strictEqual(calls, 1, 'init must call back exactly once')
    assert.strictEqual(state._id, 0, 'init must hand back the state document')
    assert.strictEqual(mongo.db, db, 'the active db must be the connected one')
    assert.ok(adminCommands.some(c => c.setParameter === 1),
        'the admin setParameter command must run through admin().command')

    console.log('ALL PASS (mongo.init promise path)')
}

main().catch(e => {
    console.error(e)
    process.exit(1)
})
