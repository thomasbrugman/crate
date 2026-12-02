# Crate: cloud-first T3 Code

Status: draft, from the user's answers on 2026-12-02. Base: pingdotgg/t3code v0.1.13 (stable, 2026-11-26).

## Goal
Keep the T3 Code web UI and server. Run agent sessions in cloud Boxes instead of on the host. Starting a session on a repo is fast because the repo's Environment is cached.

## Decisions
1. **Cloud-first.** UI and server stay on the Host. Sessions and worktrees run in Boxes. The Host keeps credentials, unless the SDK can safely store them in the cloud (open question, see below).
2. **Providers.** Through opencoredev/sandbox-sdk (https://github.com/opencoredev/sandbox-sdk). Upstash Box first, more providers later behind the same interface. Local Docker or in-process only for tests.
3. **Cached Environment.** On "set up repo": create a Box, clone, install, run the setup script, take an Environment snapshot. New sessions start from the snapshot. Refresh when the Snapshot key changes (lockfile hash) or on demand. Reference behaviour: Codex cloud environments, Cursor Cloud, Devin.
4. **Auth.** API keys only, for every Harness, including Claude Code and Codex. No subscription OAuth (Anthropic's terms restrict routing subscription credentials through third-party products: https://code.claude.com/docs/en/legal-and-compliance). Revisit only if the owner gets an agreement with Anthropic. Keys are injected per session and never saved in snapshots.
5. **Self-hosting.** Like T3 Code today: a `crate` CLI starts the server and opens the web UI; `crate serve` runs headless. No hosted URL. Desktop app later. Mobile deferred.
6. **Upstream sync.** A script fetches the newest stable pingdotgg/t3code tag (not nightlies), merges it into a sync branch, opens a PR. The owner resolves conflicts in the PR.
7. **Branding.** Cardboard crate mascot and name, applied after v1, once the owner supplies the assets.

## Non-goals (v1)
Mobile apps, desktop app, hosted multi-tenant service, subscription OAuth.

## Open questions
- Can sandbox-sdk or Upstash store harness credentials in the cloud, so the Host holds none?
- Does Upstash Box snapshot support the size of a typical repo install, and what does it cost?
- How are secrets handed to a Box without landing in its filesystem snapshot?
