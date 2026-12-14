// RUN THIS WHEN UPDATING FOR AUTHOR TIP HARDFORK
const MongoClient = require('mongodb').MongoClient
const url = 'mongodb://localhost:27017'
const dbName = 'avalon'
let updateCount = 0
;(async () => {
    const client = await MongoClient.connect(url)
    const db = client.db(dbName)
    const contents = await db.collection('contents').find({}).toArray()
    for (let c in contents) {
        let updateVotes = contents[c].votes
        for (let v in updateVotes)
            updateVotes[v].gross = updateVotes[v].claimable
        await db.collection('contents').updateOne({_id: contents[c]._id},{$set:{votes:updateVotes}})
        updateCount++
    }
    console.log('updating',contents.length,'docs')
    console.log('update complete')
    await client.close()
    process.exit(0)
})().catch(err => {
    console.error(err)
    process.exit(1)
})