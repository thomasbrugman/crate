# T3: run a session in a Box (design)

Status: proposal for review. No code yet.

## What T3 Code assumes today
`docs/internals/01_architecture.md`: the server owns provider processes, terminals, Git, checkpoints, durable state and project files, and "keeps execution in the environment that owns the workspace". Checkpoints are hidden Git refs, file views and diffs read the local checkout. Clients connect to one environment per connection (`05_remote.md`); SSH, Tailscale and Connect only change how a client reaches the server.

## Options
**A. Box as a remote environment (recommended).** Install and start a crate server inside the Box (`crate serve`), reach it through the sandbox-sdk preview URL, and have the host web UI connect to it as a remote environment, the way it connects to an SSH or Tailscale one. The agent harness, Git, checkpoints, terminals and files all run in the Box, unchanged. The host server stays the control point: it creates the Box, starts the server there with keys passed as SDK secrets (see T3-secrets-in-box.md), pairs the UI, stops the Box.
- Fits T3's execution-where-the-workspace-lives rule. No change to provider adapters.
- The Box environment's database (threads, checkpoints) lives on the Box disk. The snapshot is taken from the setup Box before any session, so snapshots hold no chat history. A session's history survives a pause/resume but is lost with the Box unless exported (open question).
- Needs: a crate server build available in the Box (built into the snapshot), inbound access to a Box port.

**B. Host server drives the harness in the Box over exec/stdio.** Per-adapter work (Claude has a `spawnClaudeCodeProcess` hook; Codex needs a stdio bridge). Git, checkpoints, diffs, terminals and file reads would still touch the host's filesystem, so each needs a remote-filesystem path. Large, touches many files. Not recommended.

## Plan for A, in small PRs
1. `BoxEnvironment` service (host): create a Box via `CrateSandboxProvider`, start `crate serve` there bound to a port, wait for readiness, return the preview URL and a pairing credential. Unit-tested against the memory provider with a stubbed process.
2. Add `preview(port)` and `start(command)` (long-running process) to the `CrateBox` seam.
3. Register the Box as a remote environment in the host (reuse existing pairing/connection code), show it in the environment list, and tear it down on stop.
4. Secret injection: API keys and the per-repo GitHub token passed as SDK secrets at Box creation (redacted from logs), never as plain process env, never as files, never in snapshots (T4, T3-secrets-in-box.md).

## Measured on a real Upstash Box
Create 9.2s, destroy 0.2s, exec round trip 160 to 355 ms, start a server and wait for its port 2.7s. Node 25 is preinstalled. Preview URLs return a bearer Authorization header: HTTP gets 401 without it and 200 with it (median 88 ms). WebSockets work only with the header set (93 ms to first message), not with a query-string token. Browsers cannot set that header, so the UI reaches a Box through a host gateway.

## Unknowns to settle with a real Upstash key (remaining)
- Whether T3's own client auth can share the Authorization header with Upstash's. Gateway rewrites it either way.
- How a crate build gets into the Box before a release exists (git clone + build in the setup script vs a tarball upload).
- Cold start time of a Box from snapshot with the server running.

Source: sandbox-sdk capabilities, https://sandbox-sdk.app/docs/reference/capabilities
