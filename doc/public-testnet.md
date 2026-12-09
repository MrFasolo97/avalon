# Avalon Public Testnet — Multi-Operator Guide

**Status:** ready for coordinator launch — the consensus core is validated by the drill matrix in [`docker/testnet/README-drills.md`](../docker/testnet/README-drills.md); see §1.5 for the current result and its two known non-consensus exceptions
**Target release:** **`v2.4.3`** — Layer S/H consensus hardening (`skips[]` attestation, deterministic quorum, soft jail, standby promotion, halt breaker), the P2P / restart / crash hardening found by the drills, and the R25–R32 force-finalize transport and catch-up recovery fixes
**Audience:** independent operators (entities that run their own node on their own infrastructure, with their own keys)
**Companions:** [`mainnet-deployment-and-rollback.md`](./mainnet-deployment-and-rollback.md), [`migration-runbook-no-econs.md`](./migration-runbook-no-econs.md), drill matrix in [`docker/testnet/README-drills.md`](../docker/testnet/README-drills.md), local dev net in [`docker/testnet/README.md`](../docker/testnet/README.md)

---

## 0. TL;DR

A public testnet is a **separate chain** that runs the same certified code as the upcoming mainnet migration, but on a fresh genesis and with **different, testnet-only** values for the fields that define a chain. Every independent entity runs a real node on its own machine, over the public internet, and they must agree on **two things**:

1. the **same commit** (the certified `v2.4.3` tag), and
2. the **same testnet config patch** (chain id, master key, fork heights).

Miss either one and the entities end up on **different chains** that silently ignore each other. Everything else (ports, peers, own keys) is per-operator.

The testnet exists to rehearse, with real independent operators, exactly what the mainnet flag day will do: multi-node P2P, leader rotation, force-finalization, halt recovery, the new HTTP security defaults, and Node 24.

---

## 1. Scope — what this testnet is (and is not)

| | |
|---|---|
| **Runs** | certified `v2.4.3`, Node.js ≥ 24 |
| **Chain** | fresh, isolated chain; block `#0` is a fixed genesis; the master account (default `dtube`) holds the testnet supply |
| **Exercises** | multi-operator P2P (discovery), leader election/rotation, force-finalization, halt recovery, jail + standby promotion, `CORS_ORIGIN`/`TRUST_PROXY`/rate limiting/auth, `/version` census |
| **Does NOT contain** | any mainnet balances, contents or history; any real value |
| **Must never reach** | mainnet peers, or any other chain (enforced by a **distinct `originHash`**, §4) |

Owners and keys on the testnet are **throwaway**. Never reuse a mainnet key, and never point a testnet node at a mainnet MongoDB.

---

## 1.5 What is already validated (drill matrix)

Before launch, the consensus core is exercised by the drill matrix on
`docker/testnet` (5 leaders + 2 standbys). Current result on `v2.4.3`:
**11 of 13 pass**, and both of the other two have a known cause unrelated to
consensus:

- **G3** failed on a catch-up timeout (a jailed victim still recovering when the
  hash check ran). The node converged afterwards and its statehash matched —
  the drill now reports that timeout as such instead of as a fork.
- **G14** needs `singleVote=true`, which only exists on a stack built with
  `docker-compose.drills-single-vote.yml`, so it is excluded from the default
  suite exactly like G12 and is run on its own stack.

| | | | |
|---|---|---|---|
| G1 (1 leader down) | G2 (1 jailed) | G3 (2 jailed) | G4 (standby promoted) |
| G5 (partition 3/2) | G6 (clock skew ±300ms) | G7 (equivocation) | G8 (FF asymmetric) |
| G9 (old `v2.0.x` node) | G10 (all leaders down) | G11 (halt breaker) | G12 (breaker off) |
| G13 (stale leader restart) | G14 (slow leader, single-vote) | | |

`run-all-drills.sh --long` runs the twelve drills that work on the default
stack (G1–G11, G13). G12 and G14 need their own compose overlay and are run
separately. The details and the fixes they drove are in
[`docker/testnet/README-drills.md`](../docker/testnet/README-drills.md).

**Not covered by the drills — validate here:** real P2P **discovery** over the
internet. The drills run with `NO_DISCOVERY=1` (a star topology around the
bootstrap), so the `discoveryWorker` path with public IPs / NAT is only
exercised by independent operators. This is the main reason the public testnet
exists.

---

## 2. Roles

**Coordinator** (one entity, decided before launch):
- fixes and publishes the testnet config (§4), the peer list, and the launch height/date;
- holds the **master private key** and bootstraps the chain (§5);
- keeps an authoritative clock reference (NTP) and announces fork heights and upgrade windows.

**Operator** (each independent entity):
- runs one or more nodes on its own infrastructure and network;
- owns its **own leader keypair**, separate from mainnet;
- reports `version` / `count` / `peers` on the shared channel at the agreed checkpoints.

Coordination happens on one channel (Discord `DTube Chain → #leader-candidates`) plus a pinned launch message. Anything that changes consensus must be announced *before* it takes effect — same rule as the mainnet runbook.

---

## 3. Prerequisites (per operator)

- **Node.js ≥ 24** (`node -v`); `engines` requires it and `main.js` enforces it.
- **MongoDB** running locally (the docker dev net uses `mongo:6.0.2`).
- **NTP / chrony** active — block timestamps have a hard `maxDrift` of 200 ms.
- **Disk / RAM** for the chain DB and a `blocks.bson` directory.
- **Open ports**: HTTP (default `3001`) and P2P (default `6001`). To be reachable by other entities, the P2P port must be reachable from the internet; publish `ws://your-ip:6001` in your profile so discovery can find you.
- **A fresh node keypair**: `node src/cli.js keypair > my-testnet-key.json`.
- Docker + Compose v2 (optional) and `jq`/`curl` for the verification steps.

---

## 4. The shared testnet configuration (identical on every node)

The chain identity is entirely defined by fields in `src/config.js`. Because `#0` is a fixed genesis block whose hash is taken verbatim from `config.originHash`, these fields **are** the chain id. **Any** difference between two nodes means two chains.

The testnet config patch (applied to `src/config.js` on **every** node, exactly once) changes:

| Field | Why | Notes |
|---|---|---|
| `originHash` | **isolate the testnet.** The P2P handshake rejects any peer whose `origin_block !== config.originHash` (`src/p2p.js`), and catch-up only follows peers with a matching `origin_block`. A testnet-specific value means testnet and mainnet can never peer. | any fixed 64-char hex string; block `#0` inherits it |
| `block0ts` | genesis timestamp / bw-vt growth base | must be identical everywhere |
| `masterName` / `masterPub` / `masterPubLeader` | **key custody.** `mongo.insertMasterAccount()` creates the master from these; put a *fresh testnet keypair* here, not the mainnet key. | the coordinator keeps the master **private** key |
| `masterDaoTxs` | let the master create accounts, transfer, enable and vote on the fresh chain | widen as in the dev net |
| `forceFinalize` @ a **low** height | the whole point of the testnet: exercise the anti-fork safety net early (mainnet only enables it at `13 325 000`) | e.g. block `100` |

Reference patch (this is exactly what `docker/testnet` does, plus the isolation/master keys):

```js
// src/config.js — history[0]
originHash: '<TESTNET_ORIGIN_HASH>',            // NOT the mainnet 89b3b9... value
block0ts: <TESTNET_LAUNCH_MS>,
masterName: 'dtube',                            // testnet master account name
masterPub: '<TESTNET_MASTER_PUB>',              // fresh key, mainnet key NOT allowed
masterPubLeader: '<TESTNET_MASTER_PUB>',
masterDaoTxs: [0,1,2,3,4,5,6,7,8,10,11,12,13,14,15,17,18,19,20,21,23,24,25,26,27,28,29,30,32],
leaderMaxVotes: 8,                              // master self-approval + 7 drill accounts
masterLeaderUntil: 0,                           // master steps out once 5 real leaders exist
// ...and in history, above 241600, enable the Layer S/H fork from the start so
// the testnet exercises the full consensus path (the drills do exactly this via
// docker/testnet/scripts/patch-config-testnet.js):
100: {
    forceFinalize: true,
    skipRecording: true,
    skipStrict: true,
    quorumMin: 3,
    quorumEligibility: 'lastTurn',
    jailMissThreshold: 30, jailBlocks: 200, jailBackoffMax: 4,
    haltBreaker: true, haltBreakerMs: 21000,
    leaderStandbys: 2, standbyEnabled: true, canonicalLeaderOrder: true,
    skipGraceMs: 500
},
```

> **Economy fork `#13330000` is excluded.** The release line merged from
> `feat/auto-force-finalize` reverted the economy-fork commit (`46c77ff`), so
> `grep -n "13330000" src/config.js` must return **no output** (see
> `migration-runbook-no-econs.md`). The coordinator publishes the exact patch and its
> `git diff src/config.js` so every operator can verify byte-for-byte. Two nodes with
> the same `originHash` but a different fork height diverge at that height.

---

## 5. Bootstrap (coordinator, once)

Goal: produce block `#0` and the first blocks, then hand every operator an account.

```bash
# 1. Fresh code at the certified tag, on the coordinator machine
git fetch --all --tags && git checkout v2.4.3
npm ci

# 2. Apply the shared testnet patch to src/config.js (§4), then confirm
git diff --stat src/config.js

# 3. Start from a clean DB and NO genesis.zip:
#    with no genesis.zip, initGenesis() inserts the master account + block #0
mongosh avalon --eval "db.dropDatabase()"        # or docker: drop the mongo volume
rm -rf ./genesis ./genesis.zip ./blocks/*

# 4. Configure keys + ports + auth, then start
export HTTP_HOST=0.0.0.0 CORS_ORIGIN='*' ADMIN_TOKEN=<token> LOG_ADMIN_TOKEN=<token>
export NODE_OWNER=dtube NODE_OWNER_PUB=<masterPub> NODE_OWNER_PRIV=<masterPriv>
./scripts/start.sh

# 5. Kick production until the chain moves on its own.
#    /mineBlock is fail-closed without a token, so send ADMIN_TOKEN (§7)
for i in $(seq 1 20); do curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3001/mineBlock; sleep 3; done
curl -s localhost:3001/count          # must advance past #0
```

Then create the operator accounts and fund them (master key):

```bash
node src/cli.js account   <OPERATOR_PUB> <operator_name> -K <masterPriv> -M dtube
node src/cli.js transfer  <operator_name> 100000          -K <masterPriv> -M dtube
```

Alternatively (fast path for late joiners) the coordinator can publish a **database snapshot** of the bootstrapped state instead of asking everyone to replay from `#0`. A snapshot is not required for correctness here — unlike mainnet, a testnet node needs **no** `genesis.zip`, because block `#0` is deterministic and every node recomputes the same one from the shared config.

Once the chain runs, publish on the shared channel: the tag, the exact config patch, the **bootstrap peer** (`ws://<coordinator-ip>:6001`) and the launch height.

---

## 6. Join (each operator)

```bash
git clone https://github.com/dtube/avalon.git && cd avalon
git fetch --all --tags && git checkout v2.4.3
npm ci

# Apply the coordinator's testnet config patch (§4). Verify it matches theirs:
git diff src/config.js                     # compare with the published diff

# Clean slate: no mainnet data, no leftover genesis.zip
mongosh avalon --eval "db.dropDatabase()"
rm -rf ./genesis ./genesis.zip ./blocks/*
mkdir -p blocks && export BLOCKS_DIR=$(pwd)/blocks
```

Set the environment (§7), then start `./scripts/start.sh`. The node creates the master account, the deterministic block `#0`, connects to the bootstrap peer and syncs via catch-up. Confirm with `/count`, `/peers` and `/schedule`.

To be discoverable, publish your P2P endpoint in your profile (optional but recommended for a public net):

```bash
node src/cli.js profile -K <operator_key> -M <operator_name> '{"node":{"ws":"ws://<your-ip>:6001"}}'
```

---

## 7. Environment variables that matter

The `v2.0.x` line adds secure-by-default behaviour and **can break clients or lock out peers** if unset. Set at least these (the `docker/docker-compose.yml` shows a working set):

| Variable | Default | Testnet value | Why |
|---|---|---|---|
| `HTTP_HOST` | `127.0.0.1` | `0.0.0.0` | reachable from outside / other services |
| `CORS_ORIGIN` | `false` (no CORS) | `*` (or the client origin) | browsers get nothing cross-origin otherwise |
| `TRUST_PROXY` | off (`X-Forwarded-For` ignored) | `1` | only behind a reverse proxy; **not** set = rate-limit bucket shared by all clients |
| `ADMIN_TOKEN` / `LOG_ADMIN_TOKEN` | unset → privileged endpoints return **401** (fail closed) unless `ADMIN_ALLOW_ANONYMOUS=1` | a real token | `/mineBlock`, `/recover`, `/debug`, `/logs` need `Authorization: Bearer <token>` |
| `HTTP_PORT` / `P2P_PORT` | `3001` / `6001` | your choice | expose the P2P port to the internet |
| `PEERS` | empty | `ws://<bootstrap>:6001` (+ others) | initial connectivity |
| `MAX_PEERS` | `15` | `50`+ if you are a public node | discovery fan-in |
| `NODE_OWNER` / `NODE_OWNER_PUB` / `NODE_OWNER_PRIV` | — | your testnet key | required to produce / vote |
| `NO_DISCOVERY` | off | leave off for a public net | discovery is what makes it a network (the *local* docker net sets `NO_DISCOVERY=1`) |
| `LEADER_STATS` | off | `1` (optional) | per-leader produced/missed counters |

Notes:
- The global HTTP rate limit is **50 req/s per IP**; `/transact` has its own **5 req/s** limiter; the JSON body cap is **1 MB**. Test batch flows against these before declaring the testnet healthy.
- **Never commit a `start.sh` containing `NODE_OWNER_PRIV`.** Put keys in an untracked `.env` or export them at start.

---

## 8. Becoming a leader

Leader eligibility is by votes (`node_appr`). On a testnet with a handful of entities, coordinate a sensible leader set (`leaders: 5` in config):

```bash
# 1. generate a leader key (per operator)
node src/cli.js keypair > leader-key.json

# 2. associate it on-chain (signed by the account master key, or an authorised key)
node src/cli.js enable-node <LEADER_PUB> -M <operator_name> -K <account_key>

# 3. vote (the master can vote for everyone on the testnet)
node src/cli.js vote-leader <operator_name> -M dtube -K <masterPriv>
```

If fewer than `leaders` accounts are eligible, `minerSchedule()` pads the shuffle with repeats, so a small testnet still produces blocks. Keep the leader set small and agreed; a public P2P net with too few leaders is slow to notice liveness problems.

---

## 9. Verification checklist (must pass on every node)

```bash
curl -s localhost:3001/version          # {"version":"2.4.3"} — IDENTICAL on every node
curl -s localhost:3001/count            # head advances monotonically
curl -s localhost:3001/peers            # peers from independent entities
curl -s localhost:3001/schedule         # leader shuffle is present and consistent

# continuity
H=$(curl -s localhost:3001/count | tr -d '"')
curl -s localhost:3001/block/$H         | grep -o '"phash":"[^"]*"'
curl -s localhost:3001/block/$((H-1))   | grep -o '"hash":"[^"]*"'   # must match

# no economy fork, ever
grep -c "Hard Fork #13330000" /var/log/avalon.log     # expected: 0
grep "Hard Fork #" /var/log/avalon.log | tail -3      # 241600, then forceFinalize at the chosen height
```

**Determinism check** (the reason a testnet is worth running before the flag day): on a control node, rebuild from genesis on the same commit and confirm it reaches the **same head and the same block hashes** as a running node:

```bash
REBUILD_STATE=1 ./scripts/start.sh
```

**Force-finalization drill** (only after the `forceFinalize` height): trigger two near-simultaneous blocks on two different miners and confirm the network converges:

```bash
curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" http://<minerA>:3001/mineBlock & \
curl -sf -H "Authorization: Bearer $ADMIN_TOKEN" http://<minerB>:3001/mineBlock &
# then watch:
watch -n1 'curl -s http://<bootstrap>:3001/count'
grep -i "force\|collision" /var/log/avalon.log
```

---

## 10. Failure drills worth running

The testnet is only useful if it is pushed into the failure modes the mainnet runbook cares about:

| Drill | Do | Expected |
|---|---|---|
| Leader offline | stop one leader node for ~100 blocks | chain continues via the fallback ladder; no halt |
| Clock skew | shift one node's clock ±5 s | blocks delayed then accepted; no peer ban, no divergence |
| Partition | cut network between two groups | majority keeps producing; minority resyncs by catch-up (`recover()`), no divergent height |
| Collision | two `/mineBlock` on different miners (§9) | deterministic winner, chain resumes |
| Halt recovery | stop enough leaders to stall | `DRY_RUN=1 ./scripts/auto_resolve_halt.sh` first, then coordinate (see the mainnet runbook §"Emergency") |
| Old node | run one node on the previous commit | it must lag, never fork; upgrade it |

Assert that all nodes agree on `count` and block hashes after each drill. A drill that "passes" while two nodes disagree is a failed drill.

---

## 11. Upgrade, tag changes and rollback

- **Everyone runs the same commit.** A new tag on the testnet is a coordinated event: announce it, agree on an upgrade height/window, and upgrade all nodes together. Mixing commits can change validators and split the chain (mainnet runbook, R2).
- **Rollback** = stop, `git checkout` the previous commit, restore the pre-change MongoDB snapshot and `blocks.bson`. As on mainnet, once the new commit has validated blocks, going back means truncating or restoring — keep snapshots before every change.
- **Do not add `config.history` entries** (or bump fork heights) without a coordinated, announced height; heights in `history` are immutable once passed.

---

## 12. House rules

- **Testnet keys only.** Every key here is disposable; never sign anything with a mainnet key on the testnet.
- **One channel, one source of truth.** The coordinator's pinned message holds the tag, the config patch, the peer list and the current launch/height state.
- **Report on checkpoints.** Each operator posts `version`, `count`, `peers` at the agreed checkpoints and after every drill.
- **Halt, don't fork.** If the network splits, stop and coordinate — do not truncate or restart a divergent node on your own.
- **Isolate.** If you ever see a peer you cannot account for, check `origin_block` in your logs (`Different chain id, disconnecting`); a wrong `originHash` is the usual cause.

---

## Appendix A — quick reference

```bash
# chain id / isolation
grep -n "originHash\|block0ts\|masterPub\|masterName" src/config.js
grep -n "13330000" src/config.js                       # expect NO OUTPUT — economy fork excluded

# what a node is doing
curl -s localhost:3001/version
curl -s localhost:3001/count
curl -s localhost:3001/peers
curl -s localhost:3001/schedule

# healthy startup / no misconfig
grep -iE "error|fatal" /var/log/avalon.log | tail -20
grep -c "Different chain id, disconnecting" /var/log/avalon.log

# CLI used in this guide
node src/cli.js keypair > leader-key.json
node src/cli.js account <pub> <name>          -K <masterPriv> -M dtube
node src/cli.js transfer <name> 100000        -K <masterPriv> -M dtube
node src/cli.js enable-node <leaderPub> -M <name> -K <accountKey>
node src/cli.js vote-leader <name> -M dtube -K <masterPriv>
node src/cli.js profile -K <key> -M <name> '{"node":{"ws":"ws://<ip>:6001"}}'
```

## Appendix B — difference from the local dev net

`docker/testnet/` (3 miners + bootstrap on one host, `NO_DISCOVERY=1`, shared Mongo, dev keys) is a **single-machine smoke test**. This guide is the **multi-operator public** counterpart: separate infrastructure, separate Mongo, separate keys, real P2P and discovery, and an isolated chain id. Reuse the dev net to rehearse the exact commands; use this guide to run the real thing.
