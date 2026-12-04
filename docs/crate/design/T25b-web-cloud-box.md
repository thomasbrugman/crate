# T25b: web, starting a thread in a cloud box (design, before code)

Status: proposal for review, docs only. Follows design/T25-cloud-thread.md and design/T26-running-boxes.md. Server side is merged (start, list, stop, cap, gateway mount, credential header). Nothing can start a real Box from the UI yet: every start answers `noSnapshot` until T25c builds snapshots and the Box server command is configured.

## What the web has today

- The "Run on" selector (`BranchToolbarEnvironmentSelector`) lists environments the client is already connected to, plus "Add to another machine". A new thread needs an environment id.
- Draft routing (`useDraftEnvironmentRouting`) decides the environment for a draft thread.
- A remote environment is registered through the client runtime's connection registry (`EnvironmentRegistry.register`) with a `BearerConnectionTarget` (an http base URL plus a bearer credential obtained by `bootstrapRemoteBearerSession`).
- client-runtime has commands for list and stop (T26b) but none for start yet.

## Proposal

1. **Client command.** `cloudSessionsStart` in client-runtime (settings-write scope, added to the permissions test), same shape as list and stop.
2. **Choice.** A "Cloud box" item in the "Run on" selector, shown only when the current environment is connected and the project has a GitHub repo and branch. Picking it does not start anything. It marks the draft as a cloud draft (draft store field `cloudBox: true`, saved with the draft, cleared by choosing another target). Start happens when the owner sends the first message, as for any thread, so there is one confirm point and no Box exists before it.
3. **Start on send.** For a cloud draft, send calls `cloudSessionsStart` with repo, branch and the thread's provider driver. The answers map to messages and nothing is created unless the answer is `started`:
   - `harnessUnavailable`: "This provider cannot run in a cloud box yet" (Claude Code and Codex only).
   - `missingKey`: "Add your {Anthropic|OpenAI} API key in Settings" with a link to the Cloud box page. No fallback to the Host.
   - `noSnapshot`: "This project has no environment snapshot yet" with the setup button (T25c). Until T25c the button is absent and the message says setup is not available yet.
   - `capReached`: "N of CAP cloud boxes are running. Stop one in Settings, Cloud box" with a link.
   - `notConfigured`: "Cloud boxes are not set up on this host" (names the missing key or server command).
   - `started` with `costWarning`: a toast "N boxes running, keep an eye on costs", once.
   - A thrown `CloudSessionError`: the fixed message from the contract.
4. **Box as environment.** After `started`, register `/box/<sessionId>/` on the Host's own origin as a connected environment, then create the thread on it. The gateway adds the Box credential header on HTTP and WebSocket, so the browser holds no Box secret. What must be checked in code before building (open, see questions): how the client opens a session on a remote environment without a pairing credential, because the Box server authenticates the gateway through the credential header, not through a pairing token. The two ways are (a) a registration kind for "Host gateway" targets that skips the bearer bootstrap and relies on the gateway, or (b) the Host mints a short-lived pairing credential in the Box through the gateway and the client uses the normal bearer bootstrap. (a) is smaller and keeps secrets off the client; it needs the connection layer to accept a target whose auth is the gateway's. I recommend (a).
5. **Listing and reopen.** Cloud environments show under their repo with a "cloud box" label and the Box status. Opening one after a Host restart calls `cloudSessions.reopen` (T26c) first. Until T26c is merged, the thread shows the connection error as for any unreachable environment.
6. **Stop and archive.** Stop stays in Settings (T26b). Archiving a cloud-Box thread shows a confirm that says the Box keeps running and costs money until it is stopped, with a checkbox "Stop the box too" that is off by default (a stop loses a running turn and deletes the Box, so it is never silent). With it on, archive calls `cloudSessions.stop` for that Box after the archive and shows the stop result; a failed stop leaves the thread archived and the Box listed, with the message from the contract. The Box list in Settings shows whatever is still running.
7. **A draft that reads as cloud.** While Cloud box is chosen the draft shows it: the selector label reads "Cloud box", the send button tooltip says "Starts a cloud box", and the composer strip shows the repo and branch the Box will use. Choosing another target clears it.

### How long a forgotten Box can run

The cap bounds how many Boxes run (default 5), not for how long. Checked in code: `BoxLifecycle.idleSweep` holds the hard age cap (`CRATE_IDLE_STOP_MAX_HOURS`, default 6 h) and the opt-in idle destroy, but **nothing calls `idleSweep` today**, so no Box is ever stopped automatically. A forgotten Box runs until the owner stops it in Settings. Idle destroy itself also needs a busy probe that does not exist yet.

Before a start can be real (T25c), a small server change schedules the sweep with the hard age cap on (a timer in the server layer, every few minutes, destroy by recorded id, failures logged and retried). That is its own PR (T26d), proposed here so that it lands before Boxes can start. Until then the cost warning (at 4 running, at most hourly) is the only nudge, and SELF-HOSTING (T27) says that Boxes are never stopped automatically and what the age cap does once the sweep exists.

## What is tested without a real Box

Pure logic with unit tests: the answer-to-message mapping (every `CloudSessionStartResult` kind and each error reason), the draft-state rules for choosing and clearing Cloud box, the archive confirm (default off, stop only when ticked, a failed stop keeps the Box listed), and the selector's item list (hidden without a repo, hidden when disconnected). The server side already has in-memory-provider tests. The registration of the gateway target gets a client-runtime test against the registry with a fake descriptor fetch. Component behavior that needs a browser test is listed in the PR if added.

Not tested here, only by the smoke test later: a real Box answering through the gateway, and a turn running in it.

## Not in this ticket

The setup button and snapshot build (T25c), reopen (T26c), per-Box subdomain isolation (launch blocker, SPEC addendum 12), idle destroy, subscription logins (T29).

## Reviewer answers

Start on first send, with a draft that visibly reads as cloud. Gateway-authenticated registration (the browser holds no Box secret). Archive may leave the Box running only with the safeguard in point 6.
