# Avalon release verification — `new_net`

Scope: fork tolerance, local finality after restart/rejoin, partial-write
recovery, and the multi-node drill matrix.

| Item | Value |
|---|---|
| Branch | `new_net` |
| Commit | `0f48fdd` + driver-7/test hardening; package version **2.5.0** prepared (uncommitted) |
| Declared runtime | Node.js **>= 24.0.0** (`package.json` `engines`) |
| Drill network | Docker Compose project `avalon-drills` (5 leaders + 2 standbys + bootstrap) |

## 1. Local gates (must pass before a drill run)

| Gate | Command | Pass criterion |
|---|---|---|
| Runtime | `node -v` | `v24.x` or newer |
| Unit/integration suite | `npm test` | `ALL PASS`, 0 failed suites |
| Lint | `npm run lint` | 0 errors |
| Dependency audit | `npm audit --omit=dev` | no un-reviewed critical/high finding |
| Compose overlays | `docker compose -f docker-compose.yml -f docker-compose.drills.yml -f <overlay> config -q` | exit 0 |
| Drill script syntax | `for f in docker/testnet/drills/*.sh; do bash -n "$f"; done` | no output |

## 2. Fork tolerance and durable finality (unit / integration)

The rollback path is covered without Mongo by injecting the I/O:

| Scenario | Suite | What it proves |
|---|---|---|
| Local finality is durable across restart | `test/finality-restart.js` | `consensusFinality.height/hash` is written, and on restart the floor stays at the current head until the stored hash is verified against the canonical block; a verified floor is the finalized height, not the recovered head |
| Recovered tail vs finalized prefix | `test/finality-restart.js`, `test/p2p-rollback-integration.js` | a reorg may truncate the tail above the floor but never the finalized block; an ancestor below the floor is refused with `chain-rollback-refused` / `reason=below-local-finality-floor` |
| Refusal is operator-visible | `test/p2p-rollback-integration.js` | structured event with `reason`, `ancestor`, `localFinality.source` (`local-finalized` vs `head-fallback`) |
| No common ancestor | `test/p2p-rollback-integration.js` | `chain-rollback-refused` / `reason=no-common-ancestor`, no mutation |
| Fork choice refuses unverifiable proofs | `test/vote-proof-wiring.js`, `test/divergence-rollback.js`, `test/p2p-rollback-integration.js` | COMMIT proof, per-height eligible set/quorum, fail closed |
| Rollback restores checkpoints/state | `test/p2p-rollback-integration.js`, `test/rollback-*`, `test/jail-checkpoint*.js`, `test/state-snapshot.js` | snapshot preflight, jail checkpoint, temp-DB swap, no double apply |

## 3. Partial-write and restart/rejoin (unit)

| Failure injected | Suite |
|---|---|
| Block stored, state flush/checkpoint not completed | `test/block-apply-serialization.js`, `test/block-apply-bson-retry.js` |
| **Partial** flush with a real transfer: alice write lands, bob fails; retry/restart | `test/block-apply-partial-flush-bson.js`, `test/block-apply-partial-flush-mongo.js` (real signed transfer, real cache, real block store; same-process retry plus restart through the production `stateSnapshot.save/restore`; compares balances, leader reward, jail/absence, in-memory head, durable marker and block store with a clean application) |
| Slow/hung Mongo write | `test/block-apply-serialization.js`, `test/jail-checkpoint-monotonic.js` |
| Crash between swap and marker clear | `test/rollback-marker-crash.js` |
| Rollback rebuild on BSON and Mongo stores | `test/rollback-rebuild-bson.js`, `test/rollback-rebuild-mongo.js` |
| Recovery cursor/buffer/stale pending | `test/recover-*.js` |
| Restart + rejoin, head hash and derived state hash agreed by the drill helpers | `verify_chain_agreement`, `verify_statehash_match`, `require_exact_statehash` in `docker/testnet/drills/lib.sh` |

## 4. Multi-node drill matrix

Start from a known-clean stack:

```bash
cd docker/testnet
# standard stack, reset + health gates, then the fast matrix
MATRIX_ARGS="" bash drills/reset-and-run.sh
# long jail/standby drills
MATRIX_ARGS="--long" bash drills/reset-and-run.sh
```

| Drill | Configuration | Command | Expected |
|---|---|---|---|
| G1 | standard, 1 leader down 60 blocks | `bash drills/G1-one-leader-down-60-blocks.sh` | chain advances, `skips` recorded, no jail, block+state hash agree |
| G5 | standard, 3/2 partition | `bash drills/G5-network-partition.sh` | majority finalises, minority resyncs, one canonical hash |
| G6 | standard, ±300 ms clock skew | `bash drills/G6-clock-skew.sh` | blocks held then accepted, no ban/fork |
| G7 | standard, equivocation | `bash drills/G7-equivocation.sh` | deterministic rank, `require_exact_statehash` |
| G8 | standard, asymmetric force-finalize | `bash drills/G8-force-finalize-asymmetric.sh` | fetch path converges, `require_exact_statehash` |
| G9 | standard, old node | `bash drills/G9-old-node.sh` | follows or resyncs, never forks |
| G10 | standard, all 5 leaders down | `bash drills/G10-all-leaders-down.sh` | deterministic halt, resync, no fork |
| G11 | standard, 2 leaders killed | `bash drills/G11-halt-breaker-recovery.sh` | breaker recovery round, convergence |
| G13 | standard, stale leader restart/rejoin | `bash drills/G13-stale-leader-restart.sh` | no competing block at the backup slot, block+state hash agree |
| G12 | `docker-compose.drills-halt-breaker-off.yml` | `bash drills/G12-halt-breaker-off.sh` | deterministic halt with breaker off; restart resumes on the normal 2/3 COMMIT quorum |
| G14 | `docker-compose.drills-single-vote.yml` | `bash drills/G14-slow-leader-view-change.sh` | clean view change with `singleVote=true`, no FF/halt-breaker, hashes agree |
| G2/G3/G4 | standard, long jail/standby | `bash drills/run-all-drills.sh --long` | jail thresholds, standby promotion, no fork |

G12 and G14 need their own overlay; do not mix them with the default stack:

```bash
docker compose -p avalon-drills \
  -f docker-compose.yml -f docker-compose.drills.yml \
  -f docker-compose.drills-halt-breaker-off.yml up -d
# then: bash drills/G12-halt-breaker-off.sh

docker compose -p avalon-drills \
  -f docker-compose.yml -f docker-compose.drills.yml \
  -f docker-compose.drills-single-vote.yml up -d
# then: bash drills/G14-slow-leader-view-change.sh
```

## 5. Execution report

Fill this section from the run logs; do not mark a drill passed without the
helper's own `pass` line and the hash checks above.

| Item | Result |
|---|---|
| `node -v` | **PASS** — `v24.22.2` locally, `v24.23.0` on the remote |
| `npm test` | **PASS** — **64/64** suites locally (including the partial-flush BSON/Mongo and `/count` suites); runner per-suite timeout raised 60s → 120s after a transient `audit-fixes` ETIMEDOUT under host I/O pressure. The previous 61/61 remote matrix was on the Phase-1 build |
| `npm run lint` | **PASS** — 0 errors |
| `npm audit --omit=dev` | **PASS (critical cleared)** — 8 findings: 5 moderate (`open-graph-scraper`/`cheerio` chain), 3 low (no fix), **0 critical/high**; `mongodb@7.10.0`; real-Mongo smoke on MongoDB 6.0.2 passed |
| Compose overlays | **PASS** — base, drills, halt-breaker-off, single-vote, clock-skew, qc-shadow all `config -q` |
| Drill script syntax | **PASS** — all `docker/testnet/drills/*.sh` and scripts pass `bash -n` |
| Standard drills | **PASS on the remote** (`~/avalon-phase1`, Phase-1 code): **G1** 60 blocks with miner5 down, hash 6/6 at #132; **G5** 3/2 partition, minority caught up, hashes 6/6 at #97/#98; **G6** ±300 ms skew, hashes 6/6 at #70; **G7** equivocation, exact statehash 6/6 at #90; **G8** asymmetric FF, exact statehash 6/6 at #121; **G9** old node stayed observer, no fork; **G10** halt at #124, resume 123→129; **G11** 2 leaders killed, recovered at #63, hashes 6/6; **G13** backup at #72, stale restart, block hash 8/8 at #76, no competing block. Local G1/G13 also passed earlier |
| G12 breaker-off | **PASS on the remote** — halt at #62 with `haltBreaker=false`, resume 62→67, block hash 6/6 at #67, statehash 6/6 at #68 |
| G14 single-vote | **PASS on the remote** — `singleVote=true`, advanced 82→85 without the scheduled leader, block hash 7/7 and statehash 7/7 at #85, view-change finalized cleanly with no FF/halt-breaker |
| MongoDB driver v7 | **PASS** — `mongodb@7.10.0`; every direct driver call uses promises (including `/count` and the standalone scripts); `bson@4` stays for the block file; 64/64 + lint 0; real-Mongo smoke against MongoDB 6.0.2 passed (`mongo.init`, `lastBlock`, `fillInMemoryBlocks`, `truncateBlocks`, rollback marker) |
| Long drills | **G2 PASS** — miner5 jailed, eligible=4, hashes 6/6 at #226. **G3 PASS** — both victims jailed at #281, chain advanced 151 blocks, eligible set reduced to 4, block hash 6/6 at #281 and statehash 6/6 at #282. **G4 PASS** — miner5 jailed at #775; standby1 promoted into the active leader set and into the schedule shuffle; block hash 6/6 at #805 and statehash 6/6 at #805. The setup harness was fixed for this run: `setup-testnet.js` verifies account creation, balance, `pub_leader` and the master's `approves` on-chain (instead of trusting the CLI tx hash), writes `.env` before voting so the miners are running when the rotation moves to them, and uses a 300 s block-wait margin |
| Live R40 durable finality | **PASS** — after a real miner4 restart, `consensusFinality` persisted `{height:90, hash:…}`, the restart verified it against the canonical block and reported `localFinality.source=local-finalized`, `durable=true` at #190 |

**Live finding (fixed during this run):** the first breaker-off genesis crashed
with `MongoNetworkTimeoutError` (`beforeHandshake:false`). The client-level
`socketTimeoutMS` was `PERSIST_MAX_MS * 4` = 120 s and the genesis import
exceeded it under host load. It is now a finite **10 min**; the serial apply
path remains bounded by per-operation `maxTimeMS`. The same stack produced
blocks normally afterwards. This is a useful release check: the persistence
bounds must not abort long server-side genesis/snapshot/rebuild operations.

## 6. Not reproducible locally

- The local host was I/O-saturated during the run (`loop0` 77–100% util,
  `sda` 72–76%, many D-state processes, `wa` 13–28%), so the drill matrix was
  executed on the remote `fasolo-nitro15` (`~/avalon-phase1`, an isolated copy
  of the working tree; the existing checkout was left untouched).
- Clock skew (G6) depends on the host clock and `libfaketime` inside the
  container; the result is timing-sensitive.
- Network partition (G5) and delay injection (G7/G8) need `NET_ADMIN`/`tc` on
  the Docker network and do not reproduce a real WAN partition.
- Long jail drills (G2/G3/G4) take tens of minutes and depend on the 200-block
  `jailBlocks` window; they are not part of the fast gate.
- Production-scale data (mainnet block/state size, Mongo latency, pool
  saturation) is not represented by the 8-node testnet.
- The Mongo SRV advisory reported by the old `npm audit` is resolved by the
  driver-7 upgrade; the remaining 5 moderate/3 low findings are recorded above.
  The driver-7 build has not yet been re-run through the full multi-node drill
  matrix: the recorded matrix was executed on the Phase-1/driver-4 build.
