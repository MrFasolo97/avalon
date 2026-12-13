const blocks = require('../../blocks')

module.exports = {
    init: (app) => {
        /**
         * @api {get} /block/:number Block Info
         * @apiName block
         * @apiGroup Blockchain
         * 
         * @apiParam {Integer} number Block number to query
         * 
         * @apiSuccess {Integer} _id Block identifier
         * @apiSuccess {String} phash Previous block hash
         * @apiSuccess {Integer} timestamp Block timestamp
         * @apiSuccess {Array} txs Transactions included in block
         * @apiSuccess {String} miner Producer of the block
         * @apiSuccess {String} [missedBy] Scheduled producer of the missed block
         * @apiSuccess {Array} [skips] Scheduled leaders this backup block attests as skipped (Layer S/H)
         * @apiSuccess {Double} [dist] Tokens created in block in terms of 0.01 DTUBE
         * @apiSuccess {Double} [burn] Tokens burned in block in terms of 0.01 DTUBE
         * @apiSuccess {String} hash Block hash
         * @apiSuccess {String} signature Block signature
         */
        app.get('/block/:number', (req, res) => {
            let blockNumber = parseInt(req.params.number)
            if (isNaN(blockNumber))
                return res.status(400).send({error: 'invalid block number'})
            if (blocks.isOpen) {
                let block = {}
                try {
                    block = blocks.read(blockNumber)
                } catch (e) {
                    logr.error('block read failed', e)
                    return res.status(500).send({error: 'block read failed'})
                }
                return res.send(block)
            }
            db.collection('blocks').findOne({ _id: blockNumber }).then(block => {
                if (!block) {
                    res.sendStatus(404)
                    return
                }
                res.send(block)
            }, err => {
                logr.error('block query failed', err)
                res.status(500).send({error: 'query failed'})
            })
        })
    }
}
