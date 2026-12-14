const blocks = require('../../blocks')

module.exports = {
    init: (app) => {
        /**
         * @api {get} /count Block Height
         * @apiName count
         * @apiGroup Blockchain
         * 
         * @apiSuccess {Integer} count The current block height
         */
        app.get('/count', (req, res) => {
            if (blocks.isOpen)
                return res.send({ count: blocks.height })
            db.collection('blocks').findOne({}, {
                sort: { _id: -1 },
                projection: { _id: 1 }
            }).then(count => {
                if (!count)
                    return res.status(500).send({ error: 'could not get latest block' })
                res.send({ count: count._id })
            }, () => res.status(500).send({ error: 'could not get latest block' }))
        })
    }
}
