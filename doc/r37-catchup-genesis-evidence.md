# R37 — evidence: catch-up stalled at genesis (2026-12-10 drill run)

This file records the measurements and log excerpts behind **R37** ("a reply is
not progress until the block is applied"). It is a data appendix to
`docker/testnet/README-drills.md`; the fix itself is documented there.

Branch `new_net`, code tip `c449e77` plus the uncommitted R36 change. The stack
was the drill stack `avalon-drills` (8 Avalon nodes + MongoDB), kept running
after the run as evidence.

## 1. Environment

| Item | Value |
| --- | --- |
| Host | 48 vCPU, 125 GiB RAM, Linux |
| Load average at collection | `12.95, 20.29, 25.83` (during the incident: `22.78, 27.91, 29.16`) |
| Mongo CPU (snapshot) | `mongodb2`: 66.17% — the only busy container |
| Avalon containers | 0.03–4.86% CPU, ~70 MiB RSS each |
| Block store | `BLOCKS_DIR` unset on every node → blocks live **only in Mongo**, served by `findOne({_id})` |
| P2P | `PEERS=ws://bootstrap:6001`, `NO_DISCOVERY=1`, `P2P_MSG_RATE_MAX=1000` |
| Release | `2.4.0` |

Startup was already very slow under this load (the `setup` container + 1000
warmup accounts + votes). Container start vs first `Listening websocket`:

| Node | Container started | Node listening | Delta |
| --- | --- | --- | --- |
| bootstrap | 17:40:42 | 17:42:09.358 | ~1m27s |
| standby1 | 17:42:46 | 18:02:49.040 | ~20m03s |
| miner4 | 17:42:34 | 18:03:12.539 | ~20m38s |
| miner3 | 17:41:12 | 18:03:39.357 | ~22m27s |
| miner5 (first run) | (before restart) | 18:04:09.658 | — |
| miner1 | 17:41:32 | 18:05:10.042 | ~23m38s |
| standby2 | 17:41:54 | 18:06:37.640 | ~24m43s |
| miner2 | 17:42:31 | 18:07:34.322 | ~25m03s |

## 2. Symptom — every fresh node stalls after block #1

Each node applies `#1` immediately, then re-requests `#2..#65` in a burst every
~6 s for **6–8.6 minutes**, with the head frozen at `#1`:

```
18:05:11.545  query block #1  -- head block: 65
18:05:11.555  Block validated & executed in 1ms   <- #1 applied
18:05:11.575  2 mongo queries executed in 10ms
18:05:11.626  query block #2  -- head block: 65
...
18:05:16.696  query block #65 -- head block: 65
18:05:17.546  Catching up with network, head block: 65
18:05:17.546  query block #2  -- head block: 65
...
```

Then, 6–8.6 minutes after `#1`, `#2` is applied in one shot and every duplicate
reply that had accumulated flushes at once:

```
18:13:50.353  Block validated & executed in 0ms   <- #2 finally applied
18:13:50.362  2 mongo queries executed in 3ms
18:13:50.364  skip attestation not verifiable while replaying #2 (absent) ... proceeding
18:13:50.365  invalid index
18:13:50.366  Ignoring duplicate block #2 (already applied)
18:13:50.367  invalid index
18:13:50.367  Ignoring duplicate block #2 (already applied)
... (85 times on miner1)
```

### Per-node timeline and counters

`#1 apply` and `#2 apply` are the first and second `Block validated & executed`
lines. `sweeps` = `query block #2 --` occurrences (one per restart of the
whole range). `queries` = total `query block` lines. `dup2` = duplicate `#2`
applications at unblock.

| Node | #1 applied | #2 applied | Stall | sweeps | queries | invalid index | dup #2 | buffer full |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| standby1 | 18:02:50.554 | 18:08:53.017 | 6m02.5s | 61 | 3 884 | 60 | 60 | 0 |
| miner4 | 18:03:14.053 | 18:09:45.740 | 6m31.7s | 65 | 4 148 | 65 | 64 | 1 |
| miner3 | 18:03:40.871 | 18:10:46.287 | 7m05.4s | 70 | 4 487 | 69 | 69 | 0 |
| miner5 | 18:04:17.980 | 18:12:40.854 | 8m22.9s | 83 | 5 704 | 82 | 82 | 0 |
| miner1 | 18:05:11.555 | 18:13:50.353 | 8m38.8s | 86 | 5 489 | 85 | 85 | 0 |
| standby2 | 18:06:39.153 | 18:14:25.539 | 7m46.4s | 77 | 5 008 | 77 | 76 | 1 |
| miner2 | 18:07:35.834 | 18:15:03.788 | 7m28.0s | 74 | 4 812 | 73 | 73 | 0 |

Total: roughly **35 000 `QUERY_BLOCK` frames** and **~500 duplicate `#2`
applications** produced by seven nodes, all of which could have been avoided.

`miner4` and `standby2` hit the replay buffer cap during the stall, which proves
that out-of-order replies (`#3..#65`) *were* arriving and being stored while the
apply of `#2` had not started:

```
18:09:24.761  Recovery buffer full (100), retrying shortly   <- miner4
18:09:24.781  Recovery buffer full (100), retrying shortly   <- standby2
```

Mongo, after the run, is consistent on every DB (sampled at head 1035):

```
avalon           blocks=1037 min=0 max=1036 headBlock=1035
avalon_miner1    blocks=1037 min=0 max=1036 headBlock=1035
... (same for miner2..5, standby1, standby2)
```

## 3. What was ruled out

1. **The `QUERY_BLOCK` handler answers.** A direct P2P client against the live
   bootstrap asked for old heights and got them immediately:

   ```
   -> {t:2,d:2}    <- {t:3,d:{_id:2, ...}}
   -> {t:2,d:60}   <- {t:3,d:{_id:60, ...}}
   ```

   Every DB holds `0..max` with no gaps, so `findOne({_id})` cannot miss.

2. **Rate limiting / socket churn.** `P2P_MSG_RATE_MAX=1000`; there are no
   `P2P message rate limit exceeded`, `did not answer status probes` or
   `Lost all peers` lines in the window.

3. **`/count` and `wait_synced`.** `/count` correctly reported the applied head
   (`{"count":1}` while at genesis); the gate correctly refused a matrix that
   would have measured drills on genesis nodes.

4. **A lost reply.** `oldestStalledRequest()` logs `Recovery stalled at block #N`
   after 15 s without a reply. During the genesis stall there is **no** such
   line; the only ones appear much later (`#721` at 18:54). So `#2`'s pending
   marker was being *cleared* — the reply was arriving, and the block was not
   being applied.

## 4. Mechanism

- `recover()` advances `p2p.recovering` when a request is **sent**
  (`src/p2p.js`, the `recovering = next` assignment).
- The `BLOCK` handler clears the per-height `pendingRequests` entry when the
  reply **arrives**, then calls `addRecursive()` for `head+1`.
- `addRecursive()` → `chain.validateAndAddBlock()` → `chain.applyQueue`, a
  **strictly serial** queue. The `Block validated & executed` line for `#2` is
  emitted only at the unblock time, i.e. the queued task did not run before
  then. Once it ran it took 0 ms and its writes 3 ms.
- With the cursor at the peer head (`65`) and the local head at `1`, the guard
  `recovering + 1 <= peer.head_block` is false: no request is issued.
- `refresh()` computes `abandoned = recovering && !hasPendingAbove(head) &&
  !_recoverTicking` — true here, because the reply cleared pending — and
  re-arms recovery every ~1 s tick by resetting `recovering = head` and
  re-requesting `#2..#65`. Each sweep adds one more duplicate `#2` application
  behind the one already queued.

Open point: the exact task occupying `applyQueue` before `#2` could not be
identified from the logs (only `validateAndAddBlock` uses that queue; the other
callers are two consensus paths, and no consensus log line appears in the
window). What is observable is that the queue did not run `#2`'s validation for
6–8.6 minutes under load 22–29 with mongod at 66% CPU, and that the delay is
**per node and staggered**, not a single global unblock. R37 removes the
pathological consequence (runaway re-request + duplicate pile-up) regardless of
why the apply was slow; a genuinely slow persist still resolves and the node
then continues.

## 5. Fix validated live on miner5

miner5 was restarted at `19:05:54` with the R37 source bind-mounted. New-run
window (`19:xx`):

| Metric | Value |
| --- | --- |
| `query block` lines | 385 |
| blocks applied | 444 |
| head progress | ~451 → 1 085 |
| `Catching up` lines | 7 (one per real stalled gap, each advancing the head) |
| `outran the applied head` | 0 |
| `Recovery buffer full` | 0 |
| duplicate-`#2` flood | none |
| `waiting on a slow apply` | 0 (no apply stalled on this run) |

Queries now advance (`#604`, `#605`, … `#988`) instead of repeating
`#2..#65`; the head moves steadily with no duplicate application burst.

Residual fixes landed with R37 after this measurement:

- a duplicate `BLOCK` reply for `head+1` is dropped while a copy is already
  applying (this is what produced the `invalid index` burst at unblock);
- `recoveredBlocks` is initialised (and reset) as an object, not an array;
- the `QUERY_BLOCK` disk path logs a read failure instead of dropping it
  silently;
- `refresh()` logs `Recovery waiting on a slow apply of #N for Ns (head X)` once
  per `RECOVER_BLOCK_TIMEOUT`, so a queued apply is visible;
- block/state persistence is bounded with `maxTimeMS` (`PERSIST_MAX_MS`, default
  30 s): a starved Mongo write fails and the recovery retry runs instead of
  holding the serial apply queue. The retry resumes a same-hash E11000 (the
  block was persisted but the flush was interrupted) and rejects a different
  hash. `test/block-apply-serialization.js` covers both cases.

A warm restart of a single miner over the same blocks shows the apply path is
clean when the host is not in the cold-start storm: `submit -> start ->
isValidNewBlock -> executed -> persist -> writeToDisk -> done` in 2–4 ms per
block, and startup loaders take ~20 ms. The multi-minute gaps only appear with
all eight nodes and the setup container starting at once (load ~21, Docker `up`
15 min), which is why the `wait_synced` gate cannot be met in that window.

## 6. Regression coverage and checks

- `test/recover-cursor.js` — 8 cases: slow apply is not abandoned, an applying
  height is not re-requested, orphaned cursor rewinds and re-asks `head+1`, a
  healthy mid-sweep is untouched, a stalled apply is surfaced without
  re-requesting, duplicate `BLOCK` replies for `head+1` are dropped through the
  real `messageHandler`, the first reply is still queued, and the apply counter
  survives duplicates. The orphaned-cursor case fails on the pre-R37 code
  (`recovering` stays at 65; no request emitted).
- `npm test` → **54/54** suites pass.
- `npm run lint` → **0 errors** (833 pre-existing warnings).

## 7. Drill re-run attempt (2026-12-10, after the fix)

**Unit tests (100%):** `npm test` → 54/54 suites; `npm run lint` → 0 errors.

**Full reset from clean (`reset-and-run.sh`):**

| Phase | Measured |
| --- | --- |
| `docker compose down -v` | **9m13s** (vs 6m27s in the earlier measurement) |
| `up` → `mongodb healthy` | 13m |
| setup container (genesis + 1000 warmup accounts + votes) | 3m33s |
| `wait_synced` | **FATAL after 480s** (all miners still at `#1`) |
| convergence actually reached | a few minutes later: all 8 nodes at `#126` |
| warm-stack gate (`SKIP_RESET=1 RESET_ONLY=1`) | PASS: 8/8 within 3 of `#133`, eligible=5 |

**Matrix on the warm stack:** G1 **PASS** — 80 blocks produced while
`miner5` was down, statehash/hash agree on 6 nodes.

The matrix was then stopped because of a real bug in the option-1 change:

- `rebuild_between` calls `RESET_ONLY=1 bash reset-and-run.sh`, but a
  `SKIP_RESET=1` set by the outer invocation (the documented way to reuse a
  warm stack for the first drill) is inherited by that child, and `main()` only
  resets when `SKIP_RESET != 1`. Every rebuild was therefore a no-op.
- Fixed: `rebuild_between` runs the child with `SKIP_RESET=0`, and
  `reset-and-run.sh` always resets when `RESET_ONLY=1`, regardless of
  `SKIP_RESET`.

The suite could not be taken to 100% in this environment: each option-1 rebuild
pays the full reset **plus** a convergence that already exceeds the 480 s
`wait_synced` budget on a host at load ~21 (the gate is intentionally not
relaxed). The code changes are validated by the unit suites and by the G1 drill;
the remaining drills are blocked on the environment, not on an assertion.

## 8. Operational state

- The 8 drill nodes + MongoDB are still running as evidence; `docker stop` on
  this daemon is slow under the current load.
- `RESET_ONLY=1 reset-and-run.sh` measures `down -v` at ~6m27s under load 14–19;
  the drill option-1 change pays that cost once per jailing drill.
- No commit was created for R37; the working tree also contains the uncommitted
  R36 change and the drill option-1 changes, which are untouched.
