# T6: Snapshot refresh and Box lifetime

Ticket: `docs/crate/TICKETS.md` T6. Builds on T5 (snapshot registry, setup pipeline, session
start) and the T16 gateway. This is the design; implementation lands in four PRs (see PRs).

## What T6 adds

1. **Refresh.** Rebuild the environment snapshot when it is stale or on demand, in the
   background, never blocking a session.
2. **Garbage collection.** Delete the snapshots crate replaces, with a journal, a grace
   period and a retention cap. Upstash keeps snapshots until explicitly deleted and bills
   snapshot storage ($0.10/GB/month on pay-as-you-go), so uncollected snapshots are real cost.
3. **Box lifetime.** Survive provider auto-pause (restart the crate server on resume), an
   optional crate-side idle destroy (never a pause: pausing risks a key-bearing
   auto-snapshot), and a running-Box list with a stop button.

## Verified Upstash platform facts

From the Upstash Box docs and pricing/FAQ pages (docs/box/overall/how-it-works,
upstash.com/pricing/box, upstash.com/box FAQ, checked December 3, 2026), plus crate's own
real-Box e2e (T5 PR4):

- **Billing is active-CPU-only.** An idle box costs nothing in CPU; paused boxes do not
  accrue CPU charges. Storage, INCLUDING SNAPSHOTS, is billed per GB-month on paid plans.
- **Auto-pause exists.** A standard box with no active commands pauses itself: after 1 hour
  idle on the free plan, 6 hours on paid plans. `keepAlive` disables pause entirely (and is
  unavailable on the free plan).
- **Pause stops processes.** The filesystem and environment survive; running processes do
  not. A paused box WAKES ON ITS OWN when a new request arrives (cold-start style, ~0.4 s),
  and resume re-runs the box's init command — but the sandbox SDK already owns `initCommand`
  on durable Boxes (it invalidates restored process records), so crate cannot use it to
  restart its server.
- **Pausing CAN leave an auto-snapshot behind.** Observed once across several dedicated
  pause/resume runs (named `sdk-v1-<size>-<uuid>`, appearing ~15-25 s after the pause), and
  the sandbox SDK names every snapshot it takes `sdk-v1-<size>-<uuid>`, so crate cannot tell
  an auto-snapshot from an explicit one by name alone. Any snapshot of a box carries that
  box's creation-time environment — for a session Box, the provider API keys. Treat every
  snapshot found after a pause as key-bearing: record its id, then delete it by id.
- **The SDK's pause call returns no snapshot id** (`Promise<void>`), so an auto-snapshot can
  only be found by listing the account's snapshots and reconciling against recorded ids.
- **Snapshots and Boxes are independent.** A snapshot survives its source Box being deleted
  (Upstash blog walkthrough); a Box created from a snapshot is a full clone.
- **A snapshot persists its source Box's creation-time environment** (crate e2e, T5 PR4).

## Refresh

Three triggers, one code path (`setupEnvironment` from T5, which already dedups concurrent
builds per registry and swaps the registry entry atomically):

- **Stale report.** Session start compares the checkout against the snapshot key; on mismatch
  the session takes the slow path (install + setup in its own Box) and reports `stale`. T6
  consumes that report: recompute the key parts for the branch's CURRENT head and start a
  background rebuild. The session is already running; the rebuild only affects later sessions.
- **Key change.** The branch moved or a lockfile changed: the new key misses the registry and
  the next session start builds (T5 behavior).
- **Manual refresh.** A host action with a **force flag**: rebuild for the current branch head
  even when the key matches (rotted apt caches, toolchain). Without force, a matching ready
  entry is reused. Same build, same swap.

**Per-branch pointer.** The registry gains a `branches` map: `repo#branch` → the latest READY
snapshot key for that branch. Session start resolves the exact key first; on a miss it starts
from the branch's latest ready snapshot and takes the slow path for what changed, instead of
blocking on a full build from scratch. Because the key contains the commit SHA, every push
makes a new key; the pointer is what keeps session starts fast between refreshes.

Rules carried from T5, unchanged: a rebuild never snapshots a session Box (creation env holds
session secrets and persists into snapshots — verified in T5 PR4); atomic swap stands (the
new snapshot is registered only when fully built); a failed refresh leaves the old entry
untouched, is logged with the reason, and retries on the next trigger, never on its own timer.

## Garbage collection

**The fallback compares against the snapshot's hashes, not the head's.** A branch-pointer
snapshot was built at an older commit and holds that commit's installed dependencies. The
registry entry therefore stores the lockfile and t3.json hashes of the commit it was BUILT
at, and the fallback marks the snapshot stale when the checked-out head differs from THOSE
hashes — comparing against the head's own key parts would trivially pass and leave stale
`node_modules`. An entry without stored hashes (pre-T6) is always treated stale. A dead
pointer entry is dropped and its id journaled (grace period) rather than re-probed at every
start.

**Journal, not memory.** One `snapshots.journal.json` next to the registry, same atomic-write
and corrupt-aside discipline as the registry (a corrupt journal moves to
`<path>.corrupt-<timestamp>` and GC continues empty; ids are validated on read: Upstash
snapshot ids are UUIDs, anything else is dropped from the journal, never passed to the API).

- **Every snapshot id is journaled the moment it is created** — the clone snapshot (S1) and
  the final snapshot (S2) alike — with its state: `building`, `ready`, `replaced`,
  `delete-pending`. A crash anywhere leaves the id in the journal, so no snapshot ever
  becomes an unrecorded orphan.
- **Intent before the swap.** Before the registry swap, the journal records the NEW id as
  ready-intent and the OLD id as `delete-pending` with a `deleteAfter` timestamp. The swap
  itself stays atomic on the registry; the journal is what makes the delete crash-safe.
- **Grace period.** A replaced snapshot is deleted only after
  `CRATE_SNAPSHOT_DELETE_GRACE_HOURS` (default 24): a session that read the old entry just
  before the swap must be able to finish starting from it. (Boxes are independent clones once
  created — see platform facts — so a started session is safe either way; the grace period is
  for the read-then-build race, and the pause/resume e2e verifies a running Box survives its
  snapshot being deleted.)
- **Retention cap.** Keep the latest `CRATE_SNAPSHOT_KEEP` (default 3) READY snapshots per
  repo+branch+provider+account. The commit SHA in the key makes a new snapshot per push, so
  without a cap every push costs storage forever. Overflow entries become `delete-pending`
  with the same grace period.
- **The sweeper only ever deletes ids from the journal** — crate-created, crate-recorded.
  Never a list-and-delete over the Upstash account (other snapshots on the account are the
  user's own, and the delete API treats a malformed request as delete-all).
  `deleteSnapshot` already refuses blank ids. The sweeper never calls `hasSnapshot`: on
  Upstash that probe creates a throwaway Box per call — far too costly for a periodic sweep.
  Delete failures stay journaled (due again immediately) and retry at server start and after
  every swap, up to 5 attempts, then a server-log warning names the id for manual deletion
  by id. A snapshot the provider reports as not found counts as deleted and is forgotten.
- **Crashed builds are collected too.** A `building` record older than 1 hour whose id no
  registry entry references means the build crashed between creating the snapshot and the
  swap; the sweeper marks it `delete-pending` (due now) and it leaves through the same
  one-id-at-a-time path. A `building` record that IS registry-referenced (a `markReady`
  failure after a successful swap) is never collected — that snapshot is live.
- **A failed delete never forgets the id.** Every delete call site (clone-snapshot cleanup,
  the registry-write failure path, the sweeper) marks the id `delete-pending`, due now, when
  the provider delete throws, and forgets it only after a successful delete. If journaling
  the final snapshot itself fails, the snapshot is deleted immediately; if that delete also
  fails, the id is journaled due now, and if even that fails a warning names the id.
- **Single-process assumption.** The registry and journal locks are in-process only: one
  crate server owns one crate home. Two servers against the same home can overwrite each
  other's files. (The service model already runs one server per base directory.)
- **The journal is optional at the seam, but GC requires it.** `setupEnvironment` and
  `startSession` accept a missing journal so the sandbox module stays usable standalone;
  without one, replaced snapshots are never queued and GC is off. The server wiring (PR4)
  always passes one.

## Box lifetime

**Idle policy: destroy, never pause.** The original rationale for a crate-side pause was
cost, but the platform facts remove it: idle CPU bills nothing. Worse, pausing a
secret-carrying Box is a key-leak risk: pausing CAN leave a platform/SDK auto-snapshot
behind (named `sdk-v1-<size>-<uuid>`), and any such snapshot carries the Box's creation-time
environment — the session's API keys (restore-verified in the pause/resume e2e). The
observed behavior is inconsistent (one auto-snapshot across several dedicated runs, with
~15-25 s of lag), so the design assumes the worst: EVERY session Box carries secrets, so
crate never pauses one. `CRATE_IDLE_STOP_MINUTES` (default 0 = off) DESTROYS an idle Box (INERT TODAY, T26f: no busy probe is wired, so the option changes nothing and the server logs that at start; SPEC addendum 9 keeps idle destroy off until one exists)
instead: the state that matters is safe, because T3 checkpoints are commits and session
Boxes are built from the secrets-free setup snapshot, and the next open starts a fresh Box.
The idle test is BOTH signals, not one: no browser tab attached at the gateway AND the
session server reporting no running turn or terminal (a lightweight status poll), and a
hard cap (`CRATE_IDLE_STOP_MAX_HOURS`, default 6) destroys even a Box with a stuck turn — a
forgotten turn must not pin a Box forever. Setting the timer well under 60 minutes also
beats the platform's own auto-pause (1 h free / 6 h paid), whose snapshot behavior is
outside crate's control; on the free plan auto-pause cannot be disabled (`keepAlive` is
paid-only), so the residual risk there is documented, not eliminated.

**Resume handling is still needed — for the platform's own auto-pause.** Even with crate
never pausing, Upstash pauses an idle Box after 1–6 h, and processes die. The BoxLifecycle
service therefore owns resume: when a session is opened (or a gateway request hits a paused
Box, which wakes the Box automatically), it checks the crate server's health and restarts it
with the same command and the session's secrets re-injected from the host (secrets live in
the Box's creation env and survive pause, but a dead process must be re-spawned). The
platform re-runs the box's initCommand on resume, which the SDK uses to invalidate restored
process records, so no stale process comes back. After a platform auto-pause, BoxLifecycle
also lists the account's snapshots once and journals+deletes any `sdk-v1-*` auto-snapshot
the pause left behind (the sweeper only ever touches ids it recorded from that listing —
never a bulk delete).

**BoxLifecycle service** (host): a registry of live session Boxes — session/thread id →
provider box id, repo, branch, createdAt, lastActivity, state — **persisted to disk** with the
same atomic-write discipline as the snapshot registry. At server start it reconciles by its
own recorded ids: each recorded Box is re-connected by id (provider connect/list by id, never
the hasSnapshot probe); Boxes the provider no longer has are dropped, and sessions pointing at
them start fresh Boxes. Activity signal: gateway tab attach/detach and proxied requests
(a forgotten long-running turn does not count as activity — see the hard cap above).

**Explicit stop.** The UI's stop button DESTROYS the Box (confirm dialog: uncommitted work
that was never checkpointed is lost; T3 checkpoints are commits, so committed work is safe).
The next open starts a fresh Box from the snapshot. Deleting a session destroys its Box too.

**Running-Box list.** Server endpoint listing the BoxLifecycle registry (session/thread id,
repo, branch, state running/paused, createdAt, lastActivity) plus a stop action per entry.
Names and times only, never secrets. UI: a "Boxes" section in settings with a stop button per
Box; paused Boxes show as paused.

## PRs

1. This design doc.
2. **Pause/resume e2e on a real Box first** (small Boxes, every created id journaled and
   deleted after): pause kills a started process, env survives, the preview URL still
   resolves after resume (verified with a real HTTP server, which is dead after resume), a
   running Box survives its snapshot being deleted, and any auto-snapshot the pause leaves
   behind is journaled, restore-checked for the secret (md5, since the SDK redacts values
   in output) and deleted by its recorded id; the test ends only when the account holds
   nothing it created. Plus `pause`/`resume` in the seam (idempotent, wake-on-command, real
   - memory providers) and the seam-level rule that a Box created with secrets can NEVER be
     snapshotted (a snapshot persists the creation env into every restore).
3. Refresh + GC: journal, per-branch pointer, stale-report consumer, manual refresh with
   force flag, grace period, retention cap, delete-after-swap sweeper.
4. BoxLifecycle service (persisted registry, start-time reconcile, resume-restart, optional
   idle DESTROY with busy signal and hard cap) +
   running-Boxes endpoint + settings UI with stop button.

**PR 4 status.** Split in two. 4a (this PR): seam `CrateBox.id`, `provider.connect(id)`,
read-only `provider.listSnapshotIds()`, and the `BoxLifecycle` service (persisted registry,
reconcile by recorded id, `ensureRunning` with caller-supplied health/restart callbacks, idle
DESTROY with busy signal and hard cap). 4b (next, needs the session
integration that does not exist yet): the composition root that creates session Boxes, the
server-start `sweepSnapshots` + `reconcile` calls, the running-Boxes endpoint and the settings
stop button. The sandbox module has no caller in the server today, so wiring it first would
mean inventing the session-start integration inside a lifecycle PR.

**4b status (scoped).** Done: `sandbox/SandboxRuntime.ts`, the composition root (provider, snapshot
registry and journal, `BoxLifecycle`, all under `<stateDir>/sandbox`), with `startup()`,
`listBoxes()` and `stopBox()`. The server calls `startup()` once after recovery, in the
background, only when `UPSTASH_BOX_API_KEY` is set (it deletes journaled snapshots that are due
and reconnects recorded Boxes by id; it never lists or bulk-deletes). Idle destroy stays off
until the session integration (T7) supplies a busy probe. Not done: the running-Boxes endpoint
and the settings stop button (they need the UI/RPC work and a session that creates Boxes, T7).

No account-wide snapshot listing or sweep exists in crate. Idle Boxes are destroyed, so a
platform auto-pause is rare, and an unrecorded snapshot is not crate's to delete (a user
snapshot is indistinguishable from an auto-snapshot). Crate deletes only ids it journaled at
creation. If an auto-snapshot ever appears it is for the user to check by hand.

Lifecycle rules from review: reconcile and ensureRunning drop a record only on not-found (any
other connect error keeps the Box tracked and is surfaced); `register` destroys a Box whose id
cannot be tracked; `beforeDestroy` (checkpoint) failure keeps an idle Box, only the hard cap
overrides; activity (`touch`) is held in memory and written with the next registry change;
`ensureRunning` reports `unhealthy` when the server is down and there is no restart hook;
`idleStopMs > 0` requires an `isBusy` probe.
