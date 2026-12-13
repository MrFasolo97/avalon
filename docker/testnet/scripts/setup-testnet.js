// setup-testnet.js - Generates miner keys and initializes testnet accounts
const { randomBytes } = require('crypto')
const secp256k1 = require('secp256k1')
const bs58 = require('base-x')('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz')
const fs = require('fs')
const { execSync } = require('child_process')

const MINERS = parseInt(process.env.TESTNET_MINERS || '3', 10)
// Optional explicit account list (drills use 5 leaders + 2 standbys; the
// container names are not necessarily miner<N>).
const NAMES = (process.env.TESTNET_MINER_NAMES || '')
    .split(',').map(s => s.trim()).filter(Boolean)
const API = 'http://' + (process.env.BOOTSTRAP_HOST || 'localhost') + ':' + (process.env.HTTP_PORT || 3001)
const MASTER = process.env.NODE_OWNER || 'dtube'
const PRIV = process.env.NODE_OWNER_PRIV

function run(cmd) {
    try {
        return execSync(cmd, { cwd: '/avalon', timeout: 60000 }).toString().trim()
    } catch (e) {
        const err = e.stderr ? e.stderr.toString().trim() : e.message
        const redacted = cmd.replace(/-K\s+\S+/g, '-K [REDACTED]')
        console.error('FAILED:', redacted, err)
        return null
    }
}

function cli(args, signKey, signName) {
    signKey = signKey || PRIV
    signName = signName || MASTER
    const out = run(`node src/cli.js ${args} -A ${API} -K ${signKey} -M ${signName}`)
    if (out && out.startsWith('Error:')) return null
    return out
}

// The CLI returns a tx hash as soon as the transaction is broadcast; the
// transaction can still be rejected at block inclusion (bandwidth/nonce). Read
// the resulting chain state instead of trusting the hash, otherwise an account
// can be marked "created" while it never exists on chain.
function getAccount(name) {
    const raw = run(`curl -s ${API}/account/${name} 2>/dev/null`)
    if (!raw || raw.startsWith('Error:')) return null
    try {
        const acc = JSON.parse(raw)
        return acc && acc.name === name ? acc : null
    } catch (e) {
        return null
    }
}

// Wait up to `blocks` new blocks for `fn` to return a truthy value.
function waitFor(fn, blocks) {
    for (let i = 0; i < blocks; i++) {
        waitBlocks(1)
        const value = fn()
        if (value) return value
    }
    return null
}

function genKeypair() {
    let priv, pub
    do {
        priv = randomBytes(32)
    } while (!secp256k1.privateKeyVerify(priv))
    pub = secp256k1.publicKeyCreate(priv)
    return { priv: bs58.encode(priv), pub: bs58.encode(pub) }
}

function getBlockCount() {
    const raw = run(`curl -sf ${API}/count 2>/dev/null || echo '{"count":0}'`)
    try {
        return parseInt(JSON.parse(raw).count) || 0
    } catch (e) {
        return 0
    }
}

function waitBlocks(n) {
    const target = getBlockCount() + n
    const deadline = Date.now() + 300000
    while (Date.now() < deadline) {
        const h = getBlockCount()
        if (h >= target) return
        execSync('sleep 2')
    }
    console.error('TIMEOUT: waited 300s for ' + n + ' block(s), giving up')
}

async function main() {
    console.log('\n=== Testnet Setup ===')
    console.log('API:', API, 'Master:', MASTER)

    const cfgDir = '/avalon/config/testnet-keys'
    fs.mkdirSync(cfgDir, { recursive: true })

    const miners = []

    for (let i = 0; i < (NAMES.length || MINERS); i++) {
        const name = NAMES.length ? NAMES[i] : `miner${i + 1}`
        const ws = `ws://${name}:6001`
        const kp = genKeypair()
        miners.push({ name, ...kp, ws })
        console.log(`\n  ${name}: pub=${kp.pub.slice(0, 16)}... priv=${kp.priv.slice(0, 8)}...`)
    }

    console.log('\n--- Creating accounts ---')
    for (const m of miners) {
        let created = false
        for (let attempt = 0; attempt < 30 && !created; attempt++) {
            const r = cli(`account ${m.pub} ${m.name}`)
            if (r) {
                const acc = waitFor(() => getAccount(m.name), 5)
                if (acc) {
                    console.log(`  ✓ ${m.name} created`)
                    // write config early so miner container can start syncing ASAP
                    fs.writeFileSync(`${cfgDir}/${m.name}.json`, JSON.stringify(m, null, 2))
                    created = true
                    waitBlocks(1)
                    break
                }
            }
            console.log(`  retry ${m.name} (block ${attempt})...`)
            waitBlocks(1)
        }
        if (!created) throw new Error('account creation failed for ' + m.name)
    }

    console.log('\n--- Transferring tokens ---')
    waitBlocks(3)
    for (const m of miners) {
        let funded = false
        for (let attempt = 0; attempt < 30 && !funded; attempt++) {
            const r = cli(`transfer ${m.name} 100000`)
            if (r) {
                const acc = waitFor(() => {
                    const a = getAccount(m.name)
                    return a && Number(a.balance) >= 100000 ? a : null
                }, 5)
                if (acc) {
                    console.log(`  ✓ ${m.name} transfer`)
                    funded = true
                    waitBlocks(1)
                    break
                }
            }
            console.log(`  retry ${m.name} transfer (block ${attempt})...`)
            waitBlocks(1)
        }
        if (!funded) throw new Error('transfer failed for ' + m.name)
    }

    console.log('\n--- Enabling nodes (waiting for bandwidth to grow) ---')
    waitBlocks(40)
    for (const m of miners) {
        let enabled = false
        for (let attempt = 0; attempt < 60 && !enabled; attempt++) {
            const r = cli(`enable-node ${m.pub}`, m.priv, m.name)
            if (r) {
                const acc = waitFor(() => {
                    const a = getAccount(m.name)
                    return a && a.pub_leader ? a : null
                }, 5)
                if (acc) {
                    console.log(`  ✓ ${m.name} enabled`)
                    fs.writeFileSync(`${cfgDir}/${m.name}.json`, JSON.stringify(m, null, 2))
                    enabled = true
                    waitBlocks(1)
                    break
                }
            }
            console.log(`  retry ${m.name} enable-node (block ${attempt})...`)
            waitBlocks(3)
        }
        if (!enabled) throw new Error('enable-node failed for ' + m.name)
    }

    // Start the miners BEFORE voting. They wait for this marker; if the votes
    // move the active set to miners that are not running yet, the dtube
    // bootstrap can leave the rotation and the chain stalls before `.env` is
    // ever written.
    const env = miners.map(m =>
        `${m.name.toUpperCase()}_PUB=${m.pub}\n${m.name.toUpperCase()}_PRIV=${m.priv}`
    ).join('\n')
    fs.writeFileSync(`${cfgDir}/.env`, env)

    console.log('\n--- Waiting for miners to connect (configs written, miners should start soon) ---')
    waitBlocks(5)
    console.log('--- Connectivity check ---')
    run(`curl -sf ${API}/peers 2>/dev/null || echo "no peers yet"`)

    console.log('\n--- Voting for leaders ---')
    for (const m of miners) {
        let voted = false
        for (let attempt = 0; attempt < 30 && !voted; attempt++) {
            const r = cli(`vote-leader ${m.name}`)
            if (r) {
                // vote-leader is signed by the master (cli's default signer), so
                // the vote is recorded in the MASTER's approves list.
                const acc = waitFor(() => {
                    const a = getAccount(MASTER)
                    return a && Array.isArray(a.approves) && a.approves.includes(m.name) ? a : null
                }, 5)
                if (acc) {
                    console.log(`  ✓ ${m.name} voted`)
                    voted = true
                    waitBlocks(1)
                    break
                }
            }
            console.log(`  retry ${m.name} vote-leader (block ${attempt})...`)
            waitBlocks(1)
        }
        if (!voted) throw new Error('vote-leader failed for ' + m.name)
    }

    console.log('\n=== Setup Complete ===')
    console.log('Keys written to', cfgDir)
    miners.forEach(m => console.log(`  ${m.name}: PUB=${m.pub} PRIV=${m.priv}`))
}

main().catch(e => {
    console.error('FATAL:', e)
    process.exit(1)
})
