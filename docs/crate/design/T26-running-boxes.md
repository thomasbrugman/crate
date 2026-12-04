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
