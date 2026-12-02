# Crate: cloud-first T3 Code

Status: draft, from the user's answers on 2026-12-02. Base: pingdotgg/t3code v0.1.13 (stable, 2026-11-26).

## Goal
Keep the T3 Code web UI and server. Run agent sessions in cloud Boxes instead of on the host. Starting a session on a repo is fast because the repo's Environment is cached.

## Decisions
1. **Cloud-first.** UI and server stay on the Host. Sessions and worktrees run in Boxes. The Host keeps credentials, unless the SDK can safely store them in the cloud (open question, see below).
2. **Providers.** Through opencoredev/sandbox-sdk (https://github.com/opencoredev/sandbox-sdk). Upstash Box first, more providers later behind the same interface. Local Docker or in-process only for tests.
3. **Cached Environment.** On "set up repo": create a Box, clone, install, run the project's existing setup script from `t3.json` (the same one T3 Code runs for new worktrees, see docs/user/t3-json.md; crate adds no separate setup script), take an Environment snapshot. One snapshot per repo and Snapshot key. New sessions start from the snapshot, then only `git fetch` and check out the session's branch; no install and no setup script run per session (one Box per session, so no per-session worktree to set up). The setup script runs only when the snapshot is built or refreshed (lockfile hash change or manual refresh). Refresh when the Snapshot key changes (lockfile hash) or on demand. Reference behaviour: Codex cloud environments, Cursor Cloud, Devin.
4. **Auth.** API keys only, for every Harness, including Claude Code and Codex. No subscription OAuth (Anthropic's terms restrict routing subscription credentials through third-party products: https://code.claude.com/docs/en/legal-and-compliance). Revisit only if the owner gets an agreement with Anthropic. Keys are injected per session and never saved in snapshots. API keys live on the Host only; no cloud storage of keys (owner decision: leak risk).
   - Private repos: the Host holds a per-repo, fine-grained GitHub token, injected per session, never saved in snapshots.
   - Each Box runs its own crate server (with the harness, Git and checkpoints), and the host UI connects to it as a remote environment through a host-side gateway that adds the Upstash bearer header (see docs/crate/design/T3-session-in-box.md). A snapshot holds the repo checkout, installed dependencies, the harness install and setup script results. It holds no credentials, no session history and no running processes.
5. **Self-hosting.** Like T3 Code today: a `crate` CLI starts the server and opens the web UI; `crate serve` runs headless. No hosted URL. Desktop app later. Mobile deferred.
6. **Upstream sync.** A script fetches the newest stable pingdotgg/t3code tag (not nightlies), merges it into a sync branch, opens a PR. The owner resolves conflicts in the PR.
7. **Branding.** Cardboard crate mascot and name, applied after v1, once the owner supplies the assets.

## Box lifetime and cost
- Idle auto-stop defaults to 30 minutes and is configurable per provider. Upstash Box itself stops after an hour; crate's shorter default protects cost.
- Snapshot expiry and Box limits differ per provider, so defaults come from the provider adapter.
- The UI lists running Boxes with a stop button.

## Non-goals (v1)
Mobile apps, desktop app, hosted multi-tenant service, subscription OAuth.

## Open questions
- Does Upstash Box snapshot support the size of a typical repo install, and what does it cost?
- How are secrets handed to a Box without landing in its filesystem snapshot (env vars at exec time versus files)?
- Setup scripts are run by the server in a terminal, not by a harness. T3's Full-access gate only skips them for agent-initiated worktrees, so it does not apply to Box snapshot builds, which the user starts. Confirm no other T3 trigger (`runOnWorktreeCreate`, `runOnSettle`) should run in a Box.
