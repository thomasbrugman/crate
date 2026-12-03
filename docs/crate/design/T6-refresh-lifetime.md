# T6: Snapshot refresh and Box lifetime

Ticket: `docs/crate/TICKETS.md` T6. Builds on T5 (snapshot registry, setup pipeline, session
start) and the T16 gateway. This is the design; implementation lands in three PRs (see PRs).

## What T6 adds

1. **Refresh.** Rebuild the environment snapshot when it is stale or on demand, in the
   background, never blocking a session.
2. **Garbage collection.** Delete the snapshots a rebuild replaces. Upstash keeps snapshots
   until explicitly deleted, so every replaced snapshot is cost and clutter until we delete it.
3. **Box lifetime.** Pause idle session Boxes (30 min default, configurable), list running
   Boxes in the UI, stop a Box explicitly.

## Refresh

Three triggers, one code path (`setupEnvironment` from T5, which already dedups concurrent
builds per registry and swaps the registry entry atomically):

- **Stale report.** Session start compares the checkout against the snapshot key; on mismatch
  the session takes the slow path (install + setup in its own Box) and reports `stale`. T6
  consumes that report: recompute the key parts for the branch's CURRENT head and start a
  background rebuild. The session is already running; the rebuild only affects later sessions.
- **Key change.** The branch moved or a lockfile changed: the new key simply misses the
  registry and the next session start builds (T5 behavior). No extra work here.
- **Manual refresh.** A host action (`crate` CLI subcommand and a settings UI button, same
  endpoint) that force-rebuilds for the current branch head even when the key matches, for
  when the cached environment itself rotted (apt caches, toolchain). Same build, same swap.

Rules carried from T5, unchanged:

- A rebuild never snapshots a session Box. Session Boxes hold session secrets in their
  creation env and Box snapshots persist creation env into every restore (verified on a real
  Upstash Box, see T5-snapshot.md). Only the clone Box (token in a /tmp file, scanned before
  snapshot) and the build Box (no secrets) are snapshotted.
- Atomic swap stands: the new snapshot is registered only when it is fully built; sessions
  never see a half-built snapshot. A failed refresh leaves the old entry untouched and is
  logged with the reason; it retries on the next trigger, never on a timer of its own.

## Garbage collection

- On a successful swap, the replaced snapshot id moves to a **pending-deletes** file next to
  the registry (`snapshots.pending-deletes.json`, same directory, same atomic-write discipline
  as the registry). A sweeper deletes each listed id through `provider.deleteSnapshot` and
  removes it from the file; failures stay listed and are retried at server start and after
  every successful swap. Deleting after the swap (not before) keeps a session that just read
  the old entry startable.
- **Crate only ever deletes snapshot ids it created and recorded itself** — from the pending-
  deletes file or the registry. Never a list-and-delete sweep over the Upstash account: other
  snapshots on the account are the user's own, and the delete API treats a malformed request
  as delete-all. `deleteSnapshot` already refuses blank ids.
- No time-based expiry for now: snapshots are keyed by content, a still-referenced snapshot is
  cheap, and `hasSnapshot` probes cost a throwaway Box each on Upstash. A TTL can be added
  later behind `CRATE_SNAPSHOT_TTL_DAYS` if storage ever matters.

## Box lifetime

New host-side **BoxLifecycle** service. It owns a registry of live session Boxes
(session/thread id → box handle, repo, branch, createdAt, lastActivity, state) and a sweeper
on a 1-minute tick:

- **Activity signal.** The T16 gateway holds a Box connection only while a browser tab is
  attached, so "attached tab" is the honest activity signal: every gateway attach and every
  proxied request updates `lastActivity`. Terminal output without an attached tab does not
  count (a forgotten long-running turn must not keep a Box alive forever).
- **Idle pause.** A session Box with no activity for `CRATE_IDLE_STOP_MINUTES` (default 30, 0
  disables) is **paused**, not destroyed. Upstash pauses durable Boxes after an hour on its
  own; crate's shorter default protects cost. Pausing keeps the crate server process and the
  checkout exactly as they were; reopening the session resumes the Box in place. The seam
  gains `pause()`/`resume()` on `CrateBox` (Upstash durable Boxes support both; the memory
  provider fakes them for tests).
- **Explicit stop.** The UI's stop button **destroys** the Box (with a confirm: uncommitted
  work that was never checkpointed is lost; T3 checkpoints are commits, so committed work is
  safe). The next open of the session starts a fresh Box from the snapshot. Destroy also
  happens automatically for a Box whose session was deleted.
- Setup Boxes (clone/build) are never tracked: they live for minutes and always destroy
  themselves in a finally.

Pause keeps a Box with session secrets in its env on Upstash's infrastructure while paused.
That is the same exposure as a running Box and the documented session trust model; the
alternative (snapshot + restore) is forbidden by the no-session-snapshot rule.

## Running-Box list and stop button

- Server endpoint: list the BoxLifecycle registry (session/thread id, repo, branch, state
  running/paused, createdAt, lastActivity) and a stop action per entry. Names only, never
  secrets; the endpoint needs no provider access beyond the handles the service already holds.
- UI: a "Boxes" section in settings lists them with a stop button each (confirm dialog). A
  paused Box shows as paused; stopping is destroy.

## PRs

1. This design doc.
2. Refresh + GC: pending-deletes file, sweeper, stale-report consumer, manual refresh
   endpoint, delete-after-swap. Tests: swap deletes the old id, failed deletes retry, stale
   report triggers exactly one background build, registry untouched on build failure.
3. Box lifetime: `pause`/`resume` in the seam (real + memory providers), BoxLifecycle service,
   idle sweeper, activity hooks in the gateway. Tests: idle box paused at the threshold,
   activity resets the timer, disabled at 0, destroy on explicit stop.
4. Endpoint + settings UI list with stop button.
