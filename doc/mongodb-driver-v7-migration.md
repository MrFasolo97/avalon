# MongoDB Node.js driver migration: 4.17.2 → 7.10.0

Status: **Phase 2 applied** — `mongodb@7.10.0` installed; every direct driver
call uses the promise API; the remaining v4 callback/removed-option sites in
`scripts/*`, `docker/scripts/restartMining.js` and `src/http/count` are
converted. The critical `mongodb` advisory is cleared (0 critical; 5 moderate,
3 low remain). Real-Mongo smoke against MongoDB 6.0.2 and 64/64 unit suites
pass. See §8 for the exact state and the remaining release actions (tag/drills).

## 1. Why this migration

`npm audit --omit=dev` on the pre-migration tree reported 9 findings. The
Stage 2 swap removes the critical finding: the current tree has **8 findings
(5 moderate, 3 low, 0 critical/high)**. The table below is the pre-migration
baseline.

| Severity | Package | Fix |
|---|---|---|
| **critical** | `mongodb <7.8.0` (GHSA-qmhq-mh7j-xr7c, SRV validation) | `mongodb@7.10.0` (major) |
| moderate (5) | `open-graph-scraper` + `cheerio`/`css-select`/`css-what` chain | downgrade to `open-graph-scraper@4.8.1` (does **not** clear the chain) |
| low (3) | `elliptic`, `secp256k1`, `javalon2` | no fix available |

Only the `mongodb` finding is critical, and the only fix is the **7.x major**.
The migration clears that finding. It does **not** produce a clean audit: after
the upgrade the expected remaining findings are the **5 moderate**
(`open-graph-scraper` plus the `cheerio`/`css-*` chain) and the 3 low entries
with no fix. Do not use `npm audit fix --force`:
a dry run proposes removing 198 packages, downgrading OpenGraph, and upgrading
the driver, all at once.

### Interim mitigation (independent of this plan)

The advisory is SRV-specific (`mongodb+srv://`). Every configuration in this
repository uses a direct `mongodb://` URL. An interim guard can reject
`mongodb+srv://` at startup (or require an explicit opt-in), removing the real
exposure without a driver upgrade. That guard does not change the audit.

## 2. Current driver surface

The app-level callbacks (chain apply, transactions, DAOs, cache API) are **not**
part of the driver migration. Only the calls that reach `mongodb` directly must
change. Those are concentrated in:

| File | Direct driver use | Current style |
|---|---|---|
| `src/mongo.js` | `MongoClient.connect`, `dropDatabase`, `executeDbAdminCommand`, `collection().findOne/find/deleteMany/drop/insertOne/createIndex`, `find().toArray` | callback + await |
| `src/cache.js` | `collection().findOne/insertOne/replaceOne`, state marker `updateOne`, warmup `find().toArray` | callback |
| `src/chain.js` | `collection().findOne/insertOne`, block-store `findOne`, replay `find().toArray` | await + callback |
| `src/main.js` | block-store `findOne` (resume/rebuild), state `updateOne` | callback + await |
| `src/notifications.js` | `insertOne`, `deleteMany` | callback |
| `src/leaderStats.js` | `updateOne` write ops, `find().toArray` | callback |
| `src/rankings.js` | `find().toArray` | callback |
| `src/stateSnapshot.js`, `src/mongoCopy.js` | `find/toArray`, `listCollections().hasNext`, `countDocuments`, `aggregate`, `rename` | already async/await |
| `src/dao.js`, `src/daoMaster.js` | `insertOne`, `find().toArray`, cache callbacks | await + callback |
| `src/blocks.js`, `src/transaction.js` | direct `bson@4` serialization only | not the driver |
| `docker/testnet/scripts/testnet-genesis.sh` | inline `MongoClient.connect(..., cb)` | callback |

Approximate direct driver callback call sites (excluding app-level callbacks):
**~30**. The rest of the callback surface (~50 in `chain.js`/`consensus.js`/
`p2p.js` and the transaction/DAO layers) goes through the cache/transaction
APIs and does **not** need to change for this migration.

There is **no** `ObjectId`, `Long`, `Decimal128` or `client.close` usage, and
all `_id`s are plain numbers/strings. BSON values do not cross the driver
boundary; `bson@4` is used only for the BSON block file and tx hashing. The
driver's bundled `bson@7` can therefore coexist with `bson@4`.

## 3. Breaking changes v4 → v7 (verified against `mongodb@7.10.0`)

1. **Callbacks removed.** `MongoClient.connect(url, options)` is `async`;
   `collection.findOne(filter, options)` is `async`; `cursor.toArray()` is
   `async`. A callback passed to these is ignored (a three-argument
   `connect(..., cb)` never calls `cb`; the promise rejects/resolves instead).
   This is the main break: `mongo.init` would never call its callback and every
   callback-based query would hang.
2. **URI options removed.** `useNewUrlParser` and `useUnifiedTopology` are not
   part of v7. Remove them.
3. **Admin command moved.** `Db.executeDbAdminCommand()` is gone; use
   `db.admin().command({ setParameter: ... })` (works in v4 and v7, so it can
   be migrated before the version bump). The current `try/catch` silently
   swallows the failure, but the setting would stop being applied.
4. **Node engine.** v7 requires Node **>= 20.19**; the project already
   declares **>= 24**.
5. **Server compatibility.** Check the production MongoDB server version
   against the driver 7 compatibility matrix before deploying. The drill stack
   uses `mongo:6.0.2`; verify the production server explicitly.
6. **Promise-only cursor/collection APIs still present:** `find`, `findOne`,
   `insertOne`, `insertMany`, `updateOne`, `replaceOne`, `deleteOne`,
   `deleteMany`, `countDocuments`, `createIndex`, `aggregate`, `rename`,
   `drop`, `dropDatabase`, `listCollections`, `hasNext`, `toArray`,
   `MongoClient.close`. Only their callback form is gone.
7. **Result/error shapes are compatible** — `matchedCount`, `upsertedCount`,
   `deletedCount`, `insertedId`, numeric `code === 11000` and
   `codeName` are still present. Validate with the integration test rather than
   assuming.
8. **Timeouts/options used by R39/R40** (`maxTimeMS`, `serverSelectionTimeoutMS`,
   `connectTimeoutMS`, `waitQueueTimeoutMS`, `socketTimeoutMS`) remain
   supported; re-validate the serial apply queue under load.

## 4. Approach

Two viable approaches:

- **A. Compatibility shim** (`mongoCompat.js`) that wraps the v7 driver to
  accept callbacks. Fewer call-site changes, but a new layer that must
  faithfully emulate v4 for every method and cursor; long-term debt.
- **B. Convert the direct driver calls to promises** (~30 sites), keeping the
  app-level callback APIs unchanged. No shim, no long-term debt, and the
  conversion can be done **while still on v4** (v4 returns promises when no
  callback is supplied), validated, and only then followed by the version
  bump.

**Recommended: B, in two stages.**

### Stage 1 — promise conversion on `mongodb@4.17.2`

No dependency change. Convert every direct driver call that passes a callback
to `.then(...)`/`await`, preserving the surrounding callback API:

- `mongo.js`: `init` becomes an internal async function that calls `cb(state)`
  once; the retry/backoff stays. Convert genesis `findOne`, `fillInMemoryBlocks`
  `toArray`, `lastBlock`, `truncateBlocks`, `restoreBlocks` `drop`, and
  `dropDatabase`. Replace `executeDbAdminCommand` with `db.admin().command`.
- `cache.js`: `findOne`, insert/`replaceOne` flush tasks, the state marker
  `updateOne`, and the warmup `toArray` calls become promise-based inside the
  existing callbacks. `runSettled` tasks keep their `(callback)` signature and
  call it from `.then(..., ...)`.
- `chain.js`: `readBlockHashAt`, the two replay `find().toArray` calls, and the
  block-store `findOne` become promise-based.
- `main.js`, `notifications.js`, `leaderStats.js`, `rankings.js`: same
  mechanical conversion.
- `docker/testnet/scripts/testnet-genesis.sh`: convert the inline connect to a
  promise.
- Remove `useNewUrlParser`/`useUnifiedTopology` in this stage (v4 accepts their
  absence).

Because v4 supports promises, the full unit suite and the drill matrix can be
run **before** changing the dependency. Any behavioral regression from the
conversion is then attributable to the conversion, not to the driver version.

### Stage 2 — dependency swap

- `package.json`: `"mongodb": "^7.10.0"`; update the lockfile.
- Keep `bson@4.7.2` unless a separate audit task asks for the BSON upgrade
  (no driver-boundary BSON types; the wire/file format is unchanged).
- Remove any remaining callback overloads; grep must be clean for driver calls.
- Run the real-Mongo integration test, full suite, lint, and the drills.

## 5. Test plan

1. **Baseline (before any change):** `npm test` 60/60, `npm run lint`,
   current drill hashes documented.
2. **New real-Mongo integration test** (not part of the default suite unless a
   server is provided; e.g. `MONGO_INTEGRATION=1 node test/mongo-driver-integration.js`):
   - connect with the production options and a temp DB;
   - `insertOne`/`insertMany`, `findOne`, `find().sort().limit().toArray()`,
     `updateOne`, `replaceOne`, `deleteOne`, `deleteMany`, `countDocuments`,
     `createIndex`, `aggregate`, `listCollections().hasNext`, `rename`,
     `drop`, `dropDatabase`;
   - duplicate key (`code === 11000`), `maxTimeMS`, and connection retry;
   - both callback and promise call sites, including the `cache.js` flush
     task shape.
   Run it against MongoDB 6.0.2 (compose) and the production server version.
3. **Startup/restart smoke:** `mongo.init` reaches `cb(state)` once; Mongo
   down/up retry path; `ensureIndexes`; rollback marker read/write.
4. **Unit suite:** 60/60 (the fake DB returns promises, so the converted calls
   work; keep its callback support for app-level tests).
5. **Drills:** G1, G12, G13, G14 at minimum (standard, breaker-off,
   single-vote, restart/rejoin), with block and state hash agreement; G10/G11
   for the halt/restart and `mongo.init` retry path. Re-check R39/R40:
   `maxTimeMS`, checkpoint/state flush, durable finality.
6. **Node 24** runtime and the declared engine.
7. **Audit:** confirm the critical finding is gone; record the remaining
   `cheerio`/low findings as accepted.

## 6. Phase exit criteria

| Phase | Exit criteria |
|---|---|
| 0. Interim guard | `mongodb://` only documented; `mongodb+srv://` rejected/opt-in; baseline tests and drills recorded |
| 1. Promise conversion on v4 | no driver callbacks remain; fake-DB suite 60/60; real-Mongo integration green; drills green; behavior identical |
| 2. Driver 7 swap | `mongodb@7.10.0` installed; `useNewUrlParser`/`useUnifiedTopology` gone; `admin().command` in use; integration green; suite/lint green |
| 3. Release validation | G1/G12/G13/G14 + persistence checks pass; audit delta documented; rollback rehearsed |

## 7. Rollback

The data format and wire protocol are unchanged. Rollback is:

1. restore `package.json`/`package-lock.json` to `mongodb@4.17.2`;
2. `npm ci`;
3. redeploy the previous image.

The Stage 1 promise conversion is compatible with v4, so it does not need to
be reverted for a driver rollback. Keep the previous image tag until the drill
matrix is green.

## 8. Phase 2 progress (applied)

The driver swap is applied on top of the Phase-1 promise conversion:

- **Dependency:** `mongodb@7.10.0` in `package.json`/`package-lock.json`
  (Node engine `>=20.19`; project declares `>=24`). `bson@4.7.2` remains the
  top-level package for the BSON block file; the driver's nested `bson@7.3.4`
  is not exposed across the driver boundary.
- **Direct driver surface:** `mongo.init` uses `await
  MongoClient.connect(...)`, `admin().command` instead of
  `executeDbAdminCommand`, and promise reads/writes for state, genesis,
  blocks, snapshots, cache flush/marker, stats, notifications, replay and
  p2p. `useNewUrlParser`/`useUnifiedTopology` are gone. The last missed
  callback (`/count`) is converted and pinned by `test/count-endpoint.js`.
- **Standalone scripts:** `scripts/updateKeys.js`, `reservedNames.js`,
  `investorsDist.js`, `tipvote_updater.js`, `mega_generic_test.js` and
  `docker/scripts/restartMining.js` now use `await`/`.then` and no removed
  options. `docker/testnet/scripts/testnet-genesis.sh` was already an async IIFE.
- **Tests:** `64/64` suites pass (including the real transfer/partial-flush
  suites and `test/count-endpoint.js`), lint 0 errors. The suite is unchanged
  in its use of the fake DB; no driver callback shim was added.
- **Real Mongo:** smoke **PASS** on the remote `fasolo-nitro15` against
  MongoDB **6.0.2** (container `avalon-drills-mongodb2`, host port 37017):
  promise `mongo.init` (connect, `admin().command`, state/genesis reads),
  `lastBlock`, `fillInMemoryBlocks`, `truncateBlocks`, and the rollback-marker
  round-trip. The smoke creates and drops a throw-away database.
- **Audit:** `npm audit --omit=dev` is now **8 findings: 5 moderate
  (`open-graph-scraper`/`cheerio` chain) and 3 low (no fix), 0 critical,
  0 high**. The `mongodb <7.8.0` critical is gone. `npm audit fix --force`
  remains forbidden: it still proposes broad package removals/downgrades.

**Release actions still outstanding:**

- Commit/tag the `2.5.0` version bump (prepared with
  `npm version 2.5.0 --no-git-tag-version`); no commit, tag or push was made
  in this workspace.
- Re-run the multi-node drill matrix on the **driver-7 build**. The previously
  recorded matrix (G1–G14, including G2/G3/G4, G12, G14) was executed on the
  Phase-1/driver-4 build; it validates the application behavior but not the
  new driver. At minimum G1, G10/G11, G12, G13 and G14 plus the persistence
  checks should be repeated after the tag.
- Confirm the production MongoDB server version is in the driver-7
  compatibility matrix (the drill/CI server is 6.0.2).
- Re-check R39/R40 (`maxTimeMS`, checkpoint/state flush, durable finality)
  under production-like database load; the real smoke does not saturate the
  pool.

## 9. Risks / open questions

- **Callback shim not chosen**, so no hidden v4-emulation layer; the risk shifts
  to error/ordering semantics inside the converted `cache.js` flush and
  `chain.js` replay loops. Cover them with the real-Mongo test and drills.
- **`executeDbAdminCommand` → `admin().command`** was exercised by the
  MongoDB 6.0.2 smoke; verify the same setting on the production server.
- **Production server version** must be in the driver 7 compatibility matrix
  (the drill/CI server is 6.0.2).
- **Timeouts:** v7 must still bound the serial apply queue (R39) and the
  durable finality/checkpoint writes (R40); re-run the load/restart checks.
- **Audit expectation:** the critical is cleared; **5 moderate**
  (`open-graph-scraper` + `cheerio` chain; downgrading OpenGraph leaves 4) and
  3 low (no fix) remain. Do not present the migration as a clean audit.
- **OpenGraph:** leave `open-graph-scraper@4.11.1`; the suggested 4.8.1
  downgrade still leaves 4 moderate findings and loses fixes.
- **BSON:** keep `bson@4` for the block file; no BSON types cross the driver.
  Revisit only if a future dependency requires a single BSON version.
