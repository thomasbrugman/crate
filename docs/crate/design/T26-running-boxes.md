# T26: running Boxes list, stop and cap

Status: split into T26a (server: list, stop, cap, warning; this PR), T26b (web: the list and the stop button in the Cloud box category) and T26c (reopen: health check and restart with secrets re-injected, SPEC addendum 11).

## T26a (server)

- `cloudSessions.list`: the Boxes crate recorded itself (`BoxLifecycle`), oldest first: session id, repo, branch, start time and a status. It never lists the provider account. The status is the recorded state (`running` or `paused`) when the provider answers for the recorded id within 5 seconds, and `unknown` when it does not (network down, id gone). So the list survives a crate restart and says so when the provider cannot be reached. The answer also carries the cap and the warning level so the screen can show them.
- `cloudSessions.stop`: takes a session id, finds the record, destroys the Box through its recorded id with the official client, drops the gateway entry, then connects by id once more and requires that the provider no longer has it. `stopped` means that check passed. An id with no record answers `notFound` and touches nothing. A failure (destroy refused, or the provider still has the Box) answers an error and leaves the record, so the Box stays listed and the owner can try again. The web "sure?" text always says a turn running in the Box is lost, because there is no busy probe yet (SPEC addendum 9) and a wrong "nothing is running" is worse than a cautious line.
- Cap: `CRATE_BOX_CAP`, default 5. A start answers `capReached` (with the cap and the running count) and creates nothing when that many Boxes are running. A paused Box does not count (it costs nothing to run). The check and the Box creation are one step under a lock, so two starts at once cannot both pass; starts therefore run one at a time. The cap is checked before the other start answers, so a user at the cap sees that first.
- Warning: `CRATE_BOX_WARN_AT`, default 4. A start that brings the running count to that level or higher returns `costWarning: { running }` on `started`, at most once an hour. The hour is kept in memory, so the first such start after a restart warns again.
- Both numbers come from the environment for now. A field in the Cloud box settings can write the same values later without changing the contract.
- Permissions: list and stop need the settings-write scope, like start (a list names repos that run with keys; stop destroys a Box).

Tests (`CloudBoxes.test.ts`, in-memory provider): empty list and defaults, options, the list equals the lifecycle records, `unknown` when the provider is unreachable, the cap refuses and starts nothing, two concurrent starts at cap 1 give one start, warning level and the hourly limit (test clock), a paused Box is not counted, stop destroys and verifies and drops the record and the gateway entry, a refused destroy keeps the record and answers an error, and no Box key means nothing is touched. The ws test covers the scope refusal for both new methods.

Stop verify (T26b follow-up): only a "not found" answer proves the Box is gone. A timeout or any other refusal puts the record back (and the gateway entry), so the Box stays listed, counted and stoppable. Tests: a verify that never answers (short injected timeout) and a 503-style refusal.

## T26b (web)

- Settings, Cloud box page, new section "Running cloud boxes" under the tokens: one row per recorded Box (repo, branch, status Running/Paused/Status unknown, how long it has been up), a Refresh button and a line "N of CAP boxes are running" (paused not counted; when at the cap it says new boxes are refused until one stops).
- Stop is two steps in the row: "Stop", then "Delete this box? Anything running in it is lost." with "Yes, stop it" and "Cancel". A failed stop says the box is still listed and the list is read again.
- Needs the same settings-write grant as the keys; without it the rows show but have no Stop button.
- Client commands `cloudSessionsList` (single flight) and `cloudSessionsStop` in client-runtime, in the permissions test.
- Pure helpers (`boxAgeText`, `boxCapText`) are unit tested. The screen itself has no component test here; it follows the keys section pattern and is checked by typecheck.

Not in this change: the reopen path (T26c).

## T26c (reopen): design, before code

Problem (SPEC addendum 11). After a Host restart the gateway registry (in memory) is empty and the per-Box credential is gone, so `/box/<id>/` answers nothing for a Box that is still running, and a Box whose server died (provider pause, crash) has no way back. Today only the start-up reconcile exists, and `BoxLifecycle.ensureRunning` has hooks (`isHealthy`, `restartServer`) that nothing supplies.

### Choice: derive the credential, do not store it

The credential is `HMAC-SHA256(hostKey, "crate-box-credential:" + sessionId)`, hex. `hostKey` is 32 random bytes kept in the host's existing server secret store (created on first use, never sent anywhere). After a restart the Host can compute the credential for any recorded session, so it never has to store one per Box and never has to ask a Box to change its credential.

Why not a new random credential per reopen: the Box has the old one in its creation-time environment, a process env override would need the Box server restarted while a turn may be running (that kills the turn), and the Host would still have to hand the new value to the Box. Why not store the credential per Box: a second place for a bearer to leak, and the T25 design already says it is never stored.

What this changes in code: `startCloudSession` takes a `credentialFor(sessionId)` function instead of generating random bytes, and picks the session id before the Box is created (it already builds the id after; the order moves, nothing else). Boxes started before this change keep working until stopped (their random credential is lost on restart, and reopen answers `unavailable` for them, see below). Nothing has started a real Box yet, so this is a clean cut.

### Reopen steps (`cloudSessions.reopen`, settings-write scope)

1. Find the record (no record: `notFound`, nothing touched).
2. Connect by recorded id. Not found: drop the record, answer `gone`. Other failure or timeout: `unreachable`, record kept.
3. Health check through the gateway-style request to the Box server with the derived credential (a cheap authenticated GET, 5 s timeout). Answers: re-add the gateway entry (`preview`, derived credential header), answer `ready` with `restarted: false`. A running turn is not touched.
4. Not answering: start the crate server again in the same Box with the same command and the working directory of the checkout (`startServerInBox`, same env as at start, `restarted: true`). Secrets are not sent again: the Box keeps the creation-time environment (provider key, repo token, credential), which the provider documents and the pause/resume e2e verified. If the server still does not answer within the ready timeout, answer `unhealthy`, keep the record and the Box, and leave the decision (Stop) to the owner.
5. `restarted: true` is returned so the page can say the processes in that Box died and any turn that was running is gone.

### Single flight and key rotation

- Reopen is single-flight per session id: a second reopen for a session that is already being reopened waits for the first and returns its answer. Two racing reopens of a dead Box would otherwise both start the server. Test: two concurrent reopens of a dead Box start the server once and both answer `ready` with `restarted: true`.
- Rotating `hostKey`: the Box keeps the credential from its creation-time environment, even across an in-place server restart, so after a rotation every running Box fails the health check (`unhealthy`) until it is stopped. Rotation therefore means "stop all Boxes, then rotate". It gets no separate mechanism in this round; if one is wanted it needs its own design.

### Limits and open points

- Box processes die on a provider pause. crate never pauses, but the platform may. Step 4 covers it; the page says so.
- "Creation-time environment survives a new process" is proven for pause/resume in the e2e but not for a fresh `box.start` after a server crash on a real Box. The real-Box smoke test can check it cheaply (kill the server process, reopen, look for the same credential header being accepted) and the test Box is throwaway. Until then a failure shows as `unhealthy`, not as a silent success.
- The gateway re-registration after a Host restart is lazy (on reopen) not eager: the start-up reconcile only checks the Box exists. An owner who opens an old thread triggers the reopen. A later step could re-register all at start-up.
- Derived credentials mean one leaked `hostKey` exposes every Box server. It is as sensitive as the saved provider keys, which the Host already holds; it stays in the same store and is never logged.

### Tests planned

HMAC credential is stable per session and differs across sessions and across host keys; start uses the derived credential for both the Box env and the gateway header; reopen with a healthy Box re-registers and starts nothing; reopen with a dead server restarts it once and says so; reopen of a Box the provider no longer has drops the record; reopen with an unreachable provider keeps the record; two concurrent reopens of a dead Box start the server once; a Box that stays unhealthy keeps its record and answers `unhealthy`; no Box key touches nothing; scope refusal in the ws test; no secret or credential in any answer or log line.

Reviewer answers: a derived credential is accepted (domain-separated HMAC, key in the same secret store); lazy re-registration is enough this round.
