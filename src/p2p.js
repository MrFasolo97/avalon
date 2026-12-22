// Release version, taken from package.json so it changes with the release. It is
// reported in NODE_STATUS (visible via /peers) so operators can run the flag-day
// version census (plan §8.2 gate 1). It used to be a hardcoded constant ('1.6.6')
// that never changed, which made the census unable to tell two releases apart.
// Informational only: no handshake rejects on it.
const version = require('../package.json').version
const commitHash = require('./commitHash').resolve()
const default_port = 6001
const replay_interval = 1500
const discovery_interval = 60000
const keep_alive_interval = 2500
const max_blocks_buffer = 100
const max_peers = process.env.MAX_PEERS || 15
const max_recover_attempts = 25
// How long a single QUERY_BLOCK may stay unanswered before recovery rewinds to
// the real head and asks again. Generous enough for a slow/rate-limited peer,
// short enough that a lost reply does not strand the node behind for good.
const RECOVER_BLOCK_TIMEOUT = parseInt(
    process.env.P2P_RECOVER_BLOCK_TIMEOUT || '15000', 10) || 15000
// R43: a peer that ignores this many block requests is no longer trusted as a
// head hint and is disconnected. This prevents one silent peer from keeping a
// recovery loop alive forever.
const MAX_PEER_BLOCK_MISSES = parseInt(
    process.env.P2P_BLOCK_MISS_LIMIT || '3', 10) || 3
// R19: unsolicited NEW_BLOCKs are accepted only for head+1 (see handleNewBlock);
// the old head+16 window is gone. Anything further ahead simply arrives again as
// head+1 once we apply the intermediate blocks.
// Bounded dedupe set: each relayed block hash is remembered so a re-delivery is
// not amplified. Map keeps insertion order, so the oldest entry is evicted first.
const MAX_RELAYED_HASHES = 2048
// R26: force-finalize fetch/answer relay. The TTL matches the FF round's own
// backoff budget (4 attempts, ~9 s), so a relayed request stays useful for as
// long as the round can still converge, and the bounded maps cannot grow
// without limit on a long-running node.
const FF_RELAY_TTL = 20000
const MAX_FF_RELAYED = 2048
// R40: a forwarded FF_FETCH may only carry hashes this node has seen in a
// signature-verified FORCE_FINALIZE proposal at that height. The observation is
// kept long enough for a round to converge (the FF backoff budget is ~9 s), and
// bounded so a long-running node cannot accumulate proposal hashes forever.
const FF_PROPOSAL_TTL = 60000
const MAX_FF_PROPOSAL_HASHES = 4096
// R40: relaying somebody else's FF_FETCH gets its own small per-origin-socket
// budget. One peer cannot turn this node into an amplifier on every link; the
// budget is counted per forwarded hash, not per frame.
const FF_FETCH_RELAY_WINDOW = 1000
const FF_FETCH_RELAY_MAX = parseInt(process.env.P2P_FF_RELAY_RATE_MAX || '8', 10)
// per-socket throttle for the message types that trigger expensive local work
// (block revalidation, disk reads, consensus rounds)
const msg_rate_window = 1000
const msg_rate_max = parseInt(process.env.P2P_MSG_RATE_MAX || '40', 10)
// R40: FF relay/control traffic (t:7/t:8/t:9) has its own inbound budget so a
// relayed FF_FETCH cannot push an honest link's consensus/block budget over the
// limit. Defaults to the general budget unless overridden.
const ff_rate_max = parseInt(
    process.env.P2P_FF_MSG_RATE_MAX || String(msg_rate_max), 10)
const history_interval = 10000
const keep_history_for = 20000
// R39: a Mongo block lookup failure is transient (server unavailable / timeout).
// It is handled inside the async callback, never thrown; the warning is throttled
// so a peer hammering QUERY_BLOCK while Mongo is down cannot flood the log.
const QUERY_BLOCK_ERROR_LOG_MS = 5000
const p2p_port = process.env.P2P_PORT || default_port
const p2p_host = process.env.P2P_HOST || '::'
const WebSocket = require('ws')
const dns = require('dns').promises
const net = require('net')

// Fisher-Yates shuffle using crypto.randomInt (cryptographically secure)
function secureShuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [arr[i], arr[j]] = [arr[j], arr[i]]
    }
    return arr
}
const crypto = require('crypto')
const { randomBytes } = require('crypto')
const secp256k1 = require('secp256k1')
const bs58 = require('base-x')(config.b58Alphabet)
const blocks = require('./blocks')
const dao = require('./dao')
const daoMaster = require('./daoMaster')
const events = require('./events')
const consensusQuorum = require('./consensusQuorum')
const divergence = require('./divergence')

const MessageType = {
    QUERY_NODE_STATUS: 0,
    NODE_STATUS: 1,
    QUERY_BLOCK: 2,
    BLOCK: 3,
    NEW_BLOCK: 4,
    NEW_TX: 5,
    BLOCK_CONF_ROUND: 6,
    FORCE_FINALIZE: 7,
    FF_FETCH: 8,
    FF_BLOCK: 9
}

let p2p = {
    sockets: [],
    bannedPeers: {},
    peerFailures: {},
    blockSenders: {},
    recoveringBlocks: [],
    recoveredBlocks: {},
    recovering: false,
    recoverAttempt: 0,
    // R18: send time of every QUERY_BLOCK still awaiting a reply, keyed by
    // height. A single "last request" slot loses the stall of an earlier height:
    // recover() asks for head+1 every 80 ms, and if head+1 is dropped while
    // head+2/head+3 arrive, those replies cleared the slot, so the timeout never
    // fired and the blocks sat in recoveredBlocks forever.
    pendingRequests: null,
    // R37: heights whose block has been RECEIVED and handed to addRecursive()
    // but not applied yet, mapped to the number of queued applications and the
    // time the first one was queued. `applyQueue` is strictly serial, so a
    // received block can sit here behind a slow persist while the request that
    // carried it has already been removed from pendingRequests.
    applyingBlocks: null,
    // R17: hashes already relayed (bounded LRU-ish set), so a block received
    // from several peers is forwarded at most once.
    relayedBlocks: null,
    // R40: hashes seen in a signature-verified FORCE_FINALIZE proposal, keyed
    // "height:hash" -> observed-at. A forwarded FF_FETCH may only carry these;
    // an arbitrary string from a peer must never be amplified to our peers.
    ffProposalHashes: null,
    lastDivergenceHeight: null,
    nodeId: null,
    // Highest height for which we hold a candidate block (finalised head or
    // in-flight possBlock). Advertised in NODE_STATUS so a node that just came
    // back online can see that someone already proposed the next height before
    // it mines from its stale local head (F8 fork fix). Old nodes ignore the
    // extra field, so this is wire-compatible in both directions.
    pendingHead: () => {
        let head = chain.getLatestBlock()._id
        const cands = consensus.possBlocks || []
        for (let i = 0; i < cands.length; i++)
            if (cands[i] && cands[i].block && cands[i].block._id > head)
                head = cands[i].block._id
        return head
    },
    // Hash of the local block stored at `height`, or null when we cannot verify
    // it (not in the in-memory window and not readable from the block store).
    // Used to tell a duplicate delivery apart from a real conflicting block
    // BEFORE any divergence event or rollback is considered.
    localHashAt: (height) => {
        if (!Number.isInteger(height) || height < 0) return null
        const recent = chain.recentBlocks || []
        for (let i = recent.length - 1; i >= 0; i--)
            if (recent[i] && recent[i]._id === height)
                return recent[i].hash || null
        try { return blocks.isOpen ? (blocks.read(height).hash || null) : null }
        catch (e) { return null }
    },
    // R43: `head_block` in a NODE_STATUS is only a hint until backed by a valid
    // block. A peer cannot have produced more than one block per blockTime since
    // our last valid block, so an announced height far beyond that elapsed-time
    // budget is rejected before it can start recovery or stop mining.
    isPeerHeadPlausible: (status, now = Date.now()) => {
        if (!status || status.origin_block !== config.originHash) return false
        if (!Number.isInteger(status.head_block) || status.head_block < 0) return false
        const head = chain.getLatestBlock()
        if (!head || !Number.isInteger(head._id)) return false
        if (status.head_block <= head._id) return true
        const headTs = Number(head.timestamp)
        // Older/unit-test chain snapshots may omit the timestamp; keep the
        // previous behaviour there instead of inventing a bound.
        if (!Number.isFinite(headTs)) return true
        const blockTime = Math.max(1, Number(config.blockTime) || 1)
        const elapsed = Math.max(0, now - headTs)
        // Allow a small margin for timestamp drift and missed slots.
        const margin = Math.max(2, Number(config.leaders) || 0)
        const maxAhead = Math.floor(elapsed / blockTime) + margin
        return status.head_block <= head._id + maxAhead
    },
    // R43: `pending_head` is advertised in the same untrusted status. A peer can
    // only have a candidate for its own head+1, never an arbitrary height; keep
    // it from making minerWorker yield during the post-catch-up grace window.
    isPeerPendingHeadPlausible: (status, now = Date.now()) => {
        if (!p2p.isPeerHeadPlausible(status, now)) return false
        if (status.pending_head === undefined || status.pending_head === null)
            return true
        if (!Number.isInteger(status.pending_head) || status.pending_head < 0)
            return false
        if (status.pending_head > status.head_block + 1) return false
        return p2p.isPeerHeadPlausible(Object.assign({}, status, {
            head_block: status.pending_head
        }), now)
    },
    // R43: per-peer answer accounting for QUERY_BLOCK. The global pending map
    // says which height is outstanding; these entries say which peer ignored it.
    noteBlockRequest: (ws, height, now = Date.now()) => {
        if (!ws || !Number.isInteger(height)) return
        if (!ws.blockRequests) ws.blockRequests = new Map()
        ws.blockRequests.set(height, now)
    },
    noteBlockReply: (ws, height) => {
        if (!ws) return
        if (ws.blockRequests && Number.isInteger(height)) {
            const had = ws.blockRequests.delete(height)
            if (had) {
                ws.blockMisses = 0
                ws.lastBlockReplyAt = Date.now()
            }
        }
    },
    expirePeerBlockRequests: (now = Date.now()) => {
        const sockets = (p2p.sockets || []).slice()
        for (let i = 0; i < sockets.length; i++) {
            const ws = sockets[i]
            if (!ws || !ws.blockRequests || ws.blockRequests.size === 0) continue
            let expired = false
            for (const [height, sentAt] of Array.from(ws.blockRequests.entries())) {
                if (now - sentAt < RECOVER_BLOCK_TIMEOUT) continue
                ws.blockRequests.delete(height)
                expired = true
                ws.blockMisses = (ws.blockMisses || 0) + 1
                logr.debug('Peer missed QUERY_BLOCK #' + height
                    + ' (' + ws.blockMisses + '/' + MAX_PEER_BLOCK_MISSES + ')')
                if (ws.blockMisses >= MAX_PEER_BLOCK_MISSES) {
                    ws.unreliableHead = true
                    logr.warn('Peer missed ' + ws.blockMisses
                        + ' block requests without a reply; isolating peer')
                    try { if (typeof ws.close === 'function') ws.close() } catch (e) {}
                    p2p.closeConnection(ws)
                    break
                }
            }
            if (expired && ws.blockRequests.size === 0) continue
        }
    },
    // R43: when a peer claims to be ahead we first ask for head+1 WITHOUT
    // setting `recovering`. Mining/voting continue until a valid block proves
    // the peer really holds the next height; that block's apply path then
    // calls recover() and enters normal catch-up.
    probeAhead: () => {
        if (p2p.recovering) return false
        const now = Date.now()
        p2p.expirePeerBlockRequests(now)
        const headBlock = chain.getLatestBlock()
        if (!headBlock || !Number.isInteger(headBlock._id)) return false
        const head = headBlock._id
        const aheadPeers = []
        for (let i = 0; i < p2p.sockets.length; i++) {
            const ws = p2p.sockets[i]
            if (!ws || !ws.node_status) continue
            if (!p2p.isPeerHeadPlausible(ws.node_status, now)) continue
            if (ws.node_status.head_block > head) aheadPeers.push(ws)
        }
        if (aheadPeers.length === 0) return false
        const next = head + 1
        const pendingAt = p2p.pendingRequests ? p2p.pendingRequests.get(next) : null
        if (pendingAt) {
            if (now - pendingAt < RECOVER_BLOCK_TIMEOUT) return true
            p2p.clearPendingRequest(next)
            p2p.recoveringBlocks = (p2p.recoveringBlocks || []).filter(h => h !== next)
        }
        if (p2p.isApplying(next)) return true
        secureShuffle(aheadPeers)
        const targets = aheadPeers.slice(0, Math.min(3, aheadPeers.length))
        p2p.markPendingRequest(next)
        if (!p2p.recoveringBlocks) p2p.recoveringBlocks = []
        p2p.recoveringBlocks.push(next)
        for (let i = 0; i < targets.length; i++) {
            const ch = targets[i]
            setTimeout(() => {
                try {
                    p2p.noteBlockRequest(ch, next)
                    p2p.sendJSON(ch, {t: MessageType.QUERY_BLOCK, d: next})
                } catch(e){}
            }, i * 25)
        }
        logr.debug('Probing next block #' + next + ' from ' + targets.length
            + ' peer(s) claiming a higher head (local #' + head + ')')
        return true
    },
    init: () => {
        p2p.generateNodeId()
        let server = new WebSocket.Server({host:p2p_host, port: p2p_port, maxPayload: 10 * 1024 * 1024})
        server.on('connection', ws => p2p.handshake(ws))
        logr.info('Listening websocket p2p port on: ' + p2p_port)
        logr.info('Version:',version)
        setTimeout(() => {
            p2p.refresh(true)
            setInterval(() => p2p.refresh(), replay_interval)
            // Keep the peers' head_block fresh: node_status is otherwise only
            // updated at handshake, so `refresh()`/recovery would compare against
            // a stale head and never notice a small (1-block) gap after a
            // partition heal. We reuse the socket's challenge hash as the random
            // so the reply verifies against the stored challenge.
            setInterval(() => p2p.refreshStatuses(), 5000)
        }, replay_interval)
        if (!process.env.NO_DISCOVERY || process.env.NO_DISCOVERY === '0' || process.env.NO_DISCOVERY === 0) {
            setInterval(function(){p2p.discoveryWorker()}, discovery_interval)
            p2p.discoveryWorker(true)
        }
        setInterval(function(){p2p.cleanRoundConfHistory()}, history_interval)
    },
    generateNodeId: () => {
        p2p.nodeId = chain.getNewKeyPair()
        logr.info('P2P ID: '+p2p.nodeId.pub)
    },
    discoveryWorker: (isInit = false) => {
        // Best-effort: discovery runs on an interval, so it must NEVER throw out
        // of it. A half-open socket (no _socket) or a malformed ws URL used to
        // throw here and kill discovery for good.
        try {
            let leaders = chain.generateLeaders(false, true, config.leaders*3, 0)
            const excluded = (process.env.DISCOVERY_EXCLUDE ? process.env.DISCOVERY_EXCLUDE.split(',') : [])
            for (let i = 0; i < leaders.length; i++) {
                if (p2p.sockets.length >= max_peers) {
                    logr.debug('We already have maximum peers: '+p2p.sockets.length+'/'+max_peers)
                    break
                }
                const leader = leaders[i]
                if (!leader.ws) continue
                if (excluded.indexOf(leader.name) > -1) continue

                // Validate the advertised endpoint before touching it.
                let leaderIp
                try {
                    const parsed = new URL(leader.ws)
                    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:')
                        continue
                    leaderIp = parsed.hostname
                } catch (error) {
                    logr.debug('Discovery: wrong ws for leader '+leader.name+' '+leader.ws)
                    continue
                }
                if (p2p.isBanned && p2p.isBanned(leaderIp)) {
                    logr.trace('Discovery: skipping banned '+leader.name+' ('+leaderIp+')')
                    continue
                }

                let isConnected = false
                for (let w = 0; w < p2p.sockets.length; w++) {
                    const sock = p2p.sockets[w]
                    // A half-open socket (network partition) has no _socket; this
                    // access used to throw and stop discovery.
                    if (!sock || !sock._socket || !sock._socket.remoteAddress) continue
                    let ip = sock._socket.remoteAddress
                    if (ip.indexOf('::ffff:') > -1)
                        ip = ip.replace('::ffff:', '')
                    if (leaderIp === ip) {
                        logr.trace('Already peered with '+leader.name)
                        isConnected = true
                        break
                    }
                }
                if (!isConnected) {
                    logr[isInit ? 'info' : 'debug']('Trying to connect to '+leader.name+' '+leader.ws)
                    p2p.connect([leader.ws], isInit)
                }
            }
        } catch (error) {
            logr.warn('discoveryWorker error (ignored): ' + error.message)
        }
    },
    keepAlive: async () => {
        // Ensure every peer explicitly listed in PEERS stays connected.
        //
        // This is a self-rescheduling async chain: it re-arms itself at the END
        // (see finally). Anything that threw in the middle used to break the
        // chain, and the node never reconnected to its PEERS again — which is
        // exactly what left miners with 0 peers after a full-cluster restart
        // (bootstrap included) and stalled the chain. Wrap the body so the chain
        // always survives, and reconnect on the next tick.
        try {
            let peers = process.env.PEERS ? process.env.PEERS.split(',') : []
            let toConnect = []
            for (let p = 0; p < peers.length; p++) {
                let connected = false
                let colonSplit = peers[p].replace(/^wss?:\/\//,'').split(':')
                let port = parseInt(colonSplit.pop())
                let address = colonSplit.join(':').replace('[','').replace(']','')
                let resolved = null
                if (!net.isIP(address))
                    try {
                        resolved = (await dns.lookup(address)).address
                    } catch (e) {
                        // Do NOT skip the peer on a transient DNS failure: without
                        // a resolved IP we cannot dedup, so attempt the connect
                        // anyway (the ws client re-resolves; if DNS is really down
                        // the attempt just fails harmlessly).
                        logr.debug('dns lookup failed for '+address)
                    }
                if (resolved)
                    for (let s = 0; s < p2p.sockets.length; s++) {
                        const sock = p2p.sockets[s]
                        // Only an OPEN, live socket counts as connected. A socket
                        // left behind by a network partition (half-open / already
                        // closing) has no `_socket` and used to match here anyway —
                        // which both threw and made keepAlive think the peer was
                        // still connected, so it never reconnected after
                        // `docker network disconnect`.
                        if (sock.readyState !== WebSocket.OPEN || !sock._socket) continue
                        if (sock._socket.remoteAddress
                        && sock._socket.remoteAddress.replace('::ffff:','') === resolved
                        && sock._socket.remotePort === port) {
                            connected = true
                            break
                        }
                    }
                if (!connected)
                    toConnect.push(peers[p])
            }
            p2p.connect(toConnect)
        } catch (e) {
            logr.warn('keepAlive error (ignored, retrying next tick): ' + e.message)
        } finally {
            setTimeout(p2p.keepAlive, keep_alive_interval)
        }
    },
    connect: (newPeers,isInit = false) => {
        newPeers.forEach((peer) => {
            let ws = new WebSocket(peer)
            ws.on('open', () => p2p.handshake(ws))
            ws.on('error', () => {
                logr[isInit ? 'warn' : 'debug']('peer connection failed', peer)
            })
        })
    },
    handshake: (ws) => {
        if (process.env.OFFLINE) {
            logr.warn('Incoming handshake refused because OFFLINE')
            ws.close(); return
        }
        if (p2p.sockets.length >= max_peers) {
            logr.warn('Incoming handshake refused because already peered enough '+p2p.sockets.length+'/'+max_peers)
            ws.close(); return
        }
        // refuse connection from banned peers
        let remoteIp = ws._socket.remoteAddress
        if (remoteIp.indexOf('::ffff:') > -1)
            remoteIp = remoteIp.replace('::ffff:', '')
        if (p2p.isBanned(remoteIp)) {
            logr.warn('Refused handshake from banned peer ' + remoteIp)
            ws.close(); return
        }
        // close connection if we already have this peer ip in our connected sockets
        for (let i = 0; i < p2p.sockets.length; i++)
            if (p2p.sockets[i]._socket.remoteAddress === ws._socket.remoteAddress
                && p2p.sockets[i]._socket.remotePort === ws._socket.remotePort) {
                ws.close()
                return
            }
        logr.debug('Handshaking new peer', ws.url || ws._socket.remoteAddress+':'+ws._socket.remotePort)
        let random = randomBytes(config.randomBytesLength).toString('hex')
        ws.challengeHash = random
        ws.lastStatusAt = Date.now()
        ws.pendingDisconnect = setTimeout(function() {
            for (let i = 0; i < p2p.sockets.length; i++)
                if (p2p.sockets[i].challengeHash === random) {
                    p2p.sockets[i].close()
                    logr.warn('A peer did not reply to NODE_STATUS')
                    continue
                }
        }, 1000)
        p2p.sockets.push(ws)
        p2p.messageHandler(ws)
        p2p.errorHandler(ws)
        p2p.sendJSON(ws, {
            t: MessageType.QUERY_NODE_STATUS,
            d: {
                nodeId: p2p.nodeId.pub,
                random: random
            }
        })
    },
    messageHandler: (ws) => {
        // Throttle cost-driving message types per socket. NODE_STATUS messages
        // (t 0/1) are excluded: they only carry the handshake and are cheap.
        //
        // R33: FF_FETCH (t:8) and FF_BLOCK (t:9) belong in this list. They were
        // missing while the relay added by R26 forwards both of them to every
        // other socket, so one peer could make this node amplify: each inbound
        // fetch became N-1 outbound fetches, unbounded in rate. That is the R17
        // shape again -- a message that costs us work and reaches our peers, with
        // no budget attached.
        ws.msgWindow = Date.now()
        ws.msgCount = 0
        // R40: FF relay/control traffic gets its own counter. A relayed FF_FETCH
        // must not consume the consensus/block budget of the link it is sent on,
        // otherwise one peer's requests can get an honest neighbour disconnected
        // on a link that is otherwise within its normal consensus rate.
        ws.ffWindow = Date.now()
        ws.ffCount = 0
        ws.isRateLimited = (t) => {
            const ff = t === MessageType.FORCE_FINALIZE
                || t === MessageType.FF_FETCH || t === MessageType.FF_BLOCK
            const general = t === MessageType.QUERY_BLOCK
                || t === MessageType.NEW_BLOCK || t === MessageType.BLOCK_CONF_ROUND
            if (!ff && !general) return false
            const now = Date.now()
            if (ff) {
                if (now - ws.ffWindow >= msg_rate_window) {
                    ws.ffWindow = now
                    ws.ffCount = 0
                }
                ws.ffCount++
                if (ws.ffCount > ff_rate_max) {
                    logr.warn('P2P FF message rate limit exceeded (t=' + t + ', count='
                        + ws.ffCount + '/' + ff_rate_max + ' per ' + msg_rate_window
                        + 'ms), disconnecting peer')
                    return true
                }
                return false
            }
            if (now - ws.msgWindow >= msg_rate_window) {
                ws.msgWindow = now
                ws.msgCount = 0
            }
            ws.msgCount++
            if (ws.msgCount > msg_rate_max) {
                logr.warn('P2P message rate limit exceeded (t=' + t + ', count='
                    + ws.msgCount + '/' + msg_rate_max + ' per ' + msg_rate_window
                    + 'ms), disconnecting peer')
                return true
            }
            return false
        }
        ws.on('message', (data) => {
            const malformed = (reason, code) => {
                logr.warn('P2P malformed message: ' + reason + ' — disconnecting peer')
                try { ws.close(code || 1002, 'malformed message') } catch (e) {}
            }
            const handlerError = (error) => {
                logr.error('P2P message handler error: '
                    + (error && error.stack ? error.stack : error))
                try { ws.close(1011, 'message handler error') } catch (e) {}
            }
            try {
                let message
                try {
                    message = JSON.parse(data)
                } catch(e) {
                    return malformed('non-JSON')
                }
                if (!message || typeof message !== 'object' || Array.isArray(message)
                || typeof message.t !== 'number' || !Number.isInteger(message.t))
                    return malformed('missing or invalid type')
                if (message.d === undefined || message.d === null)
                    return malformed('missing payload')
                if (ws.isRateLimited(message.t)) return ws.close()
                // logr.debug('P2P-IN '+message.t)

                switch (message.t) {
                case MessageType.QUERY_NODE_STATUS:
                    // a peer is requesting our node status
                    if (typeof message.d !== 'object' || Array.isArray(message.d)
                    || typeof message.d.nodeId !== 'string'
                    || typeof message.d.random !== 'string')
                        return malformed('invalid QUERY_NODE_STATUS')
                    if (!/^[0-9a-fA-F]{64}$/.test(message.d.random))
                        return malformed('QUERY_NODE_STATUS random must be exactly 32 bytes')
                    let wsNodeId = message.d.nodeId
                    if (wsNodeId === p2p.nodeId.pub) {
                        logr.warn('Peer disconnected: same P2P ID')
                        ws.close()
                        return
                    }

                    // Preserve the rest of the recorded status: replacing it outright
                    // dropped head_block/origin_block, so a periodic status probe left
                    // the peer invisible to refresh()/recover() (no origin_block).
                    const statusSocket = p2p.sockets[p2p.sockets.indexOf(ws)]
                    if (!statusSocket) return malformed('unknown socket')
                    let knownStatus = statusSocket.node_status
                    if (!knownStatus) knownStatus = {}
                    knownStatus.nodeId = message.d.nodeId
                    statusSocket.node_status = knownStatus

                    let sign = secp256k1.ecdsaSign(Buffer.from(message.d.random, 'hex'), bs58.decode(p2p.nodeId.priv))
                    sign = bs58.encode(sign.signature)

                    let d = {
                        origin_block: config.originHash,
                        head_block: chain.getLatestBlock()._id,
                        head_block_hash: chain.getLatestBlock().hash,
                        previous_block_hash: chain.getLatestBlock().phash,
                        pending_head: p2p.pendingHead(),
                        // Transferable COMMIT proof for our head: finality evidence
                        // a diverged peer can verify before considering a rollback.
                        headVoteProof: consensus.getVoteProof
                            ? consensus.getVoteProof(chain.getLatestBlock()._id, chain.getLatestBlock().hash)
                            : [],
                        nodeId: p2p.nodeId.pub,
                        version: version,
                        commit: commitHash,
                        sign: sign
                    }
                    p2p.sendJSON(ws, {t: MessageType.NODE_STATUS, d:d})
                    break

                case MessageType.NODE_STATUS:
                    // we received a peer node status
                    if (typeof message.d !== 'object' || Array.isArray(message.d)
                    || typeof message.d.sign !== 'string')
                        return malformed('invalid NODE_STATUS')
                    const nodeSocket = p2p.sockets[p2p.sockets.indexOf(ws)]
                    if (!nodeSocket || !nodeSocket.node_status
                    || typeof nodeSocket.node_status.nodeId !== 'string')
                        return malformed('NODE_STATUS before QUERY_NODE_STATUS')
                    let nodeId = nodeSocket.node_status.nodeId
                    if (typeof message.d.nodeId !== 'string' || message.d.nodeId !== nodeId)
                        return malformed('NODE_STATUS nodeId mismatch')
                    let challengeHash = nodeSocket.challengeHash
                    if (!challengeHash)
                        return malformed('NODE_STATUS before challenge')
                    if (message.d.origin_block !== config.originHash) {
                        logr.debug('Different chain id, disconnecting')
                        return ws.close()
                    }
                    try {
                        let isValidSignature = secp256k1.ecdsaVerify(
                            bs58.decode(message.d.sign),
                            Buffer.from(challengeHash, 'hex'),
                            bs58.decode(nodeId))
                        if (!isValidSignature) {
                            logr.warn('Wrong NODE_STATUS signature, disconnecting')
                            ws.close()
                            return
                        }
                        // R43: a signed status is still only an unauthenticated
                        // claim about another node's head. Reject heights that
                        // cannot exist given the time since our last valid block.
                        if (!p2p.isPeerHeadPlausible(message.d)
                        || !p2p.isPeerPendingHeadPlausible(message.d)) {
                            logr.warn('Peer announced implausible head block #'
                                + String(message.d.head_block) + ' (local #'
                                + chain.getLatestBlock()._id + '), disconnecting')
                            malformed('implausible head block')
                            p2p.closeConnection(ws)
                            return
                        }

                        for (let i = 0; i < p2p.sockets.length; i++)
                            if (i !== p2p.sockets.indexOf(ws)
                            && p2p.sockets[i].node_status
                            && p2p.sockets[i].node_status.nodeId === nodeId) {
                                logr.debug('Peer disconnected because duplicate connections')
                                p2p.sockets[i].close()
                            }

                        clearTimeout(nodeSocket.pendingDisconnect)
                        delete message.d.sign
                        nodeSocket.node_status = message.d
                        nodeSocket.lastStatusAt = Date.now()
                    } catch (error) {
                        logr.error('Error during NODE_STATUS verification', error)
                        malformed('NODE_STATUS verification error')
                    }

                    break

                case MessageType.QUERY_BLOCK:
                    // a peer wants to see the data in one of our stored blocks
                    if (typeof message.d !== 'string' && typeof message.d !== 'number')
                        return malformed('invalid QUERY_BLOCK payload')
                    const blockId = parseInt(message.d, 10)
                    if (isNaN(blockId) || blockId < 0)
                        return malformed('invalid QUERY_BLOCK height')
                    if (blocks.isOpen) {
                        let block = {}
                        try {
                            block = blocks.read(blockId)
                        } catch (e) {
                            logr.debug('QUERY_BLOCK #' + blockId + ' not readable: ' + e.message)
                            break
                        }
                        p2p.sendJSON(ws, {t:MessageType.BLOCK, d:block})
                    } else
                        db.collection('blocks').findOne({_id: blockId}).then(block => {
                            if (!block) {
                                logr.debug('QUERY_BLOCK #' + blockId + ' not found')
                                return
                            }
                            p2p.sendJSON(ws, {t:MessageType.BLOCK, d:block})
                        }, err => {
                        // Never throw out of this async path: an uncaught
                        // exception here can take the node down, while the
                        // requester's recovery already retries a missing
                        // QUERY_BLOCK reply. Send nothing and log (throttled).
                            const now = Date.now()
                            if (!p2p._queryBlockErrorAt
                        || now - p2p._queryBlockErrorAt >= QUERY_BLOCK_ERROR_LOG_MS) {
                                p2p._queryBlockErrorAt = now
                                logr.warn('QUERY_BLOCK #' + blockId + ' lookup failed: '
                                + (err.message || err) + ' (not sending a block)')
                            }
                        })
                    break

                case MessageType.BLOCK:
                // a peer sends us a block we requested with QUERY_BLOCK
                    if (typeof message.d !== 'object' || Array.isArray(message.d)
                || !Number.isInteger(message.d._id))
                        return malformed('invalid BLOCK payload')
                    p2p.noteBlockReply(ws, message.d._id)
                    if (!p2p.recoveringBlocks.includes(message.d._id)) return
                    // R18: clear the timestamp for THIS height only. Clearing a
                    // single shared slot here is what masked the stall of an earlier
                    // height whenever a later reply arrived.
                    p2p.clearPendingRequest(message.d._id)
                    for (let i = 0; i < p2p.recoveringBlocks.length; i++)
                        if (p2p.recoveringBlocks[i] === message.d._id) {
                            p2p.recoveringBlocks.splice(i, 1)
                            break
                        }
                            
                    if (chain.getLatestBlock()._id+1 === message.d._id) {
                    // R37: one copy of head+1 is already in the serial apply
                    // queue. Queueing every duplicate reply is what produced the
                    // burst of `invalid index` / "Ignoring duplicate" lines when a
                    // stuck queue finally moved. The pending marker was already
                    // cleared above, so a failed apply still triggers its own
                    // retry.
                        if (p2p.isApplying(message.d._id)) break
                        p2p.addRecursive(message.d)
                    } else {
                        p2p.recoveredBlocks[message.d._id] = message.d
                        // R43: a stale reply to an old probe is not evidence that
                        // this node is behind; never turn it into a recovery.
                        if (p2p.recovering) p2p.recover()
                    }
                    break

                case MessageType.NEW_BLOCK:
                    if (typeof message.d !== 'object' || Array.isArray(message.d))
                        return malformed('invalid NEW_BLOCK payload')
                    p2p.handleNewBlock(ws, message)
                    break
                
                case MessageType.NEW_TX:
                // we received a new transaction from a peer
                    if (p2p.recovering) return
                    if (typeof message.d !== 'object' || Array.isArray(message.d))
                        return malformed('invalid NEW_TX payload')
                    let tx = message.d
                    if (!Number.isInteger(tx.type)) return malformed('invalid tx type')

                    // if the pool is already full, do nothing at all
                    if (transaction.isPoolFull())
                        break

                    // if its already in the mempool, it means we already handled it
                    if (transaction.isInPool(tx))
                        break
                
                    transaction.isValid(tx, new Date().getTime(), function(isValid, error) {
                        try {
                            if (isValid) {
                            // if its valid we add to mempool and broadcast it to our peers
                                transaction.addToPool([tx])
                                p2p.broadcast({t:5, d:tx})
                                return
                            }
                            if (error && /unknown transaction type|invalid tx type|forbidden transaction type/i.test(String(error)))
                                malformed('invalid transaction: ' + error)
                        } catch (e) {
                            handlerError(e)
                        }
                    })
                    break

                case MessageType.BLOCK_CONF_ROUND:
                // we are receiving a consensus round confirmation
                // it should come from one of the elected leaders, so let's verify signature
                    if (p2p.recovering) return
                    if (!message.s || typeof message.s !== 'object' || Array.isArray(message.s)
                || typeof message.s.s !== 'string' || typeof message.s.n !== 'string')
                        return malformed('invalid vote envelope')
                    if (!message.d || typeof message.d !== 'object' || Array.isArray(message.d)
                || !message.d.b || typeof message.d.b !== 'object')
                        return malformed('invalid vote payload')
                    // Vote freshness: ±(consensusRounds+2)·blockTime instead of the old
                    // ±2·blockTime (plan §5.4). Consensus votes are not block content, so a
                    // wider window removes clock-skew-induced vote dropping without weakening
                    // anti-replay, which is provided by the `processed` signature dedupe below
                    // and by the per-(height, phase) distinct-signer counting.
                    const voteWindow = (config.consensusRounds + 2) * config.blockTime
                    if (!Number.isFinite(message.d.ts)
                || !Number.isInteger(message.d.ts) || message.d.ts <= 0)
                        return malformed('invalid vote timestamp')
                    if (message.d.ts + voteWindow < new Date().getTime() ||
                    message.d.ts - voteWindow > new Date().getTime()) return

                    logr.cons(message.s.n+' U-R'+message.d.r)

                    if (p2p.sockets[p2p.sockets.indexOf(ws)]) {
                        if (!p2p.sockets[p2p.sockets.indexOf(ws)].sentUs)
                            p2p.sockets[p2p.sockets.indexOf(ws)].sentUs = []
                        p2p.sockets[p2p.sockets.indexOf(ws)].sentUs.push([message.s.s,new Date().getTime()])
                    }

                    const now = Date.now()
                    const blockTime2x = 2 * config.blockTime
                    consensus.processed = consensus.processed.filter(p => p[1] + blockTime2x >= now)
                    for (let i = 0; i < consensus.processed.length; i++)
                        if (consensus.processed[i][0].s.s === message.s.s)
                            return
                    consensus.processed.push([message, now])

                    consensus.verifySignature(message, function(isValid) {
                        try {
                            if (!isValid && !p2p.recovering) {
                                logr.warn('Received wrong consensus signature', message)
                                malformed('invalid consensus signature')
                                return
                            }

                            // bounce the message to peers
                            p2p.broadcastNotSent(message)

                            // always try to precommit in case its the first time we see it
                            consensus.round(0, message.d.b, function(validationStep) {
                                if (validationStep === -1) {
                                // logr.trace('Ignored BLOCK_CONF_ROUND')
                                } else if (validationStep === 0) {
                                // block is being validated, we queue the message
                                    if (consensus.queue.length >= consensus.maxQueueSize)
                                        logr.warn('Consensus queue at capacity, dropping message')
                                    else
                                        consensus.queue.push(message)
                                    logr.debug('Added to queue')
                                } else
                                // process the message inside the consensus
                                    consensus.remoteRoundConfirm(message)
                            })
                        } catch (e) {
                            handlerError(e)
                        }
                    })
                    break

                case MessageType.FORCE_FINALIZE:
                    if (!message.s || typeof message.s !== 'object' || Array.isArray(message.s)
                || typeof message.s.s !== 'string' || typeof message.s.n !== 'string')
                        return malformed('invalid FF envelope')
                    if (!message.d || typeof message.d !== 'object' || Array.isArray(message.d))
                        return malformed('invalid FF payload')
                    // Verify signature before any dedup to prevent unauthenticated poison
                    consensus.verifySignature(message, function(isValid) {
                        try {
                            if (!isValid) {
                                logr.warn('Received wrong FF signature from ' + message.s.n)
                                malformed('invalid FF signature')
                                return
                            }
                            // R40: the signature covers the whole message, including
                            // `d.hashes`. Remember those hashes as "proposed at this
                            // height"; an FF_FETCH relay may only carry hashes from this
                            // set, never an arbitrary string supplied by a peer.
                            p2p.noteForceFinalizeProposal(message)
                            // R25: record the signature on the RECEIVING socket so
                            // broadcastNotSent() can suppress the echo, exactly as the
                            // BLOCK_CONF_ROUND branch above already does for t:6.
                            //
                            // Without this line `sentUs` stayed empty for proposals, so
                            // broadcastNotSent() skipped nobody and relayed the proposal
                            // to EVERY socket — including the one it just arrived on.
                            // The peer then relayed it back, and the two ping-ponged the
                            // same signed message forever: 23k-6k rate-limit hits per
                            // second on the hub for 69 s during G12, mass socket
                            // disconnects, re-handshakes and a repeated flood.
                            //
                            // R24 removed the 120 s signature cache because it also ate
                            // legitimate RETRIES of a round (byte-identical messages).
                            // This is the correct discriminator: the cache is about
                            // RELAY, not about processing. A retry is still processed
                            // and counted below; it is only not echoed back to the peer
                            // it came from, which already has it.
                            if (p2p.sockets[p2p.sockets.indexOf(ws)]) {
                                if (!p2p.sockets[p2p.sockets.indexOf(ws)].sentUs)
                                    p2p.sockets[p2p.sockets.indexOf(ws)].sentUs = []
                                p2p.sockets[p2p.sockets.indexOf(ws)].sentUs.push([message.s.s, new Date().getTime()])
                            }
                            p2p.broadcastNotSent(message)
                            consensus.handleForceFinalizeProposal(message)
                        } catch (e) {
                            handlerError(e)
                        }
                    })
                    break

                case MessageType.FF_FETCH: {
                // R33: validate before doing anything with the request.
                //
                // The handler used to check only `Number.isInteger(height)`, then
                // serve from `possBlocks`/disk and, on a miss, relay to every
                // other socket. With no shape check and no rate limit
                // (isRateLimited did not include t:8) one peer could drive the
                // node: each inbound frame became up to N-1 outbound frames.
                    const req = p2p.validateForceFinalizeFetch(message.d)
                    if (!req)
                        return malformed('invalid or irrelevant FF_FETCH')

                    let ffServed = false
                    for (const ffHash of req.hashes) {
                    // A candidate may live only in the FF proposal set: a node
                    // that received the proposal (or kept it after a restart)
                    // must still be able to serve it. Looking only at possBlocks
                    // made the fetch fail with "not held locally" while the
                    // candidate was in ffProposals, which could leave a halted
                    // chain split after a restart (G12).
                        const found = consensus.ffBlockOf
                            ? consensus.ffBlockOf(req.height, ffHash)
                            : (consensus.findPossBlockByHash && consensus.findPossBlockByHash(ffHash)
                                ? consensus.findPossBlockByHash(ffHash).block : null)
                        if (found) {
                            p2p.sendJSON(ws, { t: MessageType.FF_BLOCK, d: found })
                            ffServed = true
                            continue
                        }
                        // Fall back to disk if we have it and it matches the height
                        if (!blocks.isOpen) continue
                        try {
                            const fromDisk = blocks.read(req.height)
                            if (fromDisk && fromDisk.hash === ffHash) {
                                p2p.sendJSON(ws, { t: MessageType.FF_BLOCK, d: fromDisk })
                                ffServed = true
                            }
                        } catch (e) {
                        // block not stored locally
                        }
                    }
                    // R26: relay the request when we cannot serve it ourselves, so a
                    // candidate held by a sibling across the hub is still reachable.
                    // R33: only a request that passed validation is relayed, and the
                    // per-socket rate limit above bounds how often that can happen.
                    if (!ffServed && p2p.relayForceFinalizeFetch) {
                        logr.cons('FF_FETCH relay ' + req.height
                        + ' [' + req.hashes.map(h => String(h).substr(0, 8)).join(',') + ']: not held locally')
                        p2p.relayForceFinalizeFetch(ws, { t: MessageType.FF_FETCH, d: req })
                    }
                    break
                }

                case MessageType.FF_BLOCK: {
                // R33: validate BEFORE forwarding, exactly as R17 now does for
                // NEW_BLOCK.
                //
                // This branch forwarded the answer to every other socket first
                // and only then tried `consensus.round()`, so any peer could hand
                // us an arbitrary block and have it re-broadcast to the whole
                // fleet. The block itself was never checked on the way out, and
                // t:9 was not rate limited either: a single peer could amplify
                // unboundedly, repeating the R17 failure on a different type.
                    const verdict = p2p.validateForceFinalizeBlock(message.d)
                    if (!verdict.ok)
                        return malformed('invalid FF_BLOCK: ' + verdict.reason)

                    if (p2p.relayForceFinalizeBlock) p2p.relayForceFinalizeBlock(ws, message)
                    if (p2p.recovering) {
                    // If we are recovering, queue it as a recovered block if the
                    // height is useful; otherwise let normal recovery handle it.
                        if (message.d._id > chain.getLatestBlock()._id)
                            p2p.recoveredBlocks[message.d._id] = message.d
                        break
                    }
                    logr.cons('FF_BLOCK recv ' + String(message.d.hash).substr(0, 8)
                    + ' at height ' + message.d._id)
                    consensus.round(0, message.d)
                    break
                }
                default:
                    return malformed('unknown message type ' + message.t)
                }
            } catch (error) {
                handlerError(error)
            }
        })
    },
    recover: () => {
        if (!p2p.sockets || p2p.sockets.length === 0) return
        p2p.expirePeerBlockRequests()
        // Re-entrancy guard from the rate-limit resilience fix: `recover()`
        // re-schedules itself after the staggered QUERY_BLOCK batch, so a
        // second entry while a batch is in flight would queue duplicates.
        if (p2p._recoverTicking) return
        // R27: a saturated replay buffer must RE-ARM, not abandon.
        //
        // This used to be a bare `return`. Nothing re-arms recovery afterwards:
        // `refresh()` returns early while `p2p.recovering` is truthy and nothing
        // is stalled, and this path returns before any request is marked pending,
        // so `oldestStalledRequest()` stays null. The node then never asks for a
        // block again — permanently, silently.
        //
        // Observed on the 2026-12-08 drill run: standby1/standby2 froze at 131
        // while the network reached 361, with a healthy socket, a correct peer
        // view and one candidate in possBlocks. No "Recovery stalled" line,
        // because no request was ever considered pending.
        if (Object.keys(p2p.recoveredBlocks || {}).length + (p2p.recoveringBlocks || []).length > max_blocks_buffer) {
            // R32: a full buffer is not a reason to wait — it is a reason to
            // DRAIN. If we already hold `head+1`, applying it is free and it
            // unblocks the whole contiguous run (each successful apply chains to
            // the next one at the end of addRecursive).
            //
            // Without this the node deadlocks: the buffer fills during the first
            // catch-up, `recover()` returns here before advancing the cursor, so
            // `head+1` is never requested, so it never arrives, so nothing is ever
            // applied and the buffer never shrinks. Measured on miner5 in the
            // 2026-12-09 run: frozen at 103 while the network was at 260, 41
            // "Recovery buffer full" retries, and `query block #104` never once
            // logged.
            const nextHeight = chain.getLatestBlock()._id + 1
            if (p2p.recoveredBlocks && p2p.recoveredBlocks[nextHeight]) {
                const now = Date.now()
                if (!p2p._drainAt || now - p2p._drainAt > 1000) {
                    p2p._drainAt = now
                    logr.debug('Recovery buffer full (' + max_blocks_buffer
                        + '): draining contiguous block #' + nextHeight)
                    p2p.addRecursive(p2p.recoveredBlocks[nextHeight])
                    return
                }
            }
            if (!p2p.recoverRetryTimeout) {
                logr.debug('Recovery buffer full (' + max_blocks_buffer + '), retrying shortly')
                p2p.recoverRetryTimeout = setTimeout(function() {
                    p2p.recoverRetryTimeout = null
                    p2p.recover()
                }, RECOVER_BLOCK_TIMEOUT)
                if (p2p.recoverRetryTimeout.unref) p2p.recoverRetryTimeout.unref()
            }
            return
        }
        if (!p2p.recovering) {
            p2p.recovering = chain.getLatestBlock()._id
            events.emit('recover-start', 'info', { head: p2p.recovering })
        }

        // R18: a request that never gets a BLOCK reply must be RETRIED, not
        // skipped. `recovering` advances to `next` when the request is SENT; if
        // the reply for head+1 is lost while head+2/head+3 arrive, the cursor
        // runs ahead of the head and every later request asks for a height whose
        // predecessor is still missing. Those blocks pile up in recoveredBlocks
        // and are never applied, so the node stays behind for good (observed as
        // miner 2 at 501 while the rest of the network was at 503).
        //
        // The timeout therefore looks at EVERY pending height, not just the last
        // one sent: the oldest unanswered request is the real stall.
        const head = chain.getLatestBlock()._id
        // R28: drop entries for heights we already applied. They can never be a
        // stall, and leaving them in place made `hasPendingAbove()`-style checks
        // believe recovery was busy when it was not.
        p2p.prunePendingRequests(head)
        const stalledAt = p2p.oldestStalledRequest(head, RECOVER_BLOCK_TIMEOUT)
        if (stalledAt !== null) {
            p2p.clearPendingRequest(stalledAt)
            for (let i = 0; i < p2p.recoveringBlocks.length; i++)
                if (p2p.recoveringBlocks[i] === stalledAt) {
                    p2p.recoveringBlocks.splice(i, 1)
                    break
                }
            logr.warn('Recovery stalled at block #' + stalledAt + ' (head ' + head
                + '): no reply, retrying from the head')
            p2p.recovering = head
        }

        let peersAhead = []
        for (let i = 0; i < p2p.sockets.length; i++)
            if (p2p.sockets[i].node_status 
            && p2p.sockets[i].node_status.head_block > chain.getLatestBlock()._id
            && p2p.isPeerHeadPlausible(p2p.sockets[i].node_status)
            && p2p.sockets[i].node_status.origin_block === config.originHash)
                peersAhead.push(p2p.sockets[i])

        if (peersAhead.length === 0) {
            if (p2p.recovering) {
                events.emit('recover-done', 'info', { head: chain.getLatestBlock()._id })
                // Let chain.js know a catch-up just finished so its minerWorker
                // can apply the stale-head grace period before proposing again.
                chain.markCatchUp()
            }
            p2p.recovering = false
            p2p.pendingRequests = null
            return
        }

        secureShuffle(peersAhead)
        let champions = peersAhead.slice(0, Math.min(3, peersAhead.length))
        let champion = champions[0]

        // R37: the cursor advances when the request is SENT, so it can reach the
        // peer's head while the local head has not moved at all. Once
        // `recovering + 1 > peer.head_block` the guard below stops issuing
        // requests, and only `refresh()`'s abandoned path re-arms it. That is the
        // observed genesis stall: the node asks for #2..#65 in a burst, applies
        // nothing, then re-asks the same range every few seconds.
        //
        // A cursor ahead of the applied head must be backed by real work for
        // `head+1`: a request still awaiting its reply, a reply already handed to
        // addRecursive(), or a held copy of that exact block. When the sweep has
        // ended and none of those holds, the cursor is orphaned -- rewind it so
        // the guard re-requests `head+1` instead of stopping silently.
        if (p2p.recovering > head && p2p.recovering + 1 > champion.node_status.head_block) {
            const nextHeight = head + 1
            const pendingNext = !!(p2p.pendingRequests && p2p.pendingRequests.has(nextHeight))
            const applyingNext = p2p.isApplying(nextHeight)
            const heldNext = !!(p2p.recoveredBlocks && p2p.recoveredBlocks[nextHeight])
            if (!pendingNext && !applyingNext && !heldNext) {
                logr.warn('Recovery cursor #' + p2p.recovering + ' outran the applied head #'
                    + head + ' with nothing in flight; rewinding to request #' + nextHeight)
                p2p.recovering = head
            }
        }

        if (p2p.recovering+1 <= champion.node_status.head_block) {
            const next = p2p.recovering + 1
            // R37: this exact height is already received and queued for
            // application. Re-requesting it would enqueue another copy behind the
            // serial apply queue -- the duplicate flood observed at genesis. The
            // apply callback re-enters recover() once it settles.
            if (p2p.isApplying(next)) return
            p2p._recoverTicking = true
            p2p.recovering = next
            // R18: track the send time PER HEIGHT, so a reply that never comes
            // for one height is not masked by replies for the next ones.
            p2p.markPendingRequest(next)
            // Space requests to avoid tripping the per-socket rate limit
            champions.forEach((ch, idx) => {
                setTimeout(() => {
                    try {
                        p2p.noteBlockRequest(ch, next)
                        p2p.sendJSON(ch, {t: MessageType.QUERY_BLOCK, d: next})
                    } catch(e){}
                }, idx * 25)
            })
            if (!p2p.recoveringBlocks) p2p.recoveringBlocks = []
            if (!p2p.recoveredBlocks) p2p.recoveredBlocks = {}
            p2p.recoveringBlocks.push(next)
            logr.debug('query block #'+next+' -- head block: '+champion.node_status.head_block)
            setTimeout(() => {
                p2p._recoverTicking = false
                p2p.recover()
            }, 80)
        }
    },
    // R18: one entry per height still awaiting a BLOCK reply.
    markPendingRequest: (height) => {
        if (!p2p.pendingRequests) p2p.pendingRequests = new Map()
        if (!p2p.pendingRequests.has(height))
            p2p.pendingRequests.set(height, Date.now())
    },
    clearPendingRequest: (height) => {
        if (p2p.pendingRequests) p2p.pendingRequests.delete(height)
    },
    // R37: a reply is not progress until the block is applied. Track the heights
    // handed to addRecursive() so recovery can tell "waiting for a slow apply"
    // from "nothing is in flight". Counted, because several peers can reply for
    // the same height before the first copy has been applied.
    markApplying: (height) => {
        if (!Number.isInteger(height)) return
        if (!p2p.applyingBlocks) p2p.applyingBlocks = new Map()
        const entry = p2p.applyingBlocks.get(height)
        if (entry) entry.count++
        else p2p.applyingBlocks.set(height, { count: 1, since: Date.now() })
    },
    clearApplying: (height) => {
        if (!p2p.applyingBlocks) return
        const entry = p2p.applyingBlocks.get(height)
        if (!entry) return
        if (entry.count > 1) entry.count--
        else p2p.applyingBlocks.delete(height)
    },
    isApplying: (height) => !!(p2p.applyingBlocks && p2p.applyingBlocks.get(height)),
    hasApplyingAbove: (head) => !!p2p.oldestApplyingAbove(head),
    // Oldest height above the head still waiting for its apply to finish, or
    // null. Used to warn about a slow persist without re-requesting the block.
    oldestApplyingAbove: (head) => {
        if (!p2p.applyingBlocks || p2p.applyingBlocks.size === 0) return null
        let oldest = null
        for (const [height, entry] of p2p.applyingBlocks) {
            if (height <= head) continue
            if (!oldest || entry.since < oldest.since)
                oldest = { height: height, since: entry.since }
        }
        return oldest
    },
    // R28: is there an outstanding request for a height we have NOT applied yet?
    //
    // Entries at or below the head are finished business — the block arrived and
    // was applied (possibly through gossip, so its BLOCK reply was never seen
    // and the entry was never cleared). They must not be mistaken for work in
    // progress: `oldestStalledRequest()` ignores them, so a caller that treats
    // "map is non-empty" as "recovery is busy" waits forever.
    hasPendingAbove: (head) => {
        if (!p2p.pendingRequests) return false
        for (const height of p2p.pendingRequests.keys())
            if (height > head) return true
        return false
    },
    // R28: drop the entries that can no longer be a stall, so the map reflects
    // only real outstanding work.
    prunePendingRequests: (head) => {
        if (!p2p.pendingRequests) return
        for (const height of Array.from(p2p.pendingRequests.keys()))
            if (height <= head) p2p.pendingRequests.delete(height)
    },
    // The oldest still-missing height above the local head whose request has
    // aged past `timeout`, or null when nothing is stalled. Heights at or below
    // the head are already applied, so they are not a stall any more.
    oldestStalledRequest: (head, timeout) => {
        if (!p2p.pendingRequests || p2p.pendingRequests.size === 0) return null
        let oldest = null
        let oldestAt = Infinity
        for (const [height, sentAt] of p2p.pendingRequests) {
            if (height <= head) continue
            if (sentAt < oldestAt) {
                oldestAt = sentAt
                oldest = height
            }
        }
        if (oldest === null) return null
        if (Date.now() - oldestAt <= timeout) return null
        return oldest
    },
    refresh: (force = false) => {
        p2p.expirePeerBlockRequests()
        // A recovery that is merely slow still owns the catch-up; but one that
        // has stalled (ANY pending request older than RECOVER_BLOCK_TIMEOUT)
        // must NOT block this watchdog, otherwise a single lost reply keeps the
        // node behind forever. recover() itself now rewinds in that case; this
        // only lets the watchdog kick it again.
        const recoveryStalled = p2p.oldestStalledRequest(
            chain.getLatestBlock()._id, RECOVER_BLOCK_TIMEOUT) !== null
        // R27: `recovering` alone must not veto the watchdog. A recovery that is
        // not making progress and has NO request in flight is abandoned, not
        // "slow": nothing will ever call recover() again. Treat that state as
        // stalled so the watchdog re-arms it. Without this, the buffer-full path
        // (which returns before marking any request pending) left the node
        // stranded forever with no timer and no log.
        //
        // R28: a pending entry for a height we ALREADY applied is not "in
        // flight". `oldestStalledRequest()` skips those heights, so they never
        // expire, and counting them as in-flight made the watchdog return every
        // tick while the node sat behind its peers. Observed on the 2026-12-09
        // run: bootstrap frozen at 246 with three peers at 247, zero QUERY_BLOCK
        // lines in 30 minutes. Only outstanding heights above the head keep a
        // recovery alive.
        const headNow = chain.getLatestBlock()._id
        const inFlight = p2p.hasPendingAbove(headNow)
        // R37: a block received and queued for application is work in progress,
        // even though its request is no longer in `pendingRequests`. Counting it
        // as "nothing in flight" made the watchdog re-arm recovery every tick
        // while the serial apply queue was busy, re-requesting the same range and
        // piling duplicate applications behind the one already queued.
        const applying = p2p.hasApplyingAbove(headNow)
        const abandoned = !!p2p.recovering && !inFlight && !applying && !p2p._recoverTicking
        if (applying) {
            // R37: make a stalled apply visible. This is the one state where the
            // right action is to WAIT (the block is already queued; asking again
            // only piles another copy behind it), so without this line the node
            // looks identical to a healthy catch-up while the head does not move.
            const slow = p2p.oldestApplyingAbove(headNow)
            if (slow && Date.now() - slow.since > RECOVER_BLOCK_TIMEOUT
                && Date.now() - (p2p._applyWarnAt || 0) > RECOVER_BLOCK_TIMEOUT) {
                p2p._applyWarnAt = Date.now()
                logr.warn('Recovery waiting on a slow apply of #' + slow.height
                    + ' for ' + Math.round((Date.now() - slow.since) / 1000)
                    + 's (head ' + headNow + ')')
            }
        }
        if (p2p.recovering && !force && !recoveryStalled && !abandoned) return
        const head = chain.getLatestBlock()._id
        if (p2p.lastRefreshHead !== head) {
            p2p.lastRefreshHead = head
            p2p.headChangedAt = Date.now()
        }
        // A node whose head has not moved for a few block times is STALLED:
        // normal gossip would have advanced it. Only then is a small gap worth a
        // recovery. Previously recovery required a peer >10 blocks ahead, so a
        // node stuck 1 block behind (e.g. after a partition heal) never
        // recovered and the whole chain stayed frozen behind it.
        const stalled = (Date.now() - (p2p.headChangedAt || Date.now())) > 4 * config.blockTime
        let catchUpStarted = false
        for (let i = 0; i < p2p.sockets.length; i++) {
            const ws = p2p.sockets[i]
            const status = ws && ws.node_status
            if (!status || status.origin_block !== config.originHash) continue
            if (!p2p.isPeerHeadPlausible(status)) continue
            const ahead = status.head_block
            if (!(ahead > head + 10 || (ahead > head && stalled))) continue
            if (p2p.recovering) {
                logr.info('Catching up with network, head block: ' + ahead
                    + (ahead > head + 10 ? '' : ' (local head stalled at ' + head + ')'))
                p2p.recover()
                catchUpStarted = true
            } else {
                // R43: an announced height is only a hint. Probe head+1
                // without setting `recovering`, so mining and voting keep
                // running until a valid block proves the peer is really ahead.
                logr.debug('Peer head hint #' + ahead + ' (local #' + head
                    + '): probing next block before stopping production')
                p2p.probeAhead()
            }
            break
        }
        // R30: clear a stale `recovering` marker when there is nothing left to
        // catch up on.
        //
        // `recover()` is the only place that sets `recovering = false`, and it is
        // only reached when a peer is ahead. Once the node is level with its
        // peers there is no catch-up to start and no completion branch to run, so
        // the stale value stays forever. Both block producers then refuse
        // (`main.js` skips `minerWorker()` while `p2p.recovering` is set, and
        // `minerWorker` itself returns early).
        //
        // The node goes completely silent until restarted. Observed on the
        // 2026-12-09 run: miner1/miner3/miner4 stopped logging at 11:46 with the
        // chain frozen at 321, and `docker restart miner1` resumed it at once.
        //
        // Guarded on "nothing in flight" so a genuinely running recovery is never
        // cancelled from here.
        if (!catchUpStarted && p2p.recovering
            && !p2p.hasPendingAbove(head) && !p2p.hasApplyingAbove(head)
            && !p2p._recoverTicking) {
            logr.debug('Recovery finished: level with peers at #' + head
                + ', clearing the recovering marker')
            p2p.recovering = false
            p2p.pendingRequests = null
            chain.markCatchUp()
        }
    },
    // Ask every peer for a fresh NODE_STATUS so `node_status.head_block` is not a
    // stale handshake snapshot. The random is the socket's challenge hash, which
    // is exactly what the peer will sign, so the reply verifies.
    refreshStatuses: () => {
        const now = Date.now()
        p2p.expirePeerBlockRequests(now)
        for (let i = 0; i < p2p.sockets.length; i++) {
            const ws = p2p.sockets[i]
            if (!ws.challengeHash) continue
            // A socket whose peer has not answered a status probe for a while is
            // dead — typically a half-open TCP connection left behind by a
            // network partition. Its readyState stays OPEN, so keepAlive still
            // considers the peer connected and never reconnects. Close it so
            // closeConnection() removes it and keepAlive reconnects.
            if (ws.lastStatusAt && now - ws.lastStatusAt > 20000) {
                logr.warn('Peer did not answer status probes: closing a dead socket')
                ws.close()
                continue
            }
            p2p.sendJSON(ws, {
                t: MessageType.QUERY_NODE_STATUS,
                d: { nodeId: p2p.nodeId.pub, random: ws.challengeHash }
            })
        }
    },
    errorHandler: (ws) => {
        ws.on('close', () => p2p.closeConnection(ws))
        ws.on('error', () => p2p.closeConnection(ws))
    },
    closeConnection: (ws) => {
        const idx = p2p.sockets.indexOf(ws)
        if (idx !== -1)
            p2p.sockets.splice(idx, 1)
        logr.debug('a peer disconnected, '+p2p.sockets.length+' peers left')
        // If we were catching up and lost peers, reset recovery state so
        // p2p.refresh() can retry automatically instead of getting stuck.
        if (p2p.recovering && p2p.sockets.length === 0) {
            logr.debug('Lost all peers while recovering, resetting recovery state')
            p2p.recovering = false
            p2p.recoveringBlocks = []
            p2p.recoveredBlocks = {}
            p2p.pendingRequests = null
        }
    },
    recordBlockFailure: (blockHash) => {
        const entry = p2p.blockSenders[blockHash]
        delete p2p.blockSenders[blockHash]
        if (!entry || !entry.ws || !entry.ws._socket) return
        let ws = entry.ws
        let ip = ws._socket.remoteAddress
        if (ip.indexOf('::ffff:') > -1)
            ip = ip.replace('::ffff:', '')
        // cap peerFailures to prevent memory leak from IP cycling
        if (Object.keys(p2p.peerFailures).length >= 1000)
            return
        if (!p2p.peerFailures[ip])
            p2p.peerFailures[ip] = 0
        p2p.peerFailures[ip]++
        if (p2p.peerFailures[ip] >= 5) {
            const banSeconds = 300 // 5 minutes
            logr.warn('Banning peer ' + ip + ' for ' + banSeconds + 's (' + p2p.peerFailures[ip] + ' failures)')
            p2p.bannedPeers[ip] = Date.now() + banSeconds * 1000
            delete p2p.peerFailures[ip]
            ws.close()
        }
    },
    isBanned: (ip) => {
        if (!p2p.bannedPeers[ip]) return false
        if (Date.now() > p2p.bannedPeers[ip]) {
            delete p2p.bannedPeers[ip]
            return false
        }
        return true
    },
    sendJSON: (ws, d) => {
        try {
            let data = JSON.stringify(d)
            // logr.debug('P2P-OUT:', d.t)
            ws.send(data)
        } catch (error) {
            logr.warn('Tried sending p2p message and failed')
        }
        
    },
    broadcastNotSent: (d) => {
        firstLoop:
        for (let i = 0; i < p2p.sockets.length; i++) {
            if (!p2p.sockets[i].sentUs) {
                p2p.sendJSON(p2p.sockets[i], d)
                continue
            }
            for (let y = 0; y < p2p.sockets[i].sentUs.length; y++) 
                if (p2p.sockets[i].sentUs[y][0] === d.s.s)
                    continue firstLoop
            p2p.sendJSON(p2p.sockets[i], d)
        }
    },
    broadcast: (d) => p2p.sockets.forEach(ws => p2p.sendJSON(ws, d)),
    broadcastBlock: (block) => {
        p2p.broadcast({t:4,d:block})
    },
    // Relay a proposal to peers we know are BEHIND this height.
    //
    // NEW_BLOCK used to be handled locally only, which assumes every node is
    // directly connected to the producer. In a star topology (the drill testnet
    // connects each node only to the bootstrap) the nodes on the other side of
    // the hub never receive the block: they hold zero candidates, so they never
    // precommit it and the height stalls with a single proposer — the chain halts
    // at the first height a non-hub node is scheduled to produce. Relaying only
    // to peers below `block._id` keeps a mesh from amplifying (nodes that already
    // have the block are skipped).
    relayBlock: (ws, message, block) => {
        for (let s = 0; s < p2p.sockets.length; s++) {
            if (p2p.sockets[s] === ws) continue
            if (p2p.sockets[s].node_status
            && p2p.sockets[s].node_status.head_block >= block._id) continue
            p2p.sendJSON(p2p.sockets[s], message)
        }
    },
    // R33: shape and relevance gate for a force-finalize fetch request.
    //
    // Returns `{ height, hashes }` with a deduped, capped hash list, or null when
    // the request must not be served or relayed. There is no signature to verify
    // for t:8 (the protocol has none), so the defences are relevance, shape, the
    // cap, the per-socket rate limit and the relay dedupe.
    //
    // Relevance is what an attacker cannot fake cheaply: a force-finalize round
    // only ever concerns the next height, and a request for a height we have
    // already applied is dead weight (R26 measured exactly that: miner4 relayed
    // `559e66aa@140` 137 times per node after it had moved past it). Anything far
    // ahead is refused too, because `leaderLadder()` only knows the current
    // epoch's schedule and a candidate for head+N cannot be validated or applied.
    validateForceFinalizeFetch: (d) => {
        if (!d || typeof d !== 'object') return null
        if (!Number.isInteger(d.height)) return null
        const head = chain.getLatestBlock()
        if (!head || !Number.isInteger(head._id)) return null
        if (d.height <= head._id) return null
        // One block of slack: a peer that is a block ahead still has a meaningful
        // request for us to relay. Beyond that we could not apply the answer.
        if (d.height > head._id + 2) return null
        const raw = Array.isArray(d.hashes) ? d.hashes : [d.hash]
        if (!Array.isArray(raw) || raw.length === 0) return null
        const max = Math.max((config.leaders || 5) * 2, 1)
        const seen = {}
        const hashes = []
        for (const h of raw) {
            if (typeof h !== 'string' || h.length === 0 || h.length > 128) continue
            if (seen[h]) continue
            seen[h] = true
            hashes.push(h)
            if (hashes.length >= max) break
        }
        if (hashes.length === 0) return null
        return { height: d.height, hashes: hashes }
    },
    // R33: gate for an FF_BLOCK, mirroring the R17 checks on NEW_BLOCK.
    //
    // A block may only leave this node (and only reach `consensus.round()`) when
    // it is structurally complete, signed by the miner scheduled for that exact
    // height, and its header hash really is the hash of the body we were handed.
    // The body check is the R19 lesson: a peer could keep a valid hash/signature
    // pair (they cover the header) while corrupting the transactions, and
    // forwarding that poisons the relay dedupe of every downstream node.
    validateForceFinalizeBlock: (block) => {
        if (!block || typeof block !== 'object') return { ok: false, reason: 'not an object' }
        if (typeof block.hash !== 'string' || !block.hash) return { ok: false, reason: 'no hash' }
        if (!Number.isInteger(block._id)) return { ok: false, reason: 'no height' }
        const head = chain.getLatestBlock()
        if (!head || !Number.isInteger(head._id)) return { ok: false, reason: 'no head' }
        // Only head+1 is meaningful: it is the only height that can be validated
        // against our chain, and a block "accepted ahead" would sit unapplied
        // while occupying the relay dedupe (R19).
        if (block._id !== head._id + 1)
            return { ok: false, reason: 'height ' + block._id + ' != ' + (head._id + 1) }
        if (typeof block.signature !== 'string' || !block.signature)
            return { ok: false, reason: 'no signature' }
        if (!p2p.verifyBlockSignature(block))
            return { ok: false, reason: 'bad signature' }
        const ladder = chain.leaderLadder(block._id)
        if (!Array.isArray(ladder) || ladder.indexOf(block.miner) === -1)
            return { ok: false, reason: 'miner not scheduled' }
        if (!p2p.blockBodyMatchesHash(block))
            return { ok: false, reason: 'body does not match hash' }
        return { ok: true }
    },
    // R40: remember the hashes of a signature-verified FORCE_FINALIZE proposal.
    // The signature covers the whole message, `d.hashes` included, so these are
    // exactly the hashes a real leader proposed for that height. Bounded by a
    // TTL and a hard cap; a forwarded FF_FETCH may only use this set.
    noteForceFinalizeProposal: (message) => {
        const d = message && message.d
        if (!d || !Number.isInteger(d.height)) return
        const raw = Array.isArray(d.hashes) ? d.hashes
            : (typeof d.hash === 'string' ? [d.hash] : [])
        if (raw.length === 0) return
        const now = Date.now()
        if (!p2p.ffProposalHashes) p2p.ffProposalHashes = new Map()
        const cap = Math.max((config.leaders || 5) * 2, 1)
        let added = 0
        for (const h of raw) {
            if (typeof h !== 'string' || h.length === 0 || h.length > 128) continue
            p2p.ffProposalHashes.set(d.height + ':' + h, now)
            if (++added >= cap) break
        }
        // Bounded on a long-running node: expire old rounds and evict the oldest
        // entries once the hard cap is reached.
        for (const [k, t] of p2p.ffProposalHashes)
            if (now - t >= FF_PROPOSAL_TTL) p2p.ffProposalHashes.delete(k)
        while (p2p.ffProposalHashes.size > MAX_FF_PROPOSAL_HASHES)
            p2p.ffProposalHashes.delete(p2p.ffProposalHashes.keys().next().value)
    },
    // R40: hashes we may forward for `height`. These are the hashes observed in
    // a signed proposal at that height, plus the candidates of the local round
    // (which are exactly what our own signed proposal listed). A block we merely
    // hold is NOT enough: if we held it, the direct-serve path would have
    // answered and no relay would be needed.
    ffFetchRelayAllowed: (height, now) => {
        const allowed = new Set()
        if (p2p.ffProposalHashes) {
            const prefix = height + ':'
            for (const [k, t] of p2p.ffProposalHashes)
                if (k.startsWith(prefix) && now - t < FF_PROPOSAL_TTL)
                    allowed.add(k.slice(prefix.length))
        }
        const props = consensus && consensus.ffProposals
        if (props && props.height === height) {
            for (const h of Object.keys(props.proposals || {})) allowed.add(h)
            for (const h of Object.values(props.respondents || {}))
                if (typeof h === 'string' && h) allowed.add(h)
        }
        return allowed
    },
    // R26: relay an FF_FETCH to our other sockets when we cannot serve it.
    //
    // In a star topology the requester reaches only the hub, so a request for a
    // candidate held by a DIFFERENT miner dies at the hub. Relaying lets the
    // holder answer. Deduped per (height, hash) with a bounded, self-trimming
    // map: a node that already forwarded this request drops the duplicate, so
    // two peers cannot ping-pong it.
    //
    // R40: the relay is not a generic amplifier. Only hashes this node has seen
    // in a signature-verified FORCE_FINALIZE proposal (or in its own round's
    // candidate set) may be forwarded, and a small per-origin-socket budget
    // bounds how much any single peer can make us forward.
    relayForceFinalizeFetch: (fromWs, message) => {
        if (!message.d || !Number.isInteger(message.d.height)) return
        // R26: never relay a request for a height we have already passed.
        //
        // A node that finalised this height (or a later one) would otherwise keep
        // forwarding a request for a block nobody needs any more. Measured during
        // the 2026-12-08 run: miner4 was at 141 while the rest of the fleet was at
        // 139, so it relayed `559e66aa@140` on every round — 137 times per node —
        // and every receiver dropped the answer with "height 140 != 141". The
        // request had become pure noise that re-armed the round each time.
        if (message.d.height <= chain.getLatestBlock()._id) return
        // R33: and never relay a far-future height either. This is the bound that
        // keeps the amplification finite even if a caller ever skips the shape
        // gate: without it a peer could name any height and have us forward it.
        if (message.d.height > chain.getLatestBlock()._id + 2) return
        const height = message.d.height
        const now = Date.now()
        const hashes = Array.isArray(message.d.hashes) ? message.d.hashes : [message.d.hash]
        const allowed = p2p.ffFetchRelayAllowed(height, now)
        if (allowed.size === 0) return
        if (fromWs) {
            if (!fromWs.ffRelayWindow || now - fromWs.ffRelayWindow >= FF_FETCH_RELAY_WINDOW) {
                fromWs.ffRelayWindow = now
                fromWs.ffRelayCount = 0
            }
            if (fromWs.ffRelayCount >= FF_FETCH_RELAY_MAX) {
                if (!fromWs.ffRelayWarnedAt || now - fromWs.ffRelayWarnedAt >= FF_FETCH_RELAY_WINDOW) {
                    fromWs.ffRelayWarnedAt = now
                    logr.warn('FF_FETCH relay budget exceeded by a peer, dropping forwarded request')
                }
                return
            }
        }
        const fresh = []
        let dropped = 0
        if (!p2p.ffFetchRelayed) p2p.ffFetchRelayed = new Map()
        for (const h of hashes) {
            if (typeof h !== 'string') continue
            if (!allowed.has(h)) {
                dropped++
                continue
            }
            const key = height + ':' + h
            const seenAt = p2p.ffFetchRelayed.get(key)
            if (seenAt && now - seenAt < FF_RELAY_TTL) continue
            if (fromWs && fromWs.ffRelayCount >= FF_FETCH_RELAY_MAX) break
            if (fromWs) fromWs.ffRelayCount++
            p2p.ffFetchRelayed.set(key, now)
            fresh.push(h)
        }
        if (dropped > 0)
            logr.cons('FF_FETCH relay dropped ' + dropped
                + ' unproposed hash(es) at ' + height)
        if (fresh.length === 0) return
        // Evict expired entries so the map stays bounded on a long-running node.
        for (const [k, t] of p2p.ffFetchRelayed)
            if (now - t >= FF_RELAY_TTL) p2p.ffFetchRelayed.delete(k)
        while (p2p.ffFetchRelayed.size > MAX_FF_RELAYED)
            p2p.ffFetchRelayed.delete(p2p.ffFetchRelayed.keys().next().value)
        const out = { t: MessageType.FF_FETCH, d: { height: height, hashes: fresh } }
        for (let s = 0; s < p2p.sockets.length; s++) {
            if (p2p.sockets[s] === fromWs) continue
            p2p.sendJSON(p2p.sockets[s], out)
        }
    },
    // R26: relay an FF_BLOCK to our other sockets, so the answer reaches a
    // requester that is not connected to the node that served it. Same dedupe
    // shape as the request side.
    relayForceFinalizeBlock: (fromWs, message) => {
        if (!message.d || typeof message.d.hash !== 'string' || !message.d.hash) return
        // R26: same rule as the request side — a candidate below our head is dead
        // weight. Forwarding it woke receivers that had already moved on.
        if (!Number.isInteger(message.d._id)) return
        if (message.d._id <= chain.getLatestBlock()._id) return
        // R33: same far-future bound as the request side. Only head+1 can ever be
        // applied, so forwarding anything beyond head+2 is pure amplification.
        if (message.d._id > chain.getLatestBlock()._id + 2) return
        const now = Date.now()
        if (!p2p.ffBlockRelayed) p2p.ffBlockRelayed = new Map()
        const last = p2p.ffBlockRelayed.get(message.d.hash)
        if (last && now - last < FF_RELAY_TTL) return
        p2p.ffBlockRelayed.set(message.d.hash, now)
        for (const [k, t] of p2p.ffBlockRelayed)
            if (now - t >= FF_RELAY_TTL) p2p.ffBlockRelayed.delete(k)
        while (p2p.ffBlockRelayed.size > MAX_FF_RELAYED)
            p2p.ffBlockRelayed.delete(p2p.ffBlockRelayed.keys().next().value)
        for (let s = 0; s < p2p.sockets.length; s++) {
            if (p2p.sockets[s] === fromWs) continue
            p2p.sendJSON(p2p.sockets[s], { t: MessageType.FF_BLOCK, d: message.d })
        }
    },
    // Remember a block hash we relayed, so a re-delivery is not amplified.
    // Bounded (Map keeps insertion order, oldest evicted first).
    markBlockRelayed: (hash) => {
        if (typeof hash !== 'string' || !hash) return
        if (!p2p.relayedBlocks) p2p.relayedBlocks = new Map()
        if (p2p.relayedBlocks.has(hash)) return
        p2p.relayedBlocks.set(hash, Date.now())
        while (p2p.relayedBlocks.size > MAX_RELAYED_HASHES) {
            const oldest = p2p.relayedBlocks.keys().next().value
            p2p.relayedBlocks.delete(oldest)
        }
    },
    alreadyRelayed: (hash) => !!(p2p.relayedBlocks && p2p.relayedBlocks.has(hash)),
    // Handle an unsolicited NEW_BLOCK.
    //
    // SECURITY (R17): a peer must not be able to make this node relay, or record
    // a head height, for a block nobody validated. The old handler relayed every
    // message to all peers whose head was below `block._id` and stored
    // `block._id` into node_status BEFORE any check, so one malicious peer could
    // send a block with _id 10^12 (or garbage) and saturate the 40 msg/s per-node
    // rate limit between honest nodes, causing them to disconnect each other.
    //
    // Now: structure, exact height (head+1), signature, scheduled miner, then the
    // body-vs-hash check — and only AFTER all of that do we touch node_status and
    // relay. The relay dedupe never gates consensus.round() (R19).
    handleNewBlock: (ws, message) => {
        if (!message.d) return
        const block = message.d
        const socket = p2p.sockets[p2p.sockets.indexOf(ws)]
        if (!socket || !socket.node_status) return

        const head = chain.getLatestBlock()
        if (!head || !Number.isInteger(head._id)) return

        // 1. Structure: hash must exist and be usable everywhere downstream.
        if (!block.hash || typeof block.hash !== 'string') return
        if (!Number.isInteger(block._id)) return

        // 2. Height: exactly the next height. A proposal is only meaningful for
        //    head+1 — only that block can be validated against our chain.
        //
        //    R19: the old window (head+1 .. head+16) was both wrong and
        //    dangerous. Wrong because `leaderLadder()` only knows the current
        //    epoch's schedule, so a leader check at head+9 was meaningless.
        //    Dangerous because a block accepted "ahead" was recorded in
        //    node_status and in the relay dedupe, then sat unapplied: when the
        //    node caught up, the genuine re-delivery was dropped as already seen.
        //    Anything further ahead simply arrives again as head+1 later.
        if (block._id !== head._id + 1) return

        // 3. Signature. Cheap enough (one ecdsaVerify against the miner's key in
        //    the in-memory schedule) to run before relaying, and it is the check
        //    that makes a forged proposal useless. The full hash+account check
        //    still runs in consensus.round()/isValidNewBlock; this is the cheap
        //    gate that decides whether the message may leave this node at all.
        if (!block.signature || typeof block.signature !== 'string') return
        if (!p2p.verifyBlockSignature(block)) return

        // 4. The miner must be scheduled for THAT height. Without this a peer can
        //    get us to relay a well-signed block from a node that has no turn.
        const ladder = chain.leaderLadder(block._id)
        if (ladder.indexOf(block.miner) === -1) return

        // 5. The header hash must BE the hash of the body we were handed.
        //    R19: a peer could keep a valid hash/signature pair (both cover the
        //    header) but corrupt the transactions. Recording that hash as "seen"
        //    then poisoned the dedupe, so the genuine copy was dropped forever.
        //
        //    A corrupted body is NOT relayed and does not touch node_status, but
        //    it is still handed to consensus: consensus.round() re-derives the
        //    hash and refuses it, and the relay dedupe must never be the thing
        //    that decides whether consensus sees a block.
        const bodyOk = p2p.blockBodyMatchesHash(block)
        if (!bodyOk)
            logr.warn('NEW_BLOCK body does not match its hash at #'
                + block._id + '#' + String(block.hash).substr(0, 8))

        // Do not record or relay anything while catching up: the block is applied
        // by the recovery path, and touching the dedupe here would drop the
        // genuine re-delivery once we are ready (R19). node_status stays stale on
        // purpose — recover() drives itself from peer status, not from this.
        if (p2p.recovering) {
            consensus.round(0, block)
            return
        }

        if (bodyOk) {
            // Dedupe governs the RELAY only. consensus.round() always gets the
            // block: it has its own hash dedupe, and swallowing a re-delivery here
            // is what made a block unapplied-but-marked-seen.
            if (!p2p.alreadyRelayed(block.hash)) {
                p2p.markBlockRelayed(block.hash)
                p2p.relayBlock(ws, message, block)
            }
            // Validated enough to record what this peer claims.
            socket.node_status.head_block = block._id
            socket.node_status.head_block_hash = block.hash
            socket.node_status.previous_block_hash = block.phash
            p2p.blockSenders[block.hash] = { ws, ts: Date.now() }
        }

        consensus.round(0, block)
    },
    // True when sha256(body) equals the header hash. Mirrors what
    // consensus.round()/isValidHashAndSignature recomputes, so a corrupted body
    // can never be relayed or marked as seen.
    blockBodyMatchesHash: (block) => {
        try {
            if (!block || typeof block.hash !== 'string' || !block.hash) return false
            const computed = chain.calculateHashForBlock(block, true)
            return typeof computed === 'string' && computed === block.hash
        } catch (e) {
            return false
        }
    },
    // Verify a block signature against the miner's leader key (from the in-memory
    // epoch schedule). Returns false on any malformed input instead of throwing.
    // This is the cheap pre-relay gate; consensus.round() still runs the full
    // hash + account-authority validation before the block is accepted.
    verifyBlockSignature: (block) => {
        try {
            if (!block || !block.hash || !block.signature || !block.miner) return false
            if (typeof block.hash !== 'string' || typeof block.signature !== 'string') return false
            const pub = p2p.leaderKeyOf(block.miner)
            if (!pub) return false
            return !!secp256k1.ecdsaVerify(
                bs58.decode(block.signature),
                Buffer.from(block.hash, 'hex'),
                bs58.decode(pub))
        } catch (e) {
            return false
        }
    },
    // Published leader key for an account name from the local schedule, or null.
    leaderKeyOf: (name) => {
        const shuffle = chain.schedule && chain.schedule.shuffle
        if (!Array.isArray(shuffle)) return null
        for (let i = 0; i < shuffle.length; i++)
            if (shuffle[i] && shuffle[i].name === name) return shuffle[i].pub_leader || null
        return null
    },
    // F8 automatic recovery: when the local branch is detected as divergent,
    // compare verifiable vote proofs and roll back to the common ancestor only
    // if a peer proves a stronger chain. Fail closed on missing proof/ancestor.
    maybeRollback: (conflict) => {
        // Opt-in for safety: default 0, a node only reorgs itself when an
        // operator has explicitly enabled automatic rollback.
        const autoRollback = String(process.env.AUTO_ROLLBACK || '0').toLowerCase()
        if (autoRollback !== '1' && autoRollback !== 'true') return
        if (p2p._rollbackPending || !conflict || !Number.isInteger(conflict.height)) return
        const head = chain.getLatestBlock()
        if (!head || !head.hash) return
        if (conflict.height <= head._id) {
            const localHash = p2p.localHashAt(conflict.height)
            // Exact same hash => the block was already applied by the serialized
            // application path (a normal duplicate). Missing local hash => we
            // cannot prove a conflict, so fail closed. Only a *different* block
            // at the contested height can justify a rollback.
            if (!localHash || (conflict.hash && localHash === conflict.hash)) return
        }
        // Fork choice resolves the eligible set and quorum at EACH proof's own
        // height. Using consensus.eligibleLeaders(head._id) here inherited the
        // local head's adaptive schedule/turn state and allowed a peer to be
        // verified against the wrong denominator.
        const configAt = (h) => (typeof config.read === 'function' ? config.read(h) : config)
        // R41: resolve one context per height from the SAME shared resolver the
        // live quorum uses. A null context means the schedule/leader-health/
        // config for that height cannot be reconstructed; fork choice must fail
        // closed rather than evaluate a different denominator.
        const contextCache = new Map()
        const contextAt = (h) => {
            if (contextCache.has(h)) return contextCache.get(h)
            const c = configAt(h)
            let ctx = null
            if (consensus.eligibilityContextAt)
                try { ctx = consensus.eligibilityContextAt(h, c) } catch (e) { ctx = null }
            else if (consensus.eligibleLeadersAt) {
                let eligible = null
                try { eligible = consensus.eligibleLeadersAt(h, c) } catch (e) { eligible = null }
                if (Array.isArray(eligible))
                    ctx = {
                        eligible: eligible,
                        quorum: consensusQuorum.blockQuorum(eligible.length, (c && c.quorumMin) || 3)
                    }
            } else if (consensus.eligibleLeaders) {
                let eligible = null
                try { eligible = consensus.eligibleLeaders(h) } catch (e) { eligible = null }
                if (Array.isArray(eligible))
                    ctx = {
                        eligible: eligible,
                        quorum: consensusQuorum.blockQuorum(eligible.length, (c && c.quorumMin) || 3)
                    }
            }
            if (!ctx)
                logr.warn('CHAIN DIVERGENCE: no reconstructable eligibility context at #' + h
                    + ' (schedule/leader-health/config) — refusing automatic rollback')
            contextCache.set(h, ctx)
            return ctx
        }
        const eligibleAt = (h) => {
            const ctx = contextAt(h)
            return ctx ? ctx.eligible : null
        }
        const quorumAt = (h) => {
            const ctx = contextAt(h)
            return ctx ? ctx.quorum : undefined
        }
        const verify = (msg, cb) => consensus.verifySignature(msg, cb)
        const local = {
            height: head._id, hash: head.hash,
            proof: consensus.getVoteProof ? consensus.getVoteProof(head._id, head.hash) : []
        }
        const peers = (p2p.sockets || []).map(ws => ws.node_status).filter(s =>
            s && s.origin_block === config.originHash
            && Number.isInteger(s.head_block) && typeof s.head_block_hash === 'string'
        ).map(s => ({ height: s.head_block, hash: s.head_block_hash, proof: s.headVoteProof || [] }))

        const decision = divergence.evaluate({
            local, peers, eligibleAt, quorumAt,
            contestedHeight: conflict.height, verifySignature: verify
        })
        if (!decision) return
        const contestedConfig = configAt(conflict.height) || {}
        const maxReorg = Number.isInteger(contestedConfig.maxReorgDepth)
            ? contestedConfig.maxReorgDepth : 10
        const ancestor = divergence.findAncestor({
            height: conflict.height, phash: conflict.phash,
            hash: conflict.hash, localHashAt: p2p.localHashAt,
            maxReorg: maxReorg
        })
        if (ancestor === null) {
            logr.warn('CHAIN DIVERGENCE: proven peer found but no common ancestor within '
                + maxReorg + ' chain-configured blocks — refusing rollback'
                + ' (reason=no-common-ancestor)')
            events.emit('chain-rollback-refused', 'warn', {
                reason: 'no-common-ancestor',
                head: head._id, headHash: head.hash,
                contestedHeight: conflict.height, maxReorg
            })
            return
        }
        // Hard safety floor: never truncate a block this node finalized itself
        // with a valid COMMIT quorum. The floor falls back to the current head
        // on a fresh process, which is conservative (it may forbid reorging a
        // recovery-appended tail, but can never revert a finalized prefix).
        const floor = consensus.localFinality ? consensus.localFinality() : { height: head._id }
        if (!Number.isInteger(floor.height) || ancestor < floor.height) {
            // Operator-visible refusal: the structured event carries WHY, and the
            // floor's source distinguishes a locally finalized block from the
            // conservative current-head fallback used until durable finality is
            // verified on restart.
            logr.warn('CHAIN DIVERGENCE: ancestor #' + ancestor
                + ' is below local finality floor #' + floor.height
                + ' (source=' + (floor.source || 'unknown')
                + (floor.durable ? ', durable' : '') + ') — refusing rollback'
                + ' (reason=below-local-finality-floor)')
            events.emit('chain-rollback-refused', 'warn', {
                reason: 'below-local-finality-floor',
                head: head._id, headHash: head.hash,
                ancestor, contestedHeight: conflict.height,
                localFinality: floor
            })
            return
        }
        decision.ancestor = ancestor
        decision.fromHeight = head._id
        // Keep the txs of the orphaned tail so they can be re-offered to the
        // mempool AFTER the state has been rebuilt to the ancestor. Without
        // this, a minority node silently drops user txs that the majority may
        // still include in the canonical chain.
        decision.orphanTxs = []
        if (blocks.isOpen)
            for (let h = ancestor + 1; h <= head._id; h++)
                try {
                    const orphan = blocks.read(h)
                    if (orphan && Array.isArray(orphan.txs)) decision.orphanTxs.push(...orphan.txs)
                } catch (e) { /* a truncated/unreadable tail is already being discarded */ }
        p2p._rollbackPending = true
        events.emit('recover-start', 'info', { head: head._id, rollback: true })

        const mongo = require('./mongo')
        const voteState = require('./voteState')
        const txHistory = require('./txHistory')
        const leaderHealth = require('./leaderHealth')
        const leaderStats = require('./leaderStats')
        const transaction = require('./transaction')
        // Set by resetState() to the height of the snapshot that was actually
        // restored. Replay starts from there, never from genesis.
        let snapshotHeight = null
        const deps = {
            logr, events,
            preflightSnapshot: (h) => mongo.preflightStateSnapshotAtOrBelow
                ? mongo.preflightStateSnapshotAtOrBelow(h)
                : (mongo.hasStateSnapshotAtOrBelow ? mongo.hasStateSnapshotAtOrBelow(h) : Promise.resolve(false)),
            hasSnapshot: (h) => mongo.hasStateSnapshotAtOrBelow
                ? mongo.hasStateSnapshotAtOrBelow(h) : Promise.resolve(false),
            markRollback: (d) => mongo.setRollbackMarker ? mongo.setRollbackMarker({
                phase: 'started', ancestor: d.ancestor, fromHeight: d.fromHeight,
                targetHeight: d.height, targetHash: d.hash
            }) : Promise.resolve(false),
            markSwapped: (d) => mongo.setRollbackMarker ? mongo.setRollbackMarker({
                phase: 'swapped', ancestor: d.ancestor, fromHeight: d.fromHeight,
                targetHeight: d.height, targetHash: d.hash
            }) : Promise.resolve(false),
            clearRollbackMarker: () => mongo.clearRollbackMarker ? mongo.clearRollbackMarker() : Promise.resolve(false),
            pause: () => {
                p2p.recovering = head._id
                if (chain.worker) clearTimeout(chain.worker)
                chain.workerPending = false
                cache.rollback()
            },
            resetState: (h) => mongo.resetDerivedState(h).then(s => {
                if (Number.isInteger(s)) snapshotHeight = s
                return true
            }),
            resetRuntime: () => {
                cache.clear()
                cache.accounts = {}
                cache.contents = {}
                cache.leaders = {}
                for (const c in cache.copy) cache.copy[c] = {}
                dao.resetID()
                daoMaster.resetID()
                voteState.reset()
                if (consensus.resetVoteProofs) consensus.resetVoteProofs()
                consensus.voteLedger = consensusQuorum.createLedger({ singleVote: true })
                // R3b: peer tallies are separate state from our own lock. A
                // rollback must discard stale peer precommits from the orphaned
                // branch or they could justify a bad unlock after recovery.
                consensus.peerVoteLedger = consensusQuorum.createLedger({ singleVote: false, trackLocks: false })
                chain.blocksToRebuild = []
                chain.recentBlocks = []
                chain.recentTxs = {}
                chain.schedule = {}
                chain.validating = []
                chain.processed = []
                chain.queue = []
                consensus.possBlocks = []
                consensus.heightSeen = {}
                consensus.commitRetry = {}
                consensus.finalizing = false
                consensus.cancelForceFinalize()
                txHistory.indexQueue = []
                // R5: reset the in-memory jail fold too. The checkpoint that
                // was just restored from the snapshot (now part of the derived
                // state swap) is loaded again below before replay, so jail
                // state cannot survive from the orphaned tail.
                leaderHealth.leaders = {}
                if (process.env.LEADER_STATS === '1' && leaderStats.reset) leaderStats.reset()
            },
            // `endHeight` comes from divergence.rollback() and is the common
            // ancestor. Replay from the restored snapshot up to that height only:
            // the orphaned tail is still in the block store until truncation.
            rebuildState: (endHeight) => new Promise((rs, rj) => {
                const ancestor = Number.isInteger(endHeight) ? endHeight : decision.ancestor
                const invoke = (restoredFrom) => {
                    // R21: the SNAPSHOT decides where the full replay starts, and
                    // that is snapshotHeight + 1. chain.rebuildState() re-executes
                    // every block (transactions, eco, dao, AND leaderHealth), so
                    // starting it at min(snapshot, checkpoint) ran every block
                    // between the checkpoint and the snapshot a SECOND time on a
                    // state that already contained them: doubled transfers,
                    // doubled votes, and "Invalid tx(s)" crashes mid-rollback.
                    //
                    // The jail checkpoint no longer influences the full replay.
                    // When it is older than the snapshot, or was discarded, the
                    // missing jail window is folded separately below by
                    // chain.rebuildLeaderHealth(), which runs no transactions.
                    const from = Number.isInteger(snapshotHeight)
                        ? Math.min(snapshotHeight + 1, ancestor + 1)
                        : ancestor + 1
                    if (restoredFrom !== null && restoredFrom !== snapshotHeight
                    && Number.isInteger(restoredFrom))
                        logr.warn('rollback: jail checkpoint #' + restoredFrom
                            + ' differs from snapshot #' + snapshotHeight
                            + ' — full replay still starts at ' + from
                            + ', jail refolded separately')
                    chain.rebuildState(from, ancestor, (e, builtTo) => {
                        if (e) return rj(e)
                        // R5: keep the persisted jail checkpoint in step with the
                        // rebuilt state. The snapshot restored a checkpoint at
                        // `restoredFrom`; the replay above folded the canonical
                        // tail up to `ancestor` into leaderHealth.leaders, so the
                        // checkpoint must advance to that height before the swap.
                        const cpHeight = Number.isInteger(builtTo) ? builtTo : ancestor
                        // R13: bind the advanced checkpoint to the canonical block's
                        // LOCAL hash, never to memory state from the orphaned tail.
                        const persistCheckpointAtAncestor = () => new Promise((resolve) => {
                            chain.readBlockHashAt(cpHeight, (e, hash) => {
                                if (e || !hash)
                                    logr.warn('jail checkpoint not advanced at #' + cpHeight
                                        + ': local block hash unavailable')
                                else
                                    leaderHealth.persistCheckpoint(cpHeight, hash).catch(() => {})
                                resolve()
                            })
                        })
                        Promise.all([
                            persistCheckpointAtAncestor(),
                            cache.warmup ? cache.warmup('accounts', parseInt(process.env.WARMUP_ACCOUNTS)) : null,
                            cache.warmup ? cache.warmup('contents', parseInt(process.env.WARMUP_CONTENTS)) : null,
                            cache.warmupLeaders ? cache.warmupLeaders() : null
                        ]).then(() => rs(builtTo), rj)
                    })
                }
                // R5: restore jail state from the checkpoint carried by the
                // snapshot BEFORE replaying the tail, otherwise the fold would
                // start from empty leaders and lose all pre-snapshot jail
                // history/backoff levels (a consensus fork). The checkpoint
                // lives in the swapped-in (temp) DB at this point.
                leaderHealth.loadCheckpoint().then(cp => {
                    const cpHeight = cp && Number.isInteger(cp.lastProcessedHeight)
                        ? cp.lastProcessedHeight : null
                    const applyCheckpoint = (localHash, restoredFrom) => {
                        if (cpHeight === null || cpHeight > ancestor) {
                            logr.warn('jail checkpoint discarded during rollback: height '
                                + cpHeight + ' is missing or above ancestor ' + ancestor)
                            leaderHealth.leaders = {}
                            restoredFrom = null
                        }
                        // R15: the in-memory window must reach at least as far
                        // back as the jail fold base. When the checkpoint was
                        // discarded we refold from the jail activation height.
                        const fillFrom = restoredFrom === null
                            ? Math.max(leaderHealth.jailActivationHeight(), 1)
                            : (Number.isInteger(restoredFrom) ? restoredFrom : snapshotHeight)
                        const start = Number.isInteger(fillFrom) ? fillFrom : snapshotHeight
                        // R21: fold the jail window the snapshot could NOT cover,
                        // i.e. restored+1 .. snapshotHeight, WITHOUT executing any
                        // transaction. chain.rebuildState() folds snapshot+1 ..
                        // ancestor itself, so the two ranges are disjoint by
                        // construction and leaderHealth never sees a block twice.
                        const jailEnd = Number.isInteger(snapshotHeight) ? snapshotHeight : ancestor
                        const jailFrom = Number.isInteger(restoredFrom)
                            ? restoredFrom + 1
                            : Math.max(leaderHealth.jailActivationHeight(), 1)
                        const continueReplay = () => {
                            if (Number.isInteger(start) && start > 0
                            && blocks.isOpen && blocks.fd && blocks.fillInMemoryBlocks)
                                try { blocks.fillInMemoryBlocks(start + 1) } catch (e) { return rj(e) }
                            if (Number.isInteger(start) && start > 0
                            && !blocks.isOpen && mongo.fillInMemoryBlocks)
                                mongo.fillInMemoryBlocks(() => invoke(restoredFrom), start + 1)
                            else invoke(restoredFrom)
                        }
                        if (jailEnd < jailFrom) return continueReplay()
                        logr.debug('rollback: refolding jail state #' + jailFrom
                            + '..' + jailEnd + ' separately from the full replay')
                        // R34: hand the fold the checkpoint that was just restored
                        // from the snapshot.
                        //
                        // This used to pass `null`. `rebuildLeaderHealth()` treats a
                        // null checkpoint by CLEARING `leaderHealth.leaders` ("jail
                        // checkpoint discarded") and folding from the activation
                        // height -- but `jailFrom` is `restoredFrom + 1`, i.e. the
                        // caller had ALREADY restored that checkpoint and only wants
                        // the missing window folded on top of it. The fold therefore
                        // ran on an empty base, lost every jail streak, backoff level
                        // and absence flag the checkpoint carried, and then persisted
                        // that truncated state for `jailEnd`. A node that rolled back
                        // came up with the wrong jail state, which changes the active
                        // set and the schedule: a consensus fork.
                        //
                        // Only pass the document when `restore()` actually accepted
                        // it (`restoredFrom` non-null). When it was discarded there is
                        // nothing to restore, and the full fold from activation is the
                        // intended behaviour.
                        chain.rebuildLeaderHealth((err) => {
                            if (err) return rj(err)
                            continueReplay()
                        }, restoredFrom === null ? null : cp, jailFrom, jailEnd)
                    }
                    if (cpHeight === null || cpHeight > ancestor) return applyCheckpoint(null, null)
                    chain.readBlockHashAt(cpHeight, (e, localHash) => {
                        if (e) return rj(e)
                        // restore() returns the height it accepted, or null when
                        // it had to discard the checkpoint.
                        const restored = leaderHealth.restore(cp, localHash)
                        applyCheckpoint(localHash, restored)
                    })
                }).catch(rj)
            }),
            finalizeState: async () => {
                if (mongo.finalizeRebuildSwap)
                    await mongo.finalizeRebuildSwap()
            },
            truncateBlocks: (h) => blocks.isOpen ? blocks.truncate(h) : mongo.truncateBlocks(h),
            resume: async (h) => {
                p2p.recovering = h
                p2p.recoverAttempt = 0
                p2p.recoveredBlocks = {}
                p2p.recoveringBlocks = []
                p2p.lastDivergenceHeight = null
                p2p._rollbackPending = false
                for (const tx of decision.orphanTxs || [])
                    try {
                        transaction.isValid(tx, Date.now(), (ok) => {
                            if (ok) transaction.addToPool([tx])
                        })
                    } catch (e) { logr.debug('Orphan tx not re-queued: ' + e.message) }
                setTimeout(() => p2p.recover(), 100)
            },
            resumeOnFailure: async (err) => {
                logr.error('CHAIN ROLLBACK failed after mutation: ' + (err && err.message ? err.message : err))
            }
        }
        divergence.rollback(decision, deps).catch(async (e) => {
            p2p._rollbackPending = false
            try {
                if (mongo.discardRebuildTemp) await mongo.discardRebuildTemp()
            } catch (discardErr) {
                logr.error('CHAIN ROLLBACK temp DB discard failed: ' + discardErr.message)
            }
            logr.error('CHAIN ROLLBACK failed: ' + e.message)
            events.emit('recover-giveup', 'error', { rollback: true, error: e.message })
            try {
                const marker = mongo.getRollbackMarker ? await mongo.getRollbackMarker() : null
                if (marker && (marker.phase === 'swapped' || marker.swapping === true))
                    logr.fatal('CHAIN ROLLBACK left node in swapped-but-untruncated state; restart required for recovery', marker)
                else {
                    if (mongo.clearRollbackMarker) await mongo.clearRollbackMarker()
                    logr.fatal('CHAIN ROLLBACK failed before swap; node halted to avoid inconsistent in-memory state. Restart to resume from persisted state.')
                }
            } catch (markerErr) {
                logr.fatal('CHAIN ROLLBACK marker inspection failed; manual intervention required: ' + markerErr.message)
            }
            process.exit(1)
        })
    },
    addRecursive: (block) => {
        // R31: this is the REPLAY path — the block is being applied to rebuild
        // state from a peer that is ahead, so the skip attestation cannot be
        // adjudicated against a ladder this node has not caught up to yet.
        //
        // R37: record that this height is now in the serial apply queue until the
        // callback fires. A received reply is not progress: if the queue is
        // blocked, the head does not move even though the request is gone from
        // pendingRequests, and recovery must wait on the apply instead of
        // re-requesting the same height every tick.
        const applyHeight = block && block._id
        p2p.markApplying(applyHeight)
        chain.validateAndAddBlock(block, true, function(err, newBlock) {
            p2p.clearApplying(applyHeight)
            if (err) {
                // Divergence detection (F8): the fetched block does not extend our
                // chain — it is head+1 with the wrong parent hash, OR it is a block
                // at/below our head with a DIFFERENT hash (a real fork). A block at
                // or below our head with the SAME hash is just a duplicate delivery:
                // block application is serialized, so a second peer can deliver the
                // same height after the first copy has already been applied.
                const head = chain.getLatestBlock()
                const bid = block && block._id
                if (Number.isInteger(bid) && head) {
                    let duplicate = false
                    let alreadyHave = false
                    if (bid <= head._id) {
                        const localHash = p2p.localHashAt(bid)
                        if (localHash && block.hash && localHash === block.hash) duplicate = true
                        // Without a readable local block we cannot prove a fork;
                        // fail closed instead of accusing a healthy node.
                        else if (localHash && block.hash && localHash !== block.hash) alreadyHave = true
                    }
                    if (duplicate) {
                        // Completely ignore identical duplicates: no divergence
                        // event, no rollback, no failed-recovery counter. Just let
                        // recovery continue from the height we already hold.
                        logr.debug('Ignoring duplicate block #' + bid + ' (already applied)')
                        delete p2p.recoveredBlocks[bid]
                        p2p.recoverAttempt = 0
                        p2p.recover()
                        return
                    }
                    // R39: an interrupted apply at head+1 may hold a different
                    // block in the store (the previous attempt stored it, the
                    // state flush failed, and a different candidate now arrives).
                    // It is not a phash mismatch — the new block does extend our
                    // head — but it is still a conflict that must go through the
                    // existing divergence path, not spin in the retry loop.
                    if (err && err.conflict) {
                        if (p2p.lastDivergenceHeight !== bid) {
                            p2p.lastDivergenceHeight = bid
                            events.emit('chain-divergence', 'error', {
                                head: head._id, ourHash: head.hash, blockHeight: bid,
                                localBlockHash: p2p.localHashAt(bid),
                                blockHash: block.hash, blockPhash: block.phash
                            })
                            logr.error('CHAIN DIVERGENCE: interrupted apply at #' + bid
                                + ' holds a different block; routing to the divergence path')
                        }
                        p2p.maybeRollback({ height: bid, phash: block.phash, hash: block.hash })
                        if (p2p._rollbackPending) return
                    }
                    const phashMismatch = bid === head._id + 1 && block.phash && block.phash !== head.hash
                    if ((phashMismatch || alreadyHave) && p2p.lastDivergenceHeight !== bid) {
                        p2p.lastDivergenceHeight = bid
                        events.emit('chain-divergence', 'error', {
                            head: head._id, ourHash: head.hash, blockHeight: bid,
                            localBlockHash: p2p.localHashAt(bid),
                            blockHash: block.hash, blockPhash: block.phash
                        })
                        logr.error('CHAIN DIVERGENCE suspected at #' + bid + ' (our head #'
                            + head._id + '): fetched block does not extend our chain')
                        // For an already-have conflict the hash is verified above;
                        // for head+1 there is no local block at that height, so the
                        // parent-hash mismatch is the evidence and findAncestor()
                        // must not apply the same-hash check.
                        p2p.maybeRollback({
                            height: bid, phash: block.phash,
                            hash: alreadyHave ? block.hash : null
                        })
                        // The rollback owns state/reset/recovery from here; the
                        // normal "try another peer" path must not race with it.
                        if (p2p._rollbackPending) return
                    }
                }
                // try another peer if bad block
                cache.rollback()
                dao.resetID()
                daoMaster.resetID()
                p2p.recoveredBlocks = {}
                p2p.recoveringBlocks = []
                // R43: a failed probe is not evidence that we are behind a
                // real peer. Do not turn it into a recovery that stops mining.
                if (!p2p.recovering) {
                    p2p.recoverAttempt = 0
                    p2p.pendingRequests = null
                    return
                }
                p2p.recoverAttempt++
                if (p2p.recoverAttempt > max_recover_attempts) {
                    logr.error('Error Replay', newBlock._id)
                    events.emit('recover-giveup', 'error', { block: newBlock._id, attempts: p2p.recoverAttempt })
                    p2p.recovering = false
                    p2p.recoverAttempt = 0
                    p2p.pendingRequests = null
                    // A giveup must not be permanent: a halted node that later
                    // regains a healthy peer set (leaders restarted, quorum
                    // restored) has to keep trying. Re-arm a bounded retry so the
                    // operator still sees the giveup but the node is not stranded
                    // forever after "Error Replay".
                    if (p2p.recoverRetryTimeout) clearTimeout(p2p.recoverRetryTimeout)
                    p2p.recoverRetryTimeout = setTimeout(function() {
                        p2p.recoverRetryTimeout = null
                        p2p.recovering = chain.getLatestBlock()._id
                        p2p.recover()
                    }, 30000)
                }
                else {
                    logr.warn('Recover attempt #'+p2p.recoverAttempt+' for block '+newBlock._id)
                    p2p.recovering = chain.getLatestBlock()._id
                    p2p.recover()
                }
            } else {
                p2p.recoverAttempt = 0
                delete p2p.recoveredBlocks[newBlock._id]
                p2p.recover()
                if (p2p.recoveredBlocks[chain.getLatestBlock()._id+1]) 
                    setTimeout(function() {
                        if (p2p.recoveredBlocks[chain.getLatestBlock()._id+1])
                            p2p.addRecursive(p2p.recoveredBlocks[chain.getLatestBlock()._id+1])
                    }, 1)
            }     
        }, { replay: true })
    },
    cleanRoundConfHistory: () => {
        logr.trace('Cleaning old p2p messages history')
        for (let i = 0; i < p2p.sockets.length; i++) {
            if (!p2p.sockets[i].sentUs)
                continue
            for (let y = 0; y < p2p.sockets[i].sentUs.length; y++)
                if (new Date().getTime() - p2p.sockets[i].sentUs[y][1] > keep_history_for) {
                    p2p.sockets[i].sentUs.splice(y,1)
                    y--
                }
        }
        // clean stale blockSenders entries (older than 2 minutes)
        const now = Date.now()
        Object.keys(p2p.blockSenders).forEach(hash => {
            if (now - p2p.blockSenders[hash].ts > 120000)
                delete p2p.blockSenders[hash]
        })
        // cap total size to bound memory under hostile block bursts
        const maxBlockSenders = 10000
        const keys = Object.keys(p2p.blockSenders)
        if (keys.length > maxBlockSenders) {
            const sorted = keys.sort((a,b) => p2p.blockSenders[a].ts - p2p.blockSenders[b].ts)
            for (let i = 0; i < sorted.length - maxBlockSenders; i++)
                delete p2p.blockSenders[sorted[i]]
        }
    }
}

module.exports = p2p
