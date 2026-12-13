# Consensus Hardening — One Quorum Function + Vote Ledger (design draft)

**Status:** draft for review — no behaviour change shipped
**Complements:** `doc/consensus-offline-leaders-plan.en.md` (Layer S / Layer H)
**Touches:** `src/consensus.js`, `src/consensusQuorum.js` (new), `src/p2p.js`, `test/quorum-lock.js` (new)
**Non-goals:** ABCI, block format, key format, transaction types, rewards, new rounds/views,
replacement of the DPoS leader election. This is ~150 lines of rules, not a re-platform.

---

## 0. Why this and not CometBFT

The chain halted at **13,320,067** with 2 of 5 leaders down. That is not a defect of the
bespoke protocol; it is the liveness bound of any BFT protocol. CometBFT with the same 5
validators needs >2/3 of voting power to commit: 2/5 offline = 40% > 1/3 = **no commit,
forever**. A library would not have un-halted this chain.

What *is* defective is narrower and worth fixing on its own terms:

1. two different quorum formulas in the same file;
2. a vote is gossip, not evidence — nobody can *prove* a quorum to anybody else;
3. nothing forbids a node from voting for two competing blocks at the same height;
4. the eligible set (and therefore the quorum denominator) is derived from each node's
   local view, so two nodes can compute different quorums for the same height.

Points 3 and 4 are the fork vectors. They are cheaper to fix than to re-platform, and the
fix is what makes the protocol *auditable*: after it, safety is one invariant plus one
inequality, which fits on a page and can be property-tested.

---

## 1. What the code does today (verified)

### 1.1 Two quorum formulas

| Site | Formula | n=3 | n=4 | n=5 | n=6 | n=10 |
|---|---|---|---|---|---|---|
| `consensus.js:79` (`tryNextStep`, normal path) | `floor(2n/3)+1` | 3 | 3 | 4 | 5 | 7 |
| `consensus.js:413` (`_getQuorumThreshold`, force-finalize) | `min(ceil(leaders·2/3), max(ceil(2n/3), 3))` with `leaders=5` | 3 | 3 | 4 | **4** | **4** |

They agree at n = 3, 4, 5 — which is exactly why the divergence has never been seen. It
becomes live the moment the eligible set can exceed `config.leaders`, i.e. **the moment
Layer H (standby promotion) lands**. At n = 6 the old formula returns 4/6 = exactly 2/3,
a quorum that does not strictly intersect itself. `test/quorum-lock.js` asserts both the
current equivalence and the divergence.

### 1.2 Votes cannot be verified as a quorum

`endRound` (`consensus.js:274`) broadcasts `{t:6, d:{r, b:{hash}, ts}}`. Receivers count
`message.s.n` into `possBlock[r]` (`remoteRoundConfirm`, L290) and never receive the other
signers' signatures. Consequences:

* a node cannot prove to a peer that a quorum exists — it can only ever count what it saw;
* observers must be *stricter* (+1, L85) to compensate, so a leader and an observer
  finalise the same height at different thresholds. Not a fork, but a liveness tax and one
  more place where two nodes disagree about "finalised";
* `queue` (`consensus.js:239`) replays raw messages, so recovery cannot distinguish
  "I saw a quorum" from "I saw one signer".

### 1.3 No single-vote rule

`round(0, block)` pushes `NODE_OWNER` into the round list of *every* candidate hash it
validates (L233-236), and `possBlocks` holds competing hashes simultaneously. A node that
sees two colliding blocks at height `h` pre-commits **both**. With n = 4 and q = 3, two
disjoint 3-voter sets can then each reach q for different hashes. The same holds for
commit votes (L267-272). Force-finalize (`t:7`) is a **second, independent voting channel**
that bypasses this entirely.

`test/quorum-lock.js` reproduces this as a failing-then-passing pair: with
`singleVote: false` both halves reach a QC; with `singleVote: true` the second is refused
and the equivocations are recorded.

### 1.4 The denominator is a local view

`activeLeaders()` (`consensus.js:47`) walks `chain.recentBlocks` — this node's own recent
history — and filters by the current shuffle. Two nodes with 1-block different views
compute different `n`, hence different `q`, for the same height. `_getQuorumThreshold`
adds a second local input (`config.leaders`). Any "2/3" that depends on a local view is not
a quorum, it is a hope.

---

## 2. The change

### 2.1 One function

`src/consensusQuorum.js`:

```js
function quorumSize(n) {                    // smallest integer strictly above 2n/3
    if (!Number.isInteger(n) || n <= 0) return Infinity   // fail closed
    return Math.floor((2 * n) / 3) + 1
}
```

Every call site — normal rounds, observer, force-finalize, jail-aware adaptive quorum —
calls this one function with a chain-derived `n`. `_getQuorumThreshold` is deleted.
`legacyForceFinalizeQuorum()` stays in the module **only** as the test oracle.

### 2.2 Canonical eligible set per height

`eligible(h)` must be a pure function of block data, identical on every node:

```
eligible(h) = sort( unique(
      members(schedule_epoch(h))
    ∪ producers(blocks[h-2L .. h-1])
    ) minus jailed(h) )
```

* `schedule_epoch(h)` must be the schedule the chain says was in force at `h`, not the one
  recomputed at restart (failure **F7** in the plan).
* `jailed(h)` comes from attested `skips[]`, not from local timeouts (plan Layer S, **F1/F2**).
* sorting by name kills **F6** (`node_appr` ties are currently Mongo natural order).

Until Layer S lands, `eligible(h)` falls back to today's `activeLeaders()` **sorted**, so
the module can be adopted before the skip attestation exists.

### 2.3 The invariant that carries safety

> **INV-1 (single vote).** For any node and any `(h, r)`, the node emits at most one vote
> hash.

> **THEOREM.** With INV-1, a chain-derived `eligible(h)` identical on all nodes, and
> `q = floor(2n/3)+1`, two different hashes cannot both reach a commit QC at the same
> height.
>
> *Proof.* If `A` and `B` both have commit QCs, pick signer sets `S_A, S_B ⊆ eligible`,
> `|S_A|, |S_B| ≥ q`. Since `q > 2n/3`, `|S_A| + |S_B| > 4n/3 > n`, so
> `S_A ∩ S_B ≠ ∅`. A signer in the intersection voted for `A` and for `B` at the same
> `(h, 1)`, contradicting INV-1. ∎

Note what is *not* needed: no views, no round numbers, no leader rotation change, no
unlock rule, no slashing. Avalon's two phases are phases, not views, so Tendermint's
lock/unlock machinery reduces here to INV-1 plus a local lock (2.4) that is a **liveness**
aid, not a safety requirement.

### 2.4 Local lock (convergence aid)

```
locks[h] = hash        # set on our own PRECOMMIT at h
canPrecommit(h, X) = locks[h] === undefined || locks[h] === X
```

Rationale: without it, a node that precommitted `A` happily precommits `B` when `B`
arrives late, burning its own vote on a block that cannot win and delaying the round.
The lock is **not** released by an unlock certificate, because there is no view change to
justify one: the node simply stops voting on that height until one candidate reaches a
commit QC, and then adopts the committed hash — which INV-1 already guarantees is unique.
Commit votes are unaffected (a node must always be able to finalise what it precommitted).

### 2.5 Votes become evidence (QC on the wire)

Minimal payload change, additive:

```js
{ t: 6, d: { r, b: { hash }, ts, h, justify: [{ n, s }, ...] } }
```

* `h` — height, explicit. Today it is inferred from `b` (which is only a hash for non-self
  votes), which is why `remoteRoundConfirm` has to scan `possBlocks` to find the height.
* `justify` — the signatures the sender used to enter phase `r`: for `r = 1` this is the
  round-0 QC. Verified with the **same** `consensus.verifySignature`, so no new crypto.
* Receivers re-verify each signature against `eligible(h)` and count distinct signers.

**Why this is wire- and signature-compatible.** `verifySignature` (L644) serialises the
object it *received*, minus `s` (sorted keys under `consensusSigVersion: 2`). An old node
therefore hashes and verifies the new fields identically and simply ignores them — the same
argument the plan makes for `blocks.skips[]`. No flag day is required to *send* `h` and
`justify`.

Once QCs exist, the observer `+1` (L85) is deleted: an observer accepts at `q` like
everyone else, because it no longer needs to be inside the signer set to know that a
quorum exists. This removes the leader/observer threshold split.

Two implementation traps:

* **Freshness applies to the envelope only.** `p2p.js:397-400` rejects a `BLOCK_CONF_ROUND`
  whose `d.ts` is outside `±2·blockTime` (6 s). `justify` entries are round-0 signatures
  produced *before* the round-1 vote, so they must be verified for signature, height,
  phase, hash and eligible membership — **not** for freshness, or every commit vote is
  dropped as stale.
* **Payload growth is bounded and small.** `justify` carries at most `q ≤ 5` bs58
  signatures (~100 B each) and only on round-1 votes: ≈0.5 kB per leader per block,
  ≈1 kB/s network-wide at 3 s blocks. Nothing touches block size, `maxTxPerBlock`, the
  REST API, the indexers or the wallets.

### 2.7 Restart safety (mandatory before S1′ enforces INV-1)

INV-1 lives in RAM. A node restarted mid-height loses `votes` and `locks` and could
therefore vote twice at the same `(h, r)` — the exact hole INV-1 exists to close. The
standard fix is the one CometBFT uses (`priv_validator_state.json`): persist the minimal
voting record before broadcasting, and refuse to start if it cannot be written.

```
state/vote_state.json = { height: h, round: r, hash: X, ts: 1601477849000 }
```

Written atomically (temp file + `rename`) **before** `p2p.broadcast()` in `endRound`, read
at boot. A few hundred bytes, one file, no DB schema change, no migration. It is a local
file, not chain data: it never enters a block, the block hash, or the state hash.

Without 2.7, S1′ would *narrow* the equivocation window instead of closing it, which is
worse than not shipping it: it would look safe.

### 2.8 What this draft adds to blocks: nothing

| Layer | Before | After | Compatibility |
|---|---|---|---|
| **Block** (`Block(index, phash, timestamp, txs, miner, missedBy, dist, burn, signature, hash)`) | 10 fields | **identical** | no new field, no hash change, no flag day, no indexer/API/wallet change |
| **Consensus messages** `t:6` / `t:7` | `{r, b, ts}` | `+{h, justify}` | additive; old nodes hash/verify the received object unchanged and ignore the fields |
| **Local state** | — | RAM ledger + `state/vote_state.json` | local file, never hashed, never in a block |
| **DB / Mongo** | — | unchanged | no schema change, no migration, no disk growth |

For contrast, the two designs that *do* touch blocks, and why this draft avoids them:

* **`skips[]`** — one optional additive field, needed by step **H** for a chain-derived
  `eligible(h)` (plan Layer S, `missedBy` is its unvalidated ancestor). Hashed identically
  by old nodes because `blockHashSerialization: 2` hashes the received object minus
  `hash`/`signature` (`chain.js:822-833`). Not needed by S0′/S1′.
* **A QC in the block header** — would give light clients verifiable finality, and would be
  a hard fork with `blockHashSerialization: 3`. Deliberately out of scope: the QC stays
  volatile and no external tooling changes. Signed round-0 PRECOMMITs are retained in RAM
  anyway as a *transferable fork proof*, so a proven minority fork can now roll back
  before `recover()` resumes its forward sync (F8, v2.2).

### 2.6 Force-finalize joins the same ledger

`t:7` votes are `(h, r = FF, hash)` votes in the **same** ledger:

* FF may not select a hash the node precommitted against at that height (`canPrecommit`);
* FF counts with `quorumSize(eligible(h).length)` — never its own formula;
* the local candidate ranking stays (earliest `ts`, then lowest hash, already total and
  deterministic), but a node only *applies* the ranked winner if either (a) it has a QC on
  it, or (b) `forceFinalizeFallback` is on *and* the ledger shows no conflicting vote at
  that height.

FF remains the crash net. It stops being a parallel universe with its own rules.

---

## 3. Patch map

| File | Site | Change |
|---|---|---|
| `src/consensus.js` | L5-7, L76-86 | delete `consensus_need/total/threshold` and the local `threshold` computation → `consensusQuorum.quorumSize(eligible(h).length)` |
| `src/consensus.js` | L47-67 `activeLeaders` | return a **sorted**, chain-derived array; keep the old body behind `ELIGIBLE_FALLBACK=1` for the S0 rehearsal |
| `src/consensus.js` | L79 | remove the observer `+1` (only when `QC_MODE=1`) |
| `src/consensus.js` | L110-165 `tryNextStep` | consult `qcHash(ledger, h, r, eligible)` instead of `possBlock[r].length` |
| `src/consensus.js` | L226 | `possBlocks` capacity from `eligible.length`, not `activeLeaders().length * 2` |
| `src/consensus.js` | L233-236, L267-272 | route every self-vote through `recordVote`; drop the vote if `!accepted` |
| `src/consensus.js` | L274-289 `endRound` | add `h` + `justify`, sign `{n, s}` entries of the QC |
| `src/consensus.js` | L290-311 `remoteRoundConfirm` | validate `justify` (signature + eligible membership + distinct signers + quorum) before `tryNextStep` |
| `src/consensus.js` | L413-419 | **delete** `_getQuorumThreshold` |
| `src/consensus.js` | L489-599 `_resolveForceFinalize` | count via `hasQC`; add the `canPrecommit` guard |
| `src/p2p.js` | L392-443 | `ts` window check stays; pass `message.d.h` down so the queue is keyed by height |
| `src/p2p.js` | L61, L363 | `blockSenders` keyed by `height:hash` (two colliding blocks at one height currently overwrite each other) |
| `src/consensus.js` | L274-289 `endRound` | write `state/vote_state.json` (atomic) **before** `broadcast`; refuse to start if unwritable |

The module itself touches nothing: it is pure and is not `require`d by any running code
until step S1.

---

## 4. Rollout

| Step | Content | Enforcement | Risk |
|---|---|---|---|
| **S0′** `v2.1.x` | ledger in shadow mode: `recordVote` on every self-vote and every received vote, `qcHash` logged next to `possBlock[r].length`, mismatches logged as `QC-DIVERGENCE`. Sends `h` + `justify`. | none | none — nothing is refused |
| **S1′** `v2.1.y` | `QC_MODE=1`: INV-1 enforced, unified quorum, observer `+1` removed, FF on the ledger | local policy | a node that refuses its own duplicate vote can only finalise *fewer* bad things |
| **H** `v2.2.0` | `eligible(h)` from `skips[]` + standby promotion (plan Layer H) | block validity | flag day, as already planned |

Acceptance gate for S1′ (cheap and objective): over ≥ 1 000 blocks, **zero**
`QC-DIVERGENCE` warnings in S0′, and `/debug/statehash` identical on all nodes.

Because the chain is halted at 13,320,067, S0′ can be deployed with **no mixed-version
window**; S1′ activates at the `H_S` height already in the plan.

### 4.1 S0′ implementation status

S0′ is implemented and disabled by default. With `QC_SHADOW` unset, every added line
returns at `if (!consensus.qc.enabled)` before touching any decision.

| Piece | File | Notes |
|---|---|---|
| `quorumSize`, ledger, QC, `compareDecision`, `pruneLedger` | `src/consensusQuorum.js` | pure, no chain access, not `require`d by anything else |
| crash-safe vote record + INV-1 across restarts | `src/voteState.js` | atomic write, corrupt file detectable, `reset()` for rollbacks |
| shadow wiring | `src/consensus.js` | `qcObserve` (self + remote votes), `qcNoteOwnVote` (before `broadcast`), `qcCompare` (next to `possBlock[r].length`), FF threshold + FF-vs-lock checks |
| QC on the wire: `h` + `justify` | `src/consensus.js` | `endRound` sends the explicit height and, on the commit vote, the round-0 QC as `justify`; `qcRememberVote`/`qcBuildJustify`/`qcVerifyJustify` reap and re-verify it. Only compact hash-only votes are carried (the miner's own full-block vote is omitted — the block is already on the wire and its inclusion would blow up the payload) |
| observer/backup finalize gate | `src/consensus.js` | a non-voting node finalises on the QC alone (`isActive()` false ⇒ the round-0 self-vote is not required). This fixes a regression of the §4.2 fix: the local self-push was removed but `tryNextStep` still demanded it, so every non-leader node stopped finalising |
| monotone force-finalize votes | `src/consensus.js` | own and peer FF votes may only move towards a strictly better chain rank (`ffBetter`, `ffVote`); a downgrade is ignored |
| observability | `src/http/schedule`, `src/http/leader`, `src/http/allminers`, `src/http/block` | additive `epoch/set/standbys/jailed`, `streak/jailed/jailUntil/jailLevel`, `rank/eligible/jailed`, and `skips` in the apidoc |
| jail state in the leader index | `src/leaderStats.js` | `streak/absent/jailed/jailUntil/jailLevel` mirrored from `leaderHealth` (rebuildable, additive keys) |
| heartbeat | `scripts/heartbeat.js` | re-sends `ENABLE_NODE` (type 18) with the account's current leader key (§7.2) |

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `QC_SHADOW` | unset (off) | `1` = observe and log, never refuse |
| `VOTE_STATE_PATH` | `./state/vote_state.json` | where the vote record lives (local, never chain data) |

Log lines to grep (all prefixed `QC-`):

| Line | Severity | Meaning |
|---|---|---|
| `QC-SHADOW checked N divergences …` | info | heartbeat every 2 000 comparisons |
| `QC-DIVERGENCE … (production would finalise without a QC)` | warn | **the one that matters**: production accepted something the ledger cannot certify. The trailing clause names the cause (`counted but not eligible: …` = a local vote nobody received, or a local eligible set that misses a leader; `eligible votes never received: …` = a tally entry with no message behind it) |
| `QC-DIVERGENCE … (QC reached, production late)` | warn | wasteful direction, e.g. the observer `+1` |
| `QC-THRESHOLD-DIVERGENCE` | warn | the two quorum formulas disagree at this height (post-fix: only where the legacy one was lower, n ≥ 6) |
| `QC-FF-THRESHOLD-DIVERGENCE` | warn | force-finalize quorum differs from the legacy formula (only observable with the old formula still in the tree) |
| `QC-EQUIVOCATION` | info | a signer voted two hashes at the same `(h, r)`. Normal on a multi-candidate height; see §4.2 |
| `QC-FF-CONFLICT` | error | force-finalize would apply a hash this node precommitted against |
| `QC-VOTE-STATE behind head …` | warn | a rollback moved the head backwards: S1′ must call `voteState.reset()` |
| `QC-VOTE-STATE would refuse own vote …` | info/debug | what S1′ will refuse; `another candidate at this height` is the normal multi-candidate case |
| `QC-INTERNAL-ERROR …` | error | a shadow bug was caught by `qcGuard`; the block path was not affected |

Known S1′ prerequisite found while wiring this: `cache.rollback()` (called from
`chain.js:138`, `chain.js:495`, `consensus.js:137`, `p2p.js:581`) moves the head backwards,
so S1′ must call `voteState.reset()` there. S0′ only logs `QC-VOTE-STATE behind head` and
keeps voting, so the signal is visible but harmless.

### 4.2 What the first shadow run on a real testnet found

Run on `docker/testnet` + `docker-compose.qc-shadow.yml` (`avalon-qc`, 4 nodes, `QC_SHADOW=1`).

**Three defects blocked the run before any consensus measurement could happen.** They are
bugs in the harness/engine, not in the shadow wiring, and they are fixed:

| # | Symptom | Cause | Fix |
|---|---|---|---|
| D1 | bootstrap node crashed at block 0 (`consensus.qc.qcEligible is not a function`) | typo in the shadow wiring, thrown out of `tryNextStep` and into the block-validation chain | corrected call + `qcGuard()` around every shadow call site: shadow code can now only log |
| D2 | chain stuck at block 0 with **no** crash, `T3 R0-1 R1-0` forever | `threshold = max(floor(2n/3)+1, 3)`: the floor of 3 is unreachable with 1 leader, and the testnet has 1 leader at genesis | `blockQuorum(n)` = `quorumSize(n)` with the floor capped by `n` |
| D3 | chain stalled forever a few blocks later, `Slow performance detected, will not try to mine next block` | the only miner gives up its slot and schedules nothing, so nobody ever mines again | give up the slot only if another miner actually produced one of the last `2*config.leaders` blocks |

Two more real findings came out of the attempt:

* **D4 — force-finalize quorum was lower than the block quorum.** `_getQuorumThreshold()`
  was `min(ceil(config.leaders*2/3), max(ceil(activeCount*2/3), 3))`: at `activeCount = 6`
  it returned 4 (= exactly 2n/3) while block consensus already required 5. Force-finalize
  is a liveness backstop, not a cheaper consensus, so it now uses `blockQuorum(activeCount)`
  too. No change for n ≤ 5, so mainnet behaviour today is unchanged.
* **D5 — the docker testnet cannot survive `down`.** `mongod` leaves zombies and
  `docker stop` refuses to kill the container, so `down -v` fails and the next `up`
  reuses a half-dead mongo. Fixed with `init: true` in the qc overlay (worth adding to the
  stock compose too).

**Then the consensus measurement itself, and it says S1′ is not shippable as designed.**

Numbers from the run used to write this section: 4 nodes, 114 blocks, every node at the same
height, `restartCount=0` on all of them, zero errors from the block path.

| Observation | Count |
|---|---|
| `QC-INTERNAL-ERROR` (a shadow bug that reached `qcGuard`) | 0 |
| `QC-EQUIVOCATION` — a signer voted two hashes at the same `(height, phase)` | 4 (all on bootstrap, in the first slots where two leaders both proposed) |
| `QC-VOTE-STATE would refuse own vote` | 8 (bootstrap only) |
| `QC-DIVERGENCE` (unsafe direction), by node | 6 — bootstrap 1, miner1 0, miner2 3, miner3 2 |
| of those, cause `eligible votes never received` | 0 |
| of those, cause `counted but not eligible: <name>` | 6 |

The equivocations are **not** a bug and **not** an attack: Avalon votes on **every candidate
block** at a height. At a height where two leaders proposed, each node legitimately precommits
and commits both candidates, so one signer holds two hashes at the same `(h, r)` as a matter of
normal operation. `singleVote` (INV-1) is therefore *not* a property of this protocol: enforcing
it in S1′ — as designed — would make every node refuse to vote on the second candidate and
freeze heights with collisions. The shadow ledger consequently records votes with
`singleVote: false` (it must measure the protocol it has, not the one it wants) and reports the
double votes as a counter.

The divergences have a named cause, and it is worse than a counting artifact:

* `QC-DIVERGENCE … production 2/2 vs ledger 1/2 — counted but not eligible: <self>`
  — `consensus.round()` pushes the node's own name into `possBlock[round]` (`consensus.js:417`,
  `consensus.js:451`) **without broadcasting a vote** when the node is an observer. Production
  therefore finalises counting a vote that no peer ever received. All 6 divergences in the run
  above are of this shape: 5 on the node's own name, and 1 on `miner2` as seen by the bootstrap —
  the bootstrap's local `activeLeaders()` view had already dropped `miner2`, which is defect F2
  (the eligible set is a local view) showing up as a divergence.
* `QC-DIVERGENCE … — eligible votes never received: <name>`
  — the same mechanism for an eligible leader whose vote was locally pushed but whose message we
  never saw. Zero occurrences in this run, so the message path itself is sound.

So today's "quorum" is partly local: a block can be finalised on `threshold` entries of which
some were never transmitted. **The fixes above have been applied**: `endRound()` now records
and counts a node's own vote only when the node is active and actually broadcasts it; the
observer `+1` penalty is gone; and the local pushes at `consensus.js:417`/`consensus.js:451`
and `chain.js:164` have been removed.

On a real network with a stable leader set this makes the tally match the messages on the
wire. On the docker testnet it immediately exposed the next layer: after the fix the network
reaches block 55-60 and then the miners stop finalising, because their votes are rejected as
"wrong consensus signature" by peers whose local `activeLeaders()` view has not included them
yet (defect F2 from §2.3). Before the fix this was hidden by the phantom local votes: a node
could finalise without ever receiving the missing votes, so the schedules stayed loosely in
sync. After the fix the message path must be sound, and it is not — yet.

**Revised S1′ preconditions** (in this order, each one measurable with S0′ still on):

1. never count a local vote that was not broadcast — **done**;
2. never count an observer's own vote — **done**;
3. a deterministic, identical `eligible(h)` on every node — this is Layer S/H, and the
current run shows it is required before the previous two can be safe on a dynamic network;
4. one candidate per `(height, phase)` per signer, which requires the protocol to pick a
candidate per round — also Layer S/H;
5. only then can INV-1 be enforced and the gate re-stated as "zero divergences **of type
   unobserved/phantom**".

Point 3 is the important one: the "single quorum + locks" design is correct for a
one-candidate-per-round protocol with a shared eligible set, and Avalon is not one yet.
Shipping S1′ before Layer S/H would convert a theoretical safety gap into a practical halt.

The corrected gate for what is implemented today (S0′):

```
zero QC-INTERNAL-ERROR
zero QC-DIVERGENCE with a cause of "eligible votes never received" or "counted but not
  eligible" that is NOT the node's own non-broadcast vote
QC-THRESHOLD-DIVERGENCE only where the legacy formula is lower (n ≥ 6)
identical /count on every node
```

---

## 5. Tests

```bash
node test/quorum-lock.js    # 19 assertions: quorum, single-vote rule, lock, malformed input
node test/qc-shadow.js      # 14 assertions: production vs ledger verdict, blockQuorum
node test/vote-state.js     # 18 assertions: persistence, INV-1 across restarts
node test/qc-wiring.js      # 14 assertions: loads the REAL consensus.js with stubbed globals
node test/qc-justify.js     # 10 assertions: h + justify retention, verification, tamper, eligibility
node test/observer-finalize.js # 4 assertions: an observer finalises at q, a leader must precommit
node test/monotone-ff.js    # 4 assertions: monotone own/peer force-finalize votes
```

`qc-wiring.js` exists because the first testnet run crashed on a typo that no unit test could
have caught: `consensus.js` needs the globals `config`, `logr`, `chain`, `p2p`, `cache`, `dao`,
`daoMaster`, so the other three test files never load it. This one stubs those globals, requires
the real module in a child process and calls the whole shadow path — including a `qcGuard` case
that asserts a throwing shadow call is swallowed, counted and logged instead of killing the node.

`node test/quorum-lock.js` — no DB, no sockets, runs in ms:

* `quorumSize` is strictly > 2n/3 for n = 1…64, monotonic, fails closed at n = 0;
* equals the legacy FF formula at n = 3, 4, 5 (proves S1′ is a no-op today) and differs at
  n = 6 (proves the hole is real and Layer H activates it);
* eligible set is order-independent, de-duplicated, junk-tolerant;
* **the equivocation pair**: `singleVote: false` → two QCs at one height; `singleVote: true`
  → second QC impossible, equivocations recorded;
* 5 000 random interleavings, adversarial arrival order → never two QCs at one `(h, r)`;
* out-of-set signers never counted; repeated votes from one signer counted once;
* lock: refuses the competing precommit, is per height, does not block commit votes,
  duplicate vote is idempotent;
* malformed input (non-integer height, unknown phase, empty hash/signer, `null`) rejected.

Added with S0′: a Tamper test (a modified `justify` timestamp, a signature for another
hash, or an out-of-set signer → no QC) and a Restart test (kill between `endRound` and
broadcast → the node must refuse to re-vote the same `(h, r)`).

Still to add with S0′: replay 100 000 blocks and assert `qcHash` agrees with the production
path on every height; a Freshness test (a `justify` entry older than `2·blockTime` is still
accepted, while a stale envelope is not).

---

## 6. What this does not fix

| Gap | Needs |
|---|---|
| 2 of 5 leaders dead, denominator never drains | Layer S `skips[]` + Layer H standby promotion. INV-1 cannot create liveness out of 3/5. |
| schedule recomputed at restart (**F7**) | Layer S schedule persistence |
| `maxDrift = 200 ms` (**F4**), `SKIP_EARLY_CHECK_BLOCKS` (**F5**) | Layer S grace margin |
| unproven or too-deep divergence (**F8**) | INV-1 makes divergence detectable; v2.2 adds a fail-closed automatic rollback gated on a verified COMMIT-quorum proof, height-specific eligibility, local finality floor, and a common ancestor within `config.maxReorgDepth`. Without proof the node stays put and alerts the operator. |
| non-deterministic state application (`cache.rollback`, Mongo, floats) | this is the one place where a CometBFT-style state-machine discipline is the right long-term answer — for a **new** chain, not for un-halting this one |

The honest summary: this draft makes Avalon's consensus **provable**, and reduces the
force-finalize machinery from "second protocol" to "fallback path with the same rules".
It does not make 5 validators fault-tolerant to 2 failures, because no protocol can.

---

## 6.1 Force-finalize transport defects (R22–R25, 2026-12-08)

Four defects in the `t:7` / `t:8` path, none of which changes quorum, ranking or
finality. They are transport-level: they made a round fail to *converge*, which
looked like a lost quorum. Found by driving G12 on a genuine star topology (each
miner peers only with the hub), where the fan-in is N rather than 1.

| ID | Defect | Effect | Fix |
|---|---|---|---|
| R22 | `_forceFinalize()` broadcast `t:7` outside the `getActiveLeaderKey()` guard that gated its own vote bookkeeping | Observers/standbys proposed rounds they could not sign; receivers dropped them as "wrong FF signature" | Both broadcast sites require the key |
| R23 | `requestForceFinalizeBlocks()` was called only inside `if (!hash)` | A node holding one candidate never asked for the others; a 2-vs-3 split at one height could never reach 4/5 | Called on every proposal; fetcher is idempotent |
| R24 | `t:7` deduped by signature via a 120 s cache | Proposal body is stable per height, so every retry was byte-identical: retries after the first ~600 ms were discarded and the round could not recover | Cache removed |
| R25 | Relay echoed the proposal to the socket it arrived on; votes for a non-local block were dropped without a fetch | 137,831 rate-limit hits + 23 socket closes in 5 min (echo ping-pong); with the echo gone, a split vote froze the chain permanently | Record the signature in `sentUs` as `t:6` does; issue a targeted `FF_FETCH` for the voted hash |
| R26 | `FF_FETCH` was broadcast but only the requester's sockets receive it; `FF_BLOCK` answered only the asking socket | In a star the hub cannot serve a candidate held by a sibling, and the holder cannot answer: 1136 `FF_FETCH_SERVE miss`, `FF_BLOCK recv` = 0 on every node, chain frozen with each node on a different candidate | Relay the request and the answer to the node's other sockets, deduped per `(height, hash)` over a 20 s TTL with a bounded map |
| R27 | A saturated replay buffer returned without re-arming recovery | Nothing re-armed it: the branch returns before any request is marked pending, so the stall detector never fired and the node never asked for another block | Re-arm a bounded retry (`recoverRetryTimeout`) instead of returning silently |
| R28 | `refresh()` counted a pending entry for an already-applied height as "in flight" | The entry never expires (the block arrived by gossip), so `recoveryStalled` stayed false while `inFlight` stayed true: every branch said "nothing to do" and the watchdog returned on every tick. Zero `QUERY_BLOCK` in 30 min | `hasPendingAbove(head)` counts only heights above the head; `recover()` prunes the rest |
| R29 | The FF vote guard filtered on `activeLeaders()` while the quorum divided by `eligibleLeaders()` | Under `lastTurn` the sets diverge at an epoch boundary (1 vs 5), so a round demanded 4 votes and discarded every one not from that single node: `FF drop miner3: not in actives [miner2]`, chain frozen at 60 | Guard uses `eligibleLeaders()` unconditionally — equivalent by construction in legacy mode. Same alignment for `qcEligible()` and the `possBlocks` capacity |
| R30 | `recovering` was never cleared once the node caught up | `recover()` only clears it when a peer is ahead; level with the peers, both branches are skipped and the marker stays forever. Both block producers gate on it, so the node goes completely silent until restarted | `refresh()` clears a stale marker when level with peers and nothing is in flight, then `markCatchUp()` |
| R31 | The skip attestation was enforced during replay | `expectedSkips` derives from `leaderLadder()`, which embeds node-local `recentBlocks` and epoch schedule — a catching-up node computes a different ladder and hard-rejects the block it is trying to reach. miner4 frozen at 313 while the network was at 588 | `{ replay: true }` on the `addRecursive` path makes a mismatch a warning; hash, signature and state execution are still verified, and live blocks stay strict |
| R32 | A full replay buffer re-armed a retry but never drained | With the buffer full, `recover()` returns before advancing the cursor, so `head+1` is never requested and nothing is applied: miner5 frozen at 103 vs 260, 41 retries, `query block #104` never logged | When full and `head+1` is held, apply it; the apply path chains the contiguous run, rate-limited to 1/s |
| R33 | `FF_FETCH` (t:8) and `FF_BLOCK` (t:9) were relayed unvalidated and were absent from the rate limiter | The R26 relay multiplied any inbound frame by every socket we hold: an arbitrary height and hash list, or an arbitrary block with no signature or a corrupted body, was forwarded to the whole fleet with no budget — R17 repeated on two new types | `validateForceFinalizeFetch()` (integer height above head, ≤ head+2, deduped hashes capped at `2*leaders`) and `validateForceFinalizeBlock()` (height head+1, signature against the scheduled miner, turn at that height, header hash equals body hash) run BEFORE any relay; both types are rate limited per socket; both relay helpers refuse heights beyond head+2 |
| R34 | The auto-rollback handed `null` to `rebuildLeaderHealth()` after having already restored the snapshot's jail checkpoint | `jailFrom` is `restoredFrom + 1`, so the refold was meant to extend the restored state; with `null` the helper cleared `leaderHealth.leaders` and folded from activation, losing every streak, backoff level and absence flag, then persisted that truncated state. Jail state drives the active set and schedule, so a rolled-back node rotated differently from its peers — a fork | Pass the document when `restore()` accepted it, `null` only when it was discarded: `rebuildLeaderHealth(cb, restoredFrom === null ? null : cp, jailFrom, jailEnd)` |
| R35 | Skip attestations were skipped for every replayed block, and the persisted epoch schedule was never restorable | R31's `{ replay: true }` made a mismatch a warning on every catch-up, even when the local ladder was provably the producer's. Separately, `saveSchedule()` wrote `height` before the head advanced, so the file named the previous block while describing the next rotation and `main.js` never accepted it: every restart recomputed instead of restoring | `chain.ladderTrustworthyFor(block)` (epoch schedule anchored at this height's epoch start AND tip == parent by height and hash) scopes the lenient path to the cases where the ladder is demonstrably not ours. The file now carries the rotation's `anchor` and `chain.persistedScheduleMatches()` accepts it on `anchor === head - head % leaders`, with legacy files accepted only at an unchanged head |
| R37 | A reply was treated as progress before the block was applied, so the optimistic cursor could reach the peer head with the local head still at genesis | `recover()` advances `recovering` when it SENDS, and the BLOCK handler clears `pendingRequests` when the reply ARRIVES. If `addRecursive()` then waits in the serial apply queue, the cursor is at the peer head while nothing is applied; `recovering + 1 <= peer.head_block` is false so no request is issued, and `refresh()` calls the recovery abandoned, resets to the head and re-requests the same range every tick — piling duplicate applications behind the queued one. Measured on miner1: `query block #2..#65` every ~6 s for 8.5 min at head #1 | Track heights handed to `addRecursive()` in `applyingBlocks` until the apply callback fires; `refresh()` counts them as in-flight and `recover()` does not re-request the applying height. When the sweep ended and `head+1` has no pending request, no apply and no held copy, the cursor is rewound so the guard re-requests `head+1` |
| R39 | The block apply was not atomic across block storage, derived-state bookkeeping and the state flush, and a retry re-executed the block | BSON: `appendBlock` advanced the store height before the flush; a flush failure left the in-memory head behind, and the retry re-appended an existing height and called `process.exit(1)`. Mongo: the same-hash duplicate check ran after the transactions/bookkeeping, and `run-parallel` reported the first error while other writes were still pending, so a retry raced with them | Resolve `(height, hash)` before execution: a different hash is an explicit conflict routed to the divergence path; the same block resumes from a staged write set after every pending write settles (`runSettled`). Block storage is idempotent (same-hash re-append/re-insert is a no-op), bookkeeping runs once, and `state.appliedHead`/`headBlock` advance only after all data writes succeed. On startup, a store head ahead of the marker restores a verified checkpoint and replays instead of re-executing on a partial flush |
| R40 | An FF_FETCH the node could not serve was relayed with any hash a peer supplied, and the relayed FF traffic counted against the destination link's normal budget | The relay deduped on attacker-supplied strings, so a peer sending just under its per-socket limit made every honest neighbour forward fresh hashes on every link; each relayed FF_FETCH then pushed the receiving link's 40 msg/s budget over the limit alongside normal consensus traffic | A forwarded FF_FETCH may only carry hashes observed in a signature-verified `FORCE_FINALIZE` proposal for that height (the signature covers `d.hashes`), so unproposed hashes are dropped before the relay dedupe; a per-origin relay budget (`P2P_FF_RELAY_RATE_MAX`, default 8/s) bounds the relay independently; and FF relay/control traffic (t:7/t:8/t:9) has its own inbound per-socket budget (`P2P_FF_MSG_RATE_MAX`) so it cannot consume the consensus/block budget |
| R41 | Live consensus topped the eligible set up to `quorumMin`, but the rollback proof verifier filtered the same base without the top-up | A COMMIT/FF certificate accepted live could include a signer the historical resolver did not recognise. Fork choice then rejected the node's own head proof and could adopt a peer proof against a different denominator; an unavailable historical schedule/leader-health/config was silently treated as an empty set | One deterministic `consensusQuorum.resolveEligible()` (filter → canonical top-up → zero-eligible base fallback) and `consensus.baseLeaderSetAt()` shared by `eligibleLeaders()` and the proof verifier; `eligibilityContextAt()` returns `null` when the height context cannot be reconstructed, and `divergence.evaluate()` refuses a missing local context / skips a missing peer context instead of evaluating a different denominator |

R25 is the instructive one: the echo loop was *masking* the missing fetch by
re-delivering every candidate until it arrived by brute force. Removing the loop
alone turned a passing G12 into a deterministic failure at height 125 — the hub
held one candidate while four nodes voted another and never asked for it. Neither
defect is visible in a full-mesh testnet, where fan-in is 1.

`requestForceFinalizeBlocks()` also gained a 1 s window keyed on `height:hash`.
Keying it on the height alone would suppress a request for a different candidate
at the same height, which is exactly the multi-producer case the function exists
for.

## 7. S1′ single-vote / one-candidate-per-round — implementation status (2026-11-04)

Two variants were implemented in `src/consensus.js`, both gated by the **chain
config** `singleVote` (default **off** until block `14,000,000`, where
`config.history[14000000]` turns it on) and reported as `singleVote` in
`/consensus` and `avalon_flag{name="single_vote"}` in `/metrics`. This is a
consensus-affecting toggle, so it is chain config and **not** a per-node env var:
a lone node flipping it would refuse its own votes and diverge (same rule as
`skipEarlyCheckBlocks`, F5). The legacy `CONSENSUS_SINGLE_VOTE` env is not read.
The drill enables it through the shared overlay
(`docker/testnet/docker-compose.drills-single-vote.yml` → `LAYER_SH_SINGLE_VOTE`):

1. **Strict single-vote (both phases).** `castVote` refused any vote that was not
   the best candidate and any second hash at a `(height, phase)` (INV-1 via
   `consensusQuorum.recordVote`, `singleVote: true`).
2. **One candidate per round (current).** PRECOMMIT only the deterministic
   best-known candidate (monotone — precommits are not safety-critical);
   COMMIT at most one hash per height, and only for the **best candidate that
   reached the precommit quorum** (`bestCommittableCandidate`), so every honest
   node commits the same hash. The ledger is pruned below `head - 3·leaders`.

**First drill result (before the F6 / one-proposer fixes):** both variants left the
chain unable to recover (G1/G8/G10/G11 stalled). The log showed the producer itself
refusing its own precommit — `one-candidate: not the best at 427, skip precommit` —
because a competing candidate ranked better, so the height never reached a precommit
quorum.

**The two prerequisites are now implemented:**

- **Deterministic schedule (F6).** `chain.generateLeaders()` orders by
  `(node_appr desc, name asc)`; the missing name tie-break left equal-approval
  entries in cache/Mongo insertion order, so `minerSchedule()` built a different
  shuffle on each node. Covered by `test/schedule-determinism.js` (insertion-order
  independent).
- **One proposer per round.** In `chain.minerWorker()` a **backup** proposes only if
  no candidate block for that height has been seen yet (the leader's and earlier
  backups' slots are proven empty); the **scheduled leader always proposes**.

**Halt recovery, gate OFF (the shipping config).** A third fix — **halt stagger** —
makes G10/G11 reliable: instead of the backups *giving up* when the head is stale
(which froze the chain forever whenever the scheduled leader was down), they try in a
staggered window (`pos·blockTime`) and the one-proposer check makes later ones yield
once an earlier one produced. **G10 and G11 both PASS with the gate OFF.**

**Drill result with the gate ON.** **G1, G7, G8 PASS** (normal operation, collisions,
asymmetric force-finalize). **G10/G11 still FAIL**, and the reason is fundamental,
not a leftover bug: halt recovery *requires* the backup fallback (a leader can be
down, so a backup must be able to propose at that height), while single-vote *forbids*
a signer from moving to a different candidate once it precommitted. Under latency two
backups can both propose, nodes precommit different "best" candidates, and
single-vote can no longer converge. A single-vote protocol needs a **view-change /
round-election** mechanism (Tendermint-style) to keep exactly one proposer per round —
a redesign, not a tweak.

**The halt breaker already follows the rule.** `runHaltBreaker()` sorts candidates by
`chain.compareBlockRank`, every node votes `candidates[0]` and it requires unanimity —
already "one candidate, one proposer".

**Conclusion (superseded).** The gate was initially kept off; the view-change round
election later closed G10/G11 and `singleVote` is **activated at block `14,000,000`**
(`config.history[14000000]`; it stays `false` before that height). See
`view-change-design.en.md` and `test/single-vote-handover.js`.
The overlay (`docker/testnet/docker-compose.drills-single-vote.yml` → `LAYER_SH_SINGLE_VOTE`)
is now redundant but harmless.
The **F6, one-proposer and halt-stagger fixes are safe and always-on** — they make the
schedule deterministic, reduce duplicate proposals and make halt recovery reliable.
The practical fork in G10/G11 is already fixed by `eligibleLeaders()` (F2) with the
gate OFF.
