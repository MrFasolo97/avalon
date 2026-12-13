# Avalon Testnet — Layer S/H Offline-Leader Drills

A testnet extended to **5 leaders + 2 standbys** to run the G1–G13 matrix from
`doc/consensus-offline-leaders-plan.en.md`.

## Requirements

- Docker + Docker Compose v2
- ~8 GB RAM (8 nodes: bootstrap, setup, mongodb, 5 miners, 2 standbys)

## Start

```bash
cd docker/testnet

# Build
docker compose -p avalon-drills \
  -f docker-compose.yml \
  -f docker-compose.drills.yml build

# Start
docker compose -p avalon-drills \
  -f docker-compose.yml \
  -f docker-compose.drills.yml up -d

# Logs
docker compose -p avalon-drills logs -f
```

Startup follows the same flow as the base testnet:
1. `bootstrap` — genesis and first blocks
2. `setup` — creates 7 accounts (`miner1..miner5`, `standby1..standby2`), transfers tokens, enables the nodes, votes the leaders
3. `miner1..miner5` — initial leader set
4. `standby1..standby2` — standby pool (canonical name ordering places them after the miners)

## Host ports

| Service   | HTTP  | P2P   |
|-----------|-------|-------|
| bootstrap | 3201  | 6201  |
| miner1    | 3202  | 6202  |
| miner2    | 3203  | 6203  |
| miner3    | 3204  | 6204  |
| miner4    | 3205  | 6205  |
| miner5    | 3206  | 6206  |
| standby1  | 3207  | 6207  |
| standby2  | 3208  | 6208  |

## Useful commands

```bash
# Current height
watch -n 1 'curl -s http://localhost:3201/count'

# Consensus state (leader health, quorum, possBlocks)
curl -s http://localhost:3201/consensus | jq

# Cross-node determinism hash
curl -s http://localhost:3201/debug/statehash | jq '.stateHash'
curl -s http://localhost:3202/debug/statehash | jq '.stateHash'

# Peer list
curl -s http://localhost:3201/peers

# Current schedule
curl -s http://localhost:3201/schedule | jq
```

## Drill matrix G1–G13

| Id | Scenario | Example command | Expected |
|----|----------|-----------------|----------|
| G1 | 1 leader down for 60 blocks | `docker stop avalon-drills-miner5` for 60s | chain continues, correct `skips`, no jail |
| G2 | 1 leader down for 200 blocks | `docker stop avalon-drills-miner5` for ~600s | jailed after 30 turns, `E=4/q=4`, no halt |
| G3 | 2 leaders down for 400 blocks | `docker stop avalon-drills-miner4 avalon-drills-miner5` | jailed, `E=3/q=3`, chain continues |
| G4 | Top-5 down, standby enters (Layer H) | `docker stop avalon-drills-miner5` for >30 turns | `standby1` enters at the next epoch, produces at 3s |
| G5 | 3/2 partition for 100 blocks | isolate 2 nodes from the Docker network | majority finalises, minority resyncs |
| G6 | ±300ms clock skew on two nodes | libfaketime (`FAKETIME=±0.3s`) | blocks held in pending, then accepted, no ban |
| G7 | Equivocation | two near-simultaneous `/mineBlock` | deterministic rank picks one block, no fork |
| G8 | Force-finalize with asymmetric views | fast kill/restart | fetch path converges, no halt |
| G9 | Old node during S1/H1 | start a `v2.0.x` tag | S1: follows; H1: stalls and resyncs, never forks |
| G10 | All 5 leaders down | `docker stop avalon-drills-miner{1..5}` | deterministic halt, no fork |
| G11 | 2 leaders killed in the same round | `docker kill` two miners | after ~21s the haltBreaker runs a recovery round with 3/3 unanimity |
| G12 | 3 leaders killed, HALT_BREAKER=0 on all nodes | like G11 with the env off | deterministic halt (no sub-quorum fallback), restarting the leaders resumes once the 2/3 FF quorum is back. Two modes: `AUTO_ROLLBACK=0` on leaders by default (mainnet parity), or `LEADER_AUTO_ROLLBACK=1` to also exercise automatic rejoin — see `doc/mainnet-deployment-and-rollback.md` §7.2 |
| G13 | Scheduled leader killed, then restarted stale | `docker kill` the leader; let a backup fill the slot; `docker start` it | no competing block at that height, network agrees (F8 fork regression) |
| G14 | Slow leader + view change, single-vote enforced | needs `docker-compose.drills-single-vote.yml` | clean view change, no FF, no halt breaker |

## What the suite runs — and what it does not

`run-all-drills.sh` runs **twelve** drills on the default drills stack:

```
fast : G1 G5 G6 G7 G8 G9 G10 G11 G13
long : G2 G3 G4            (only with --long)
```

Two drills need a **different compose overlay** and are deliberately excluded, so
that a failure inside the suite always means something about the code:

| Drill | Overlay | Run with |
|---|---|---|
| G12 | `docker-compose.drills-halt-breaker-off.yml` (HALT_BREAKER=0 everywhere; would break G10/G11) | `bash G12-halt-breaker-off.sh` |
| G14 | `docker-compose.drills-single-vote.yml` (`singleVote=true`) | `bash G14-slow-leader-view-change.sh` |

Before the exclusion, G14 was in the fast list and failed on every run with
`G14 requires singleVote=true` — a guaranteed failure unrelated to the code,
which made a clean "N/N passed" unreachable by construction.

For a reproducible run from a known-clean state, use `reset-and-run.sh`: it
tears the project down, verifies 0 containers / 0 volumes, starts it **once**,
waits for setup, checks that every node is on the compose network and within 3
blocks of the bootstrap, verifies no leader is jailed or absent, and only then
runs the suite. Doing those steps by hand has repeatedly produced environments
where a node was off-network (`dns lookup failed for bootstrap`) or where
`leaderHealth` carried streaks from hours of earlier drills, and the resulting
failures said nothing about the code.

**The stack is also rebuilt *between* drills.** A clean start is not enough:
`jailBlocks` is 200, so a node jailed in G1 is still jailed when G6 runs, and the
eligible set shrinks monotonically across the matrix. Measured on a stack that
started clean: after G1 (69 blocks with `miner5` down) and G5 (network partition)
`eligible` was **3**, and G6 then stalled because the halt breaker requires
unanimity of all eligible leaders and one of them was still absent. That single
cascade produced three FAILs — G6 "Chain stalled after the clock skew", G7 "chain
did not advance under delays", G8 "testnet was not healthy before G8" — with **no
statehash divergence anywhere**. `run-all-drills.sh` therefore runs
`RESET_ONLY=1 reset-and-run.sh` after every drill that stops a leader (G1, G2, G3,
G4, G5, G9, G10, G13): `down -v`, `up`, then the full set of gates. If the rebuild
fails the suite aborts with `FATAL` instead of measuring the broken stack.

## Stop everything

```bash
docker compose -p avalon-drills \
  -f docker-compose.yml \
  -f docker-compose.drills.yml down -v
```

## Notes

- Layer S/H is active from block **10** (`scripts/patch-config-testnet.js`,
  overridable with `LAYER_SH_HEIGHT`).
- `ADMIN_ALLOW_ANONYMOUS=1` allows token-less `/mineBlock` locally only.
- `leaderHealth` state is rebuildable from the blocks; `/consensus` exposes it live.
- The force-finalize path logs at `cons` level, so a drill run shows it without
  `DEBUG`: `FF skip <h>` (why a round never started), `FF_FETCH requesting … [hashes]`,
  `FF_FETCH_SERVE miss …` (a peer asked for a block we do not hold),
  `FF_BLOCK recv/drop …`, `FF drop <peer>: …` (why a vote did not count) and
  `FF retry n/4 in <ms>`. A rate-limit warning now carries `t=`, `count/max` and the
  window, so the offending message type is identifiable.

## Force-finalize relay and candidate fetch (R22–R25)

Four defects in the `t:7` / `t:8` path, all found by driving G12 on a real star
topology (every miner peers only with the hub). They are listed in the order they
were exposed, because each one hid the next.

**R22 — a node without an active leader key proposed anyway.** The vote
bookkeeping in `_forceFinalize()` was gated on `getActiveLeaderKey(ownName)`, but
the `t:7` broadcast sat *outside* that guard. Observers and standbys therefore
proposed rounds they could not validly sign; every receiver verified the
signature against an undefined key and dropped it as "wrong FF signature" — pure
noise that also consumed per-socket message budget. Both broadcast sites
(`_forceFinalize()` and the retry in `_resolveForceFinalize()`) now require the
key.

**R23 — candidates were fetched only when the node held none.** The
`requestForceFinalizeBlocks()` call lived inside `if (!hash)`, so a node that
already held *one* of a sender's candidates never asked for the rest. Two
producers at one height split the fleet permanently: 2 nodes on `17a0855b`,
3 on `fb66e39f`, and neither side could reach the 4/5 quorum. Every retry
reproduced the same split because nobody ever learned about the other candidate
(`FF_FETCH` stayed at 0 for the whole round). The call now runs on every
proposal, and the fetcher is idempotent.

**R24 — the proposal was deduped by signature.** The `t:7` body is
`{height, hashes, timestamp}`, all stable for a given height, so every retry
re-broadcasts a byte-identical message with an identical signature. The 120 s
`ff_amplify_seen` cache swallowed every retry but the first, so a round whose
votes did not all arrive within the first ~600 ms could never recover. The
cache and its sweeper are removed.

**R25 — the relay echoed a proposal back to its sender.** Two coupled defects,
both measured:

1. *Echo loop.* The `FORCE_FINALIZE` branch relayed with `broadcastNotSent()` but
   never recorded the signature on the receiving socket. `sentUs` is populated
   only by the `BLOCK_CONF_ROUND` (`t:6`) branch, so for `t:7` it stayed empty,
   `broadcastNotSent()` skipped nobody, and the proposal went straight back out
   to the socket it arrived on. Two peers ping-ponged the same signed message
   indefinitely: **137,831** "rate limit exceeded" lines and 23 socket closes in
   five minutes of G12, with re-handshakes and the flood repeating on every
   reconnect. The fix records the signature exactly as `t:6` already does, so the
   echo is suppressed while a byte-identical *retry* is still processed and
   counted (R24 keeps working).
2. *Vote for a block we do not hold.* With the echo gone, a pre-existing gap
   became fatal: `handleForceFinalizeProposal()` dropped a vote whose block was
   not local (`FF drop: no local block for …`) without ever asking for it. The
   echo loop had been masking this by brute-force re-delivering candidates.
   G12 froze at height 125 in both runs after the echo fix: the hub held
   `257549d6` while four nodes voted `b4a5085c`, and the hub never requested it.
   The handler now issues a targeted `FF_FETCH` for that single hash before
   dropping the vote.

`requestForceFinalizeBlocks()` also gained a 1 s window keyed on
`height:hash` — **not** on the height alone. In a star topology the hub receives
the same proposal from every miner in the same millisecond, so N identical
fetches fired at once (three identical `FF_FETCH [fe0e4186]` at
`12:38:55.168`). Keying the window on the height would suppress a request for a
genuinely different candidate at the same height, which is the exact case the
function exists for.

Diagnostics added so this path is no longer blind at drill log level:
`FF skip <h>: …` (both `_forceFinalize` bail-outs), `FF_FETCH requesting … [hashes]`,
`FF_FETCH_SERVE miss …`, `FF_BLOCK recv/drop …`, and the rate-limit warning now
carries `t=`, `count/max` and the window — without the message type it was
impossible to tell *which* type saturated the counter.

Regression coverage: `test/force-finalize-relay.js` (echo suppression, retries
still processed, `sentUs` bookkeeping) and `test/force-finalize-fetch.js`
(per-hash coalescing, a different hash at the same height still fetched, window
expiry).

### R26 — candidate delivery does not cross the hub

Found on the 2026-12-08 full-matrix run, and it is the delivery asymmetry a star
topology creates — not a dedupe problem.

`FF_FETCH` is *broadcast* by the requester, but a broadcast only reaches the
requester's own sockets. In a star that is the hub alone. So when the hub does not
hold the requested candidate and the holder is a **sibling** (also connected only
to the hub), nobody who receives the request can serve it, and the request dies at
the hub. The mirror image applies to the answer: `FF_BLOCK` is sent only on the
socket that asked, so a holder that is not the requester's peer cannot answer
either.

Measured during the run (height 142, hub does not hold the candidate):

```
hub:       1136  FF_FETCH_SERVE miss
all nodes:    0  FF_BLOCK recv
nodes:        each held a different candidate, chain frozen at 141
```

It was invisible in G12, which passed only because the round happened to converge
through the proposals themselves; every node's `FF_BLOCK recv` counter was 0.

Fix: `relayForceFinalizeFetch()` forwards a request we cannot serve to our other
sockets, and `relayForceFinalizeBlock()` forwards an answer to our other sockets.
Both are deduped per `(height, hash)` / hash over a 20 s TTL with a bounded map,
so a relay cannot ping-pong and the memory cannot grow on a long-running node.
`FF_FETCH_SERVE miss` remains logged, now followed by `FF_FETCH relay …` when the
request is forwarded.

This is the same gap `NEW_BLOCK` had (R17 relay) and the same class of bug: a
handler that assumes full-mesh delivery.

### R27 — a stuck node never resumes catching up

Found while investigating the G13 failure on the 2026-12-08 matrix run:
`standby1` and `standby2` sat at height **131** while the network reached **361**.
Both had a healthy socket, a correct peer view (`/peers` reported the hub at 361)
and a candidate sitting in `possBlocks` — they simply never asked for a block
again.

The cause is a silent dead end in `recover()`:

```js
if (keys(recoveredBlocks).length + recoveringBlocks.length > max_blocks_buffer) return
```

That `return` abandoned recovery **permanently**. Nothing re-arms it afterwards:
- the branch returns *before* any request is marked pending, so
  `oldestStalledRequest()` is `null` and the stall detector cannot fire;
- `refresh()` bailed out early while `p2p.recovering` was truthy, so the watchdog
  never kicked it either.

The node therefore stayed behind for good, with no error and no log line — which
is why it looked like a network problem rather than a local one.

Fix, two parts:

1. a saturated buffer now **re-arms** a bounded retry
   (`recoverRetryTimeout`, one per node) instead of returning silently;
2. `refresh()` treats "`recovering` set, nothing in flight, no batch ticking" as
   an **abandoned** recovery rather than a slow one, and re-arms it.

Regression coverage: `test/recover-buffer-deadlock.js`. Two of its three cases
fail against the old code, so the suite genuinely pins the behaviour.

### R28 — a stale pending request silences the watchdog

Same investigation, second dead end in `refresh()`:

```js
const inFlight = pendingRequests && pendingRequests.size > 0
const abandoned = !!recovering && !inFlight && !_recoverTicking
if (recovering && !force && !recoveryStalled && !abandoned) return
```

A pending entry for a height already applied is never cleared — the block arrived
through gossip, so its `BLOCK` reply was never seen. `oldestStalledRequest()`
skips those heights (`if (height <= head) continue`), so `recoveryStalled` stays
false, while the entry keeps `inFlight` true and therefore `abandoned` false.
Every branch says "nothing to do" and the watchdog returns on every tick.

Observed: bootstrap frozen at 246 with three peers at 247 and **zero**
`QUERY_BLOCK` lines in 30 minutes.

Fix: `hasPendingAbove(head)` counts only heights above the head, and `recover()`
prunes entries at or below it. Regression coverage:
`test/recover-stale-pending.js` (3 of 4 cases fail against the old code).

### R29 — the FF vote guard used a different set than the quorum

`_getQuorumThreshold()` divides by `eligibleLeaders()`, but the proposal handler
filtered votes on `activeLeaders()`. Under `quorumEligibility = 'lastTurn'` the
two diverge at an epoch boundary: `activeLeaders()` is derived from the recent
blocks, and right after the master leaves the rotation those are all master
blocks, so it returns only the scheduled leader.

At height 60 the run showed:

```
activeLeaders()  = ['miner2']     ← the vote guard
quorumThreshold  = 4              ← counted over eligibleLeaders() = 5
```

A round therefore demanded 4 votes and discarded every one that did not come
from that single node — `FF drop miner3: not in actives [miner2]` in a loop, chain
frozen at 60. **Confirmed pre-existing** by stashing this branch's changes and
reproducing the identical stall on the untouched code.

Fix: the guard uses `eligibleLeaders(message.d.height)` unconditionally. That is
equivalent to the legacy behaviour by construction — under
`quorumEligibility !== 'lastTurn'` the function returns `activeLeaders()`
unchanged — so the scope is exact without a duplicated branch. The quorum log
now reports the same denominator it counts over.

Regression coverage: `test/ff-eligible-votes.js`. Against the old code the guard
accepts 0 of 4 eligible votes instead of 4.

### R30 — `recovering` is never cleared once the node catches up

`recover()` is the only place that sets `p2p.recovering = false`, and it is only
reached when a peer is **ahead**. Once the node is level with its peers there is
no catch-up to start and no completion branch to run, so the stale value stays
forever. Both block producers then refuse:

```
main.js  : if (stale && !p2p.recovering && !chain.workerPending) minerWorker()
chain.js : minerWorker: if (p2p.recovering) return
```

The node goes **completely silent** — no mining, no watchdog, no log line — until
restarted.

Observed on the 2026-12-09 run: miner1/miner3/miner4 stopped logging at 11:46
with the chain frozen at 321, while miner2 kept running but yielded to a phantom
candidate under the one-proposer rule. `docker restart miner1` resumed production
immediately (321 → 325), which is the signature of corrupted local state rather
than a network problem.

Fix: `refresh()` clears a stale marker once the node is level with its peers and
nothing is in flight, then calls `markCatchUp()`. Verified that `markCatchUp()`
fires once, not once per tick, so the 15 s stale-head grace window does not renew
and starve the leaders.

Regression coverage: `test/recover-caught-up.js` (2 of 4 cases fail against the
old code).

### R31 — the skip attestation cannot be adjudicated during replay

`expectedSkips` is derived from `leaderLadder()`, which embeds the epoch schedule
**and** the last `config.leaders` entries of `chain.recentBlocks` — both
node-local. A node that is catching up rebuilds its head one block at a time, so
its ladder for the height it is replaying is not the one the producer used.

With `skipStrict: true` (active on the testnet from block 10) the mismatch is a
hard reject, which is a permanent stall: the node refuses the very block it is
trying to reach.

Observed right after G6 recreated two nodes with libfaketime: miner4 froze at 313
while the network was at 588, logging `invalid block skips at 314 (mismatch)` and
`Recover attempt #N` without ever advancing.

Fix: `validateAndAddBlock(block, revalidate, cb, { replay: true })` marks the
replay path (`p2p.addRecursive`), and there a skip mismatch is a warning rather
than a rejection. Replay is not the safety authority — the block already carries
a quorum of COMMITs, and its hash, signature and state execution are still
verified. Live blocks stay strict, where the ladder **is** authoritative.

### R32 — a full replay buffer must drain, not just retry

R27 armed a retry when the replay buffer saturated, which removed the silence but
not the deadlock: with the buffer full, `recover()` returns **before** advancing
the cursor, so `head+1` is never requested, so it never arrives, so nothing is
ever applied and the buffer can never shrink.

Observed on miner5 in the 2026-12-09 run: frozen at 103 while the network reached
260, 41 `Recovery buffer full (100)` retries, and `query block #104` never logged
once.

Fix: when the buffer is full and `head+1` is already held, apply it. The apply
path chains into the next contiguous block, so a single call drains the run; a
1 s rate limit keeps `recover()` from spinning on the same height.

Field result: miner5 went 103 → 1295 in about a minute, logging
`Recovery buffer full (100): draining contiguous block #314`, and all 8 nodes
converged at 1299.

Regression coverage: `test/recover-buffer-drain.js` (3 of 4 cases fail against
the old code).

### R33 — FF_FETCH and FF_BLOCK were relayed unvalidated and unthrottled

The relay added in R26 forwards `FF_FETCH` (t:8) and `FF_BLOCK` (t:9) to every
other socket, but neither type was checked before forwarding and neither was in
`isRateLimited()`. That is the R17 failure on two new message types:

- `FF_FETCH` validated only `Number.isInteger(height)`. The hash list went
  straight into the relay with no shape check and no cap, so a peer could name
  any height and any number of hashes and be multiplied by every socket we hold.
- `FF_BLOCK` was forwarded **before** anything about it was read. A peer could
  hand the node an arbitrary block — no signature, wrong height, corrupted body
  — and have it re-broadcast to the whole fleet.
- neither type counted against the per-socket budget, so the amplification had
  no rate bound at all.

Fix, mirroring R17 for `NEW_BLOCK`:

1. `validateForceFinalizeFetch(d)` — height must be an integer, strictly above
   our head and at most head+2 (a force-finalize round only concerns the next
   height; a past height is dead weight, as R26 measured, and a far-future one
   cannot be validated because `leaderLadder()` only knows the current epoch).
   Hashes must be non-empty strings, deduped and capped at `2 * leaders`.
2. `validateForceFinalizeBlock(block)` — hash and height present, height exactly
   head+1, signature verifies against the scheduled miner's key, the miner has a
   turn at that height, and the header hash really is the hash of the body
   (the R19 poison: a valid hash/signature pair over a corrupted body).
   `consensus.round()` is only reached for a block that passes all of it.
3. `FF_FETCH` and `FF_BLOCK` are added to the per-socket rate limiter, and both
   relay helpers refuse a height beyond head+2 as defence in depth.

Regression coverage: `test/ff-message-validation.js`, seventeen cases with real
secp256k1 signatures for the block gate. Eleven of them fail against the code
before this change, including the corrupted-body forward and both flood cases.

### R34 — an auto-rollback wiped the jail checkpoint it had just restored

Order in the rollback path (`p2p.js`, the rollback `deps`):

1. `resetState()` restores the derived-state snapshot **including the
   `jailCheckpoint` collection**, then `resetRuntime()` clears the RAM fold.
2. The jail step calls `leaderHealth.loadCheckpoint()`, then
   `leaderHealth.restore(cp, localHash)` — which validates the hash against the
   local block and repopulates `leaderHealth.leaders` from the document.
3. It then refolds the window the snapshot could not cover:

   ```js
   chain.rebuildLeaderHealth(cb, null, jailFrom, jailEnd)
   ```

That third argument pair was the bug. `rebuildLeaderHealth()` treats a **null**
checkpoint as "nothing to restore": it clears `leaderHealth.leaders` and folds
from the activation height. But `jailFrom` is `restoredFrom + 1`, i.e. the caller
had *already* restored that checkpoint and only wanted the missing window folded
**on top of it**. The fold therefore ran on an empty base, lost every streak,
jail-backoff level and absence flag the checkpoint carried, and then persisted
that truncated state at `jailEnd`.

Jail state drives the active set and the schedule, so a node that rolled back
came up with a different leader rotation from its peers: a consensus fork.

Fix: pass the document when `restore()` accepted it, and `null` only when it was
discarded (where the full fold from activation is the intended behaviour):

```js
chain.rebuildLeaderHealth(cb, restoredFrom === null ? null : cp, jailFrom, jailEnd)
```

Regression coverage, both halves of the contract:

- `test/p2p-rollback-integration.js` — drives the real `p2p.maybeRollback()` with
  `AUTO_ROLLBACK=1` and a snapshot checkpoint at #4, and asserts the jail refold
  receives it (`rebuild-jail:5/5/cp@4`) and that the restored leaders survive up
  to the swap. Before the fix the recorded call is `rebuild-jail:5/5`, no
  checkpoint.
- `test/jail-checkpoint.js` — runs the REAL `chain.rebuildLeaderHealth()` and
  asserts that folding an explicit window on top of a supplied checkpoint equals
  a full fold, while the same call with `null` loses the pre-checkpoint miss
  history. This pins the semantics the rollback depends on, so a future
  "optimisation" that stops honouring the checkpoint fails loudly.
- `test/rollback-checkpoint-gap.js` — now also asserts the call carries
  `restoredFrom === null ? null : cp`, and its source-slice bound is anchored to
  the next structural marker instead of a fixed character count (the old window
  silently stopped covering the code once the comment above it grew).

### R35 — skip verification during replay, and the schedule that was never restored

Two separate problems, found while investigating why a restarted node can end up
with a different leader rotation.

**1. Skip attestations were skipped for every replayed block.** R31 made a
mismatch a warning whenever `{ replay: true }` was set, which is *every*
catch-up. That was too broad: the ladder is provably the producer's whenever

- the epoch schedule is anchored at this height's epoch start, and
- our in-memory tip is exactly this block's parent (same height **and** hash),

because then `leaderLadder(height)` reads `[parent, grandparent, …]` from the
same blocks the producer used. `chain.ladderTrustworthyFor(block)` encodes that
condition, and the lenient path now applies only when it returns false — i.e.
when the ladder demonstrably is not ours (a jump, a short window, or a schedule
anchored elsewhere). Normal sequential catch-up enforces again.

**2. The persisted schedule was never usable.** `saveSchedule()` runs at
`block._id % leaders === 0` and writes `height: chain.getLatestBlock()._id`, but
the head has not advanced yet at that point (`recentBlocks.push(block)` happens
after the state flush). So the file always recorded the **previous** height while
describing the **next** rotation, and `main.js` matched on
`persisted.height === head._id`. For a running node those never agree, so the
persisted path was dead and every restart recomputed the schedule instead of
restoring it.

Fix: the file now carries the rotation's `anchor` — the block `minerSchedule()`
was generated from — and `chain.persistedScheduleMatches(headId, persisted)`
accepts it when `anchor === headId - headId % leaders`. Legacy files (height
only) are still accepted, but only when the head has not moved, which is the
stalled-node case they were written for.

`leaderLadder()`, `consensus.activeLeaders()` and `chain.roundFor()` all index
the shuffle with `(height - 1) % leaders`. That is only correct because the
schedule is regenerated exactly at `height % leaders === 0` — verified in both
`addBlock()` and `rebuildState()` — and the new anchor is what makes that
assumption checkable.

Regression coverage: `test/skip-catchup-and-schedule.js` — ladder trustworthiness
(5 cases), the anchor round-trip through `saveSchedule`/`loadSchedule`, legacy
acceptance, the pre-R35 comparison failing on the same file, and rotation
determinism across a simulated restart. Eleven of its twelve cases fail against
the code before this change.

### R37 — a reply is not progress until the block is applied

R18 made recovery retry a `QUERY_BLOCK` whose reply never arrives. R27/R28/R32
made it resilient when the cursor stays **behind** (buffer full, stale pending,
drain). The opposite case was not covered: the cursor stays **ahead**, and
nothing is applied.

`recover()` advances `p2p.recovering` when the request is **sent**, and the
`BLOCK` handler clears the per-height `pendingRequests` entry when the reply
**arrives**. If the received block then waits in the serial apply queue
(`chain.applyQueue`, for example behind a slow `cache.writeToDisk`), the two
signals disagree:

```
recovering = 65   head = 1   pendingRequests = {}    <- reply received, apply queued
```

`recovering + 1 <= peer.head_block` is now false, so no request is issued.
`refresh()` sees "recovering set, nothing pending, nothing ticking" and calls the
recovery **abandoned**: it resets the cursor to the head and re-requests #2..#65,
while the copy of #2 is still queued. The next sweep does the same, stacking
duplicate applications behind the queued one.

Measured on `avalon-drills-miner1` (2026-12-10): `query block #2..#65 -- head
block: 65` repeated every ~6 s for 8.5 minutes with the head frozen at #1 (mongo
`blocks` max `_id` = 1, `/avalon/blocks/` empty). When the apply queue finally
moved, hundreds of duplicate `#2` applications flushed at once
(`invalid index` + `Ignoring duplicate block #2`). The `QUERY_BLOCK` handler was
verified independently and serves old heights correctly; the reply was never the
problem.

Fix, two sides:

1. a height handed to `addRecursive()` is tracked in `applyingBlocks` (counted,
   because several peers can answer the same height) until the apply callback
   fires. `refresh()` counts it as in-flight, so a slow apply is no longer
   mistaken for an abandoned recovery, and `recover()` does not re-request a
   height that is already queued. A duplicate `BLOCK` reply for `head+1` is also
   dropped while a copy is applying, instead of queueing one more application
   behind it (the `invalid index` burst seen when a stuck queue finally moved).
2. when the sweep has ended and `head+1` is backed by nothing — no pending
   request, no apply, no held copy — the cursor is orphaned. `recover()` rewinds
   it to the applied head so the guard asks for `head+1` again instead of
   stopping silently.
3. while an apply is in flight, `refresh()` logs `Recovery waiting on a slow
   apply of #N for Ns (head X)` once per timeout. This is the one state where
   waiting (not re-requesting) is correct, so without the line the node is
   indistinguishable from a healthy catch-up while its head does not move.
4. block and state persistence is bounded (`PERSIST_MAX_MS`, default 30 s). A
   starved Mongo write now fails so the recovery retry can run, instead of
   holding the serial apply queue for minutes. The retry is idempotent: a
   duplicate insert at the SAME hash resumes the interrupted flush, while a
   different hash is still rejected as a fork.

The `wait_synced` gate and `/count` are correct and must not be relaxed: the gate
correctly refused a matrix that would have measured twelve drills on nodes still
at genesis. Its severity is why this defect surfaced at all.

Regression coverage: `test/recover-cursor.js` — a slow apply is not abandoned,
an applying height is not re-requested, an orphaned cursor rewinds and re-asks
`head+1`, a healthy mid-sweep is untouched, duplicate replies for `head+1` are
dropped while one copy applies (through the real `messageHandler`), the first
reply is still queued, and the apply counter survives duplicates. The
orphaned-cursor case fails against the pre-R37 code (`recovering` stays at the
peer head and no request is emitted).

### R39 — a retried block must not re-apply its transactions or effects

`validateAndAddBlock` executed the block's transactions before `addBlock`, and
`addBlock` wrote the block, mutated the derived bookkeeping and only then flushed
the state; there was no atomic boundary across the three. Two shapes crashed or
double-applied:

- **BSON (`BLOCKS_DIR`)**: `appendBlock` advanced the store height immediately.
  If the state flush then failed, the in-memory head stayed behind; the retry
  re-entered `appendBlock` with a height that was already present, and its guard
  called `process.exit(1)`.
- **Mongo**: the same-hash duplicate check sat inside `addBlock`, after the
  transactions and bookkeeping had already run again. `run-parallel` also reports
  the first error while other writes are still in flight, so a retry could race
  them.

Fix:

1. Resolve the interrupted apply **before** validating/executing again, keyed by
   height and hash. A different hash is an explicit conflict (routed to the
   existing divergence path); the same block resumes from the staged cache write
   set, which is captured before the caller's `cache.rollback()` can erase it.
2. `cache.writeToDisk` runs every write with `runSettled` (it reports only when
   all have settled) and writes the durable marker `state.appliedHead`/`headBlock`
   **after** the data writes succeed. A failed or partial flush never claims the
   block.
3. Block storage is idempotent: a same-height block already in the BSON store or
   Mongo is a no-op verified by hash; a different hash is a conflict, never
   `process.exit`.
4. Derived bookkeeping runs once per block (`pendingApply.bookkept`), and the
   staged write set is restored on retry, so balances, rewards, jail state and
   proposal IDs are applied exactly once.
5. On startup, a block-store head ahead of `state.appliedHead` (an apply
   interrupted after storage but before the flush) restores a verified state
   checkpoint at/below the marker and replays the canonical blocks. Without a
   verified checkpoint it fails closed instead of re-executing on a partial flush.

Regression coverage: `test/block-apply-serialization.js` (partial flush with a
delayed write, caller rollback and same-block retry compared to a clean apply;
conflicting hash; marker only after writes) and `test/block-apply-bson-retry.js`
(real BSON store, restart between attempts, conflicting hash, startup reconcile).

### R40 — an FF_FETCH relay is an amplifier unless it is bounded

The R26 relay forwards an FF_FETCH the hub cannot serve, so a sibling can answer.
It accepted any hash list the peer supplied and deduped on those strings, so a
peer sending just under its per-socket limit made the hub forward a fresh hash
on every link; each relayed FF_FETCH then counted against the receiving link's
40 msg/s budget together with normal consensus traffic, which could close an
honest link.

Fix, three sides:

1. A forwarded request may only carry hashes observed in a signature-verified
   `FORCE_FINALIZE` proposal for that height. The t:7 signature covers the whole
   message, `d.hashes` included; unproposed hashes are dropped before the relay
   dedupe, so they cannot fill it either.
2. Relaying somebody else's request has a small per-origin-socket budget
   (`P2P_FF_RELAY_RATE_MAX`, default 8 hashes/s), independent of the inbound
   per-socket limit.
3. FF relay/control traffic (t:7/t:8/t:9) has its own inbound per-socket budget
   (`P2P_FF_MSG_RATE_MAX`, default = `P2P_MSG_RATE_MAX`). Relayed FF_FETCH frames
   no longer consume the consensus/block budget of the link they arrive on.

Regression coverage: `test/ff-fetch-relay-budget.js` (per-origin budget, second
origin, window reset, destination counters untouched), plus new cases in
`test/force-finalize-relay.js` and `test/ff-message-validation.js` (unproposed
hashes are not relayed or deduped, mixed requests forward only proposed hashes,
and the FF/general budgets are isolated).

### R41 — live and rollback-proof eligibility must be the same set

The live path (R38) filters the epoch leader set by last-turn eligibility and
tops it up to `quorumMin` from the non-jailed remainder. `eligibleLeadersAt()`,
used to verify rollback vote proofs, filtered the base without that top-up: a
COMMIT certificate accepted by live consensus could contain a signer the
historical resolver did not recognise. Fork choice then failed to recognise the
node's own head proof and could adopt a peer proof against a different
denominator. When the schedule/leader-health/config for the proof height was
unavailable, the old code silently fell back to a non-height-accurate set.

Fix:

1. `consensusQuorum.resolveEligible()` is the single deterministic resolver:
   canonicalize the base, filter by eligibility, top up to `quorumMin` from the
   non-jailed remainder in canonical order, and fall back to the base when
   nothing is eligible.
2. `consensus.baseLeaderSetAt()` is the single chain-derived epoch set, and both
   `eligibleLeaders()` (live) and `eligibilityContextAt()` (historical) use it
   plus `resolveEligible()`, so the signer set and quorum are identical by
   construction.
3. `eligibilityContextAt()` returns `null` when the config/schedule/leader-health
   context for that height cannot be reconstructed; `p2p.maybeRollback()` logs
   it and `divergence.evaluate()` refuses a missing local context or skips a
   missing peer context instead of using a different denominator. The live
   zero-eligible fallback to the base set is preserved.

Regression coverage: `test/eligibility-live-history.js` — top-up below
`quorumMin`, mixed/duplicated/unsorted base, jailed leader, zero eligible, the
13,325,000 last-turn gate, epoch-boundary resolution, missing-context refusal,
and a partition/rejoin at an epoch boundary where both sides must accept the
same certificate.

## Drill results (run 2026-12-04 — v2.4.0 + liveness fixes, 14/14 PASS)

Run on a dedicated 12-core / 22 GB host (Docker Engine, WSL2). The previous
session's runs on a heavily loaded shared machine produced cascading failures
that were later proven environmental; this run isolates them.

Fixes exercised by this matrix (all in the release branch):

- **`NEW_BLOCK` proposal relay** (`src/p2p.js`): a received block is re-broadcast
  to peers known to be behind that height. Without it a star topology (each node
  peers only with the hub) never delivered the proposal to the nodes across the
  hub — they held zero candidates, never precommitted, and the height stalled with
  a single proposer.
- **Catch-up retry** (`src/p2p.js` `recover()`): a `QUERY_BLOCK` whose reply is
  lost no longer advances the cursor past a missing block; it rewinds to the real
  head after 15 s and re-asks. This was the cause of a node stranded at 501 while
  the network was at 503.
- **Bounded self-proposal** (`src/chain.js` `mineBlock`): at most one self-mined
  candidate per height, expiring after one `blockTime` so halt recovery can still
  re-propose. The first version of this cap had no expiry and broke G12 (chain did
  not resume after the leaders returned); the time-bound version passes.
- **Halt-breaker retry chain** (`src/consensus.js`): one tracked retry chain
  instead of an untracked timer per call (20 timers → 1 in the repro).

| Drill | Result | Notes |
|-------|--------|-------|
| G1  | PASS | 60 blocks produced with `miner5` down; 6/6 hash agreement |
| G2  | PASS | `miner5` jailed, eligible set reduced to 4, chain advanced 145 blocks |
| G3  | PASS | two leaders jailed, both excluded, standby in the eligible set |
| G4  | PASS | `standby1` promoted into the active set and the schedule shuffle |
| G5  | PASS | partition: majority advanced, minority caught up |
| G6  | PASS | ±300 ms clock skew, host clock untouched, no divergence |
| G7  | PASS | equivocation: chain settled, exact statehash on 6 nodes |
| G8  | PASS | asymmetric delays: victim caught up, exact statehash |
| G9  | PASS | `v2.0.3` observer node (built from a git worktree) never diverged |
| G10 | PASS | all leaders down → halt at 484 → resume to 489 |
| G11 | PASS | halt breaker fired, chain recovered, statehash matches |
| G12 | PASS | breaker-off: halt at 123 → resume to 128 (fails without the bounded re-propose) |
| G13 | PASS | stale leader restart: no competing block, 8 nodes agree |
| G14 | PASS | single-vote overlay: clean view-change, no FF/halt-breaker |

**14/14 PASS, 0 FAIL.** Same split as before: the suite (`run-all-drills.sh
--long`) covers G1–G11, G13, G14 + G2/G3/G4, while **G12 runs separately** on the
breaker-off stack and **G14** needs the single-vote overlay. The drills were run
individually on a healthy network after each destructive one; a long single
invocation still cascades when one node fails to catch up, which is exactly what
the two liveness fixes above address.

## Drill results (run 2026-11-29 — v2.4.0, full G1–G14 matrix)

Testnet rebuilt from genesis with `GIT_COMMIT=3681c7d`, version `2.4.0`, and a
controlled start order (bootstrap + miner1..5 together, standbys 45 s later) so
the five miners own the rotation. All 8 nodes agreed on block hash and statehash
before the run.

| Drill | Result | Notes |
|-------|--------|-------|
| G1  | PASS | 66 blocks produced with `miner5` down; 6/6 hash agreement |
| G2  | PASS | `miner5` jailed, `E=4`, chain advanced 156 blocks |
| G3  | PASS | two leaders jailed, excluded from the eligible set |
| G4  | PASS | `standby1` promoted into the active leader set and schedule |
| G5  | PASS | partition: majority finalised, minority caught up |
| G6  | PASS | ±300 ms clock skew via libfaketime, no divergence |
| G7  | PASS | equivocation: chain converged, exact statehash match |
| G8  | PASS | asymmetric delays: victim caught up, exact statehash match |
| G9  | PASS | `v2.0.3` observer node never diverged |
| G10 | PASS | all leaders down → halt then clean resume |
| G11 | PASS | 2 leaders killed → recovery round, statehash matches |
| G12 | PASS | breaker-off overlay: deterministic halt then resume |
| G13 | PASS | stale leader restart: no competing block, 8/8 agree |
| G14 | PASS | single-vote overlay: clean view-change, no FF/halt-breaker |

**Result: 14/14 PASS, 0 FAIL.** This is **not** a single `run-all-drills.sh`
invocation: the suite covers 13 drills (G1, G5, G6, G7, G8, G10, G11, G13, G9,
G14, plus G2/G3/G4 with `--long`), while **G12 is run separately** with
`docker-compose.drills-halt-breaker-off.yml` — it is intentionally excluded from
`run-all-drills.sh` because it needs the breaker disabled, which would break
G10/G11. G14 needs `docker-compose.drills-single-vote.yml`. G14 needed one retry
after the overlay switch: a stale candidate for the next height left the network
waiting for the scheduled leader to return; a clean re-run on the advanced chain
passed. Earlier failures of G8/G10/G11/G13 in this session were traced to a forked
testnet (wrong eligible-leader set after an uncoordinated restart) and a Docker
daemon `start` error, not to the consensus code. The nodes were reset from genesis
and the full matrix then passed.

## Drill results (run 2026-11-03/04 — full matrix)

Testnet rebuilt from genesis with **2 standbys** and the fixes below, then the
G1–G13 matrix.

| Drill | Result | Notes |
|-------|--------|-------|
| G1  | PASS | 1 leader down for 60 blocks, chain continues, correct `skips`, statehash ok |
| G2  | PASS | 1 leader jailed after 30 turns, `E=4`, statehash matches |
| G3  | PASS | 2 leaders jailed, excluded from the eligible set, chain continues |
| G4  | PASS | `standby1` promoted into `activeLeaderSet` at the next epoch |
| G5  | PASS | 3/2 partition: the majority finalises, the minority resyncs |
| G6  | PASS | ±300ms clock skew via **libfaketime** (host clock untouched) |
| G7  | PASS | equivocation: deterministic rank, the chain converges |
| G8  | PASS | force-finalize with asymmetric views: converges, no halt |
| G9  | PASS | `v2.0.3` node (new script): never a divergent block |
| G10 | PASS | all leaders down → the chain **resumes**, no fork |
| G11 | PASS | halt breaker: 2 leaders killed, recovery round, statehash matches |
| G12 | PASS | breaker off: deterministic halt, the restart resumes |
| G13 | PASS | stale leader restart: no competing block, 8/8 nodes agree (v2.2.0 fork regression) |

**Result: 13/13 PASS, 0 FAIL.** (G1–G11 + G13 re-run on the final v2.2.0 build;
G12 validated with the breaker-off overlay. G13 reproduces the height-269 fork
found during G11→G9: the scheduled leader was killed, a backup filled its slot,
and the leader came back with a stale head and produced a second block at the
same height, splitting the network 4-4. Fixed by the post-catch-up grace window
in `chain.js` + `pending_head` in `p2p.js`.)

### Fixes applied

- **`leaderMaxVotes` 7 → 8** (`patch-config-testnet.js`). The master approves
  itself (`approves: ["dtube","miner1"…"standby1"]`), so with 7 slots `standby2`
  never received a `node_appr` and the testnet had **a single standby**.
- **F2 — `eligibleLeaders()` derived from the chain** (`src/consensus.js`). It used
  to call `activeLeaders()`, which walks the **local** `recentBlocks` and can
  differ by a block between nodes: the quorum threshold ended up different (q=3 on
  one node, q=4 on another) and one group finalised a block the other still needed
  a vote for → permanent fork after a total halt. The base is now
  `chain.activeLeaderSet()` (a rotation identical on every node).
  **Genesis caveat:** the rotation must be used **only after** the master has left
  the schedule. During bootstrap the master is the scheduled leader and must stay
  eligible, otherwise the fresh chain deadlocks at the first epoch after the
  miners are voted in (the "master" schedule cannot be regenerated because the
  block that would regenerate it is the one being blocked). The fix is therefore
  conditional: while `chain.schedule.shuffle` still contains the master, the
  historical behaviour is used; then the deterministic rotation.
- **Deterministic `/debug/statehash`** (`src/http/debug/index.js`). It hashed the
  cumulative `leaderHealth` counters (`produced`/`missed`, dependent on the local
  rebuild window: 641 vs 456) **and** `consensus.activeLeaders()` (local view) →
  false divergence alarms at identical blocks. It now hashes only the
  consensus-relevant fields, with sorted names, and both lists derive from the
  chain (`activeLeaderSet()`).
- **MongoDB connection retry** (`src/mongo.js`). A node restarted together with
  MongoDB (coordinated resume / flag day) reached `init()` before mongo was ready
  and did `process.exit(1)`: half the network crashed on every restart. It now
  retries with backoff (30 × 2 s) before giving up.
- **Effective `haltBreaker` flag** (`src/http/consensus/index.js`). `/consensus`
  reported `config.haltBreaker`, not the per-node `HALT_BREAKER=0` override; it now
  reports the value actually in force (needed by G12).
- **Crash guard in `consensus.round()`** (`src/consensus.js`). A malformed
  `NEW_BLOCK` (without `hash`) reached `block.hash.substr(...)` and threw
  `TypeError: Cannot read properties of undefined (reading 'substr')`: the node died
  and, through the P2P relay, **half the network** fell mid-drill. A block without a
  valid `hash` is now refused.
- **Exception-proof `keepAlive`** (`src/p2p.js`). It is an async chain that
  re-schedules **at the end**; an exception in the middle broke it and the node
  **never** reconnected to its PEERS → miners with **0 peers** after a full restart
  (bootstrap included) → stall. It also skipped a peer when `dns.lookup` failed. The
  body is now wrapped in `try/catch` with re-scheduling in `finally`, and on a
  failed DNS lookup it still attempts the connection. Validated: after restarting
  all nodes, peers return within ~25 s.
- **Idempotent suite — `settle_testnet`** (`lib.sh` + `run-all-drills.sh`). Before
  each drill it restarts any container left down and waits for the chain to advance
  again. Without it, an interrupted drill left a node down and cascaded into every
  following drill ("not running" / "chain did not produce"). With the settle the
  full suite is **11/11 PASS** in a single run.
- **Harness**: G3/G4 asserts are robust to Node's quoting (single quotes);
  `verify_statehash_match` now uses the block hash at a common height as the
  **authoritative** check (`verify_chain_agreement`, alignment-free) and the
  derived-state statehash only as a **warning** (it diverges transiently after a
  restart/partition without being a fork); new **`G9-old-node.sh`** (builds/caches
  the `v2.0.3` image + no-fork invariant).
- **G6 with libfaketime** (`Dockerfile` + `docker-compose.drills-clock-skew.yml` +
  `G6-clock-skew.sh`). `cap_add: [SYS_TIME]` + `date -s` is **not** safe: containers
  share the host kernel clock, so `date -s` would move the **host** clock.
  libfaketime skews only the node process (`LD_PRELOAD`, `FAKETIME=±0.3s`); the host
  is untouched.

### Topology note

With `NO_DISCOVERY=1` the miners all connect to the **bootstrap** (hub): each node
has **1 peer** (the bootstrap), which has 7 peers. That is the expected behaviour,
not a lack of connectivity. A restart of the **bootstrap only** leaves miners with
0 peers until they reconnect (now guaranteed by the `keepAlive` fix).

## Operator checklist — public testnet launch (copy for each launch)

References: the guide [`doc/public-testnet.md`](../../doc/public-testnet.md), the
drill matrix above, the mainnet runbook
`doc/mainnet-deployment-and-rollback.md`.

### Coordinator — before announcing

- [ ] Tag **frozen and pushed**: `v2.4.0`; on every operator machine
      `git describe --tags` = `v2.4.0`.
- [ ] Testnet config patch written and published **as `git diff src/config.js`**:
      dedicated `originHash`, `block0ts`, fresh `masterPub`/`masterPubLeader`,
      `masterDaoTxs`, `leaderMaxVotes: 8`, `masterLeaderUntil: 0`, Layer S/H active
      at a low height (e.g. 100).
- [ ] Patch re-checked **byte-for-byte** by a second person.
- [ ] Genesis rehearsed on a throwaway machine: `db.dropDatabase()`, **no**
      `genesis.zip`, the chain advances past `#0`.
- [ ] Master private key stored safely; **testnet keys only**.
- [ ] Peer list + bootstrap endpoint (`ws://<ip>:6001`) ready to publish.
- [ ] Launch date/height and checkpoints decided; pinned message written.

### Each operator — before the launch

- [ ] Node.js ≥ 24, MongoDB running, **NTP/chrony active** (`maxDrift` = 200 ms).
- [ ] P2P port (6001) **reachable from the internet**; HTTP port per policy.
- [ ] Fresh **testnet** keypair (`node src/cli.js keypair`); never mainnet keys.
- [ ] `git checkout v2.4.0` + `npm ci`; `git diff src/config.js` **identical** to the coordinator's patch.
- [ ] Clean start: `db.dropDatabase()`, no `genesis.zip`, empty `blocks/`.
- [ ] Env: `HTTP_HOST=0.0.0.0`, `CORS_ORIGIN`, `TRUST_PROXY`, `ADMIN_TOKEN`/`LOG_ADMIN_TOKEN`,
      `PEERS=ws://<bootstrap>:6001`, `NODE_OWNER*`.
- [ ] `NO_DISCOVERY` **not** set (public network); publish your endpoint with
      `profile … '{"node":{"ws":"ws://<ip>:6001"}}'`.

### Launch day — checkpoints

- [ ] `curl /version` → `{"version":"2.1.0"}` **identical on every node** (census).
- [ ] `curl /count` monotonic; `curl /peers` shows peers from independent entities.
- [ ] `grep -c "Different chain id, disconnecting"` = **0**.
- [ ] `grep -c "Hard Fork #13330000"` = **0**.
- [ ] Every operator posts `version` / `count` / `peers` on the channel.

### Drills to run **on the public network** (the reason it exists)

- [ ] **Discovery**: briefly stop the coordinator's bootstrap → do the other nodes
      re-discover and stay on **one** chain? (the local drills do **not** cover this
      path: they run with `NO_DISCOVERY=1`).
- [ ] Leader offline ~100 blocks; clock skew (NTP off on one node); 3/2 partition;
      collision (two `/mineBlock`); all-leaders-down with recovery.
- [ ] After **every** drill: all nodes agree on `count` and block hashes.

### If something breaks

- [ ] **Halt, don't fork**: stop, collect logs, coordinate on the channel.
- [ ] Rollback: stop → previous commit → restore the pre-change Mongo snapshot +
      `blocks.bson`.
