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

- Idle destroy is planned (30 minute default, configurable per provider) but is off today and stays off until a busy probe exists (see the UI wiring addendum, item 9). Upstash Box itself auto-pauses idle boxes (1 hour on the free plan, 6 hours on paid plans).
- Snapshot expiry and Box limits differ per provider, so defaults come from the provider adapter.
- The UI lists running Boxes with a stop button.

## Non-goals (v1)

Mobile apps, desktop app, hosted multi-tenant service, subscription OAuth.

## Open questions

- Does Upstash Box snapshot support the size of a typical repo install, and what does it cost?
- How are secrets handed to a Box without landing in its filesystem snapshot (env vars at exec time versus files)?
- Setup scripts are run by the server in a terminal, not by a harness. T3's Full-access gate only skips them for agent-initiated worktrees, so it does not apply to Box snapshot builds, which the user starts. Confirm no other T3 trigger (`runOnWorktreeCreate`, `runOnSettle`) should run in a Box.

## UI wiring (addendum, 2026-12-04)

Decisions from the owner's answers on 2026-12-04. Scope: make cloud sessions reachable from the app. Tickets T24 to T27, optional T28.

1. **Cloud box settings category.** One new Settings category, "Cloud box". It holds the keys screen and the running-Boxes list. The "Cloud box" choice on the new-thread screen is the only other entry point. No command palette entry, no mobile (non-goal).
2. **Keys.** Anthropic key, OpenAI key, and GitHub tokens. The Upstash Box key stays an environment variable (`UPSTASH_BOX_API_KEY`) and never appears on the screen, so the screen never holds the key that spends money. Keys live in the data-file credential store (no keychain). crate stays API-keys-only for every harness (decision 4 above); this addendum does not change that.
3. **GitHub token scope.** Each token has a scope: private repos only, public repos only, all, or specific repos (a list). The scope is crate's own mapping of token to repos. GitHub does not expose it for every token: a classic token reports `public_repo` vs `repo` in the `X-OAuth-Scopes` header, a fine-grained token reports no scopes and the endpoint that lists its repos is for GitHub Apps and org admins only. So the user sets the scope when adding a token (a classic token pre-fills public or all from the header), and should mirror what GitHub enforces. A session picks the most specific matching token: specific repos, then private-only or public-only, then all; ties go to the newest. No match means the session starts without a repo token. A one-time "check this token against this repo" is available on the user's click only. Whether a repo is private is decided by an anonymous public-visibility check when a cloud thread starts.
4. **Key display.** A saved key is never shown again. The screen shows "saved" with the last 4 characters, and Replace and Remove. No "test key" button for now (revisit if users ask).
5. **Harnesses.** Claude Code and Codex only. Other harnesses show "not available in cloud yet".
6. **Missing key.** Starting a cloud thread without the needed key is blocked with "add your Anthropic key in Settings" and a link. No fallback to running on the Host.
7. **First use of a project.** A cloud thread uses the project's repo and branch. When the project has no Environment snapshot, the app shows a prompt with a button. The button sends a standardized setup prompt to the owner's default provider. The agent runs in a Box with plenty of room (largest size the provider offers, to confirm with cost in the T25 review) and writes or fixes the repo's `t3.json` Setup script. The same script, with `runOnWorktreeCreate`, serves new local worktrees, so one script covers both. The script change is handed back as an uncommitted change in the project, never committed, with no follow-up nagging. crate then builds the snapshot from the script. The setup-prompt agent Box carries the owner's provider key, so it is never snapshotted and is destroyed afterwards; the snapshot is built from a separate, secret-free Box.
8. **Running Boxes.** Listed in the Cloud box category: name, repo, start time, status. Only Boxes crate started itself, matched by recorded id; still listed after a crate restart, with "unknown status" if the provider cannot be reached. Stop asks "sure?", says when a turn is running and will be lost, and deletes the Box (pausing can leave a key-bearing snapshot, see design/T6-refresh-lifetime.md).
9. **Cost guard.** No banner. Idle destroy stays off until a busy probe exists. A configurable cap on running Boxes, default 5. A configurable warning at 4 or more running Boxes ("N boxes running, keep an eye on costs"), shown at most once per hour.
10. **Box usage and cost** next to the existing token usage display, if the provider exposes the data (T28, optional, last, not blocking T24 to T27). Priced in dollars; display currency is configurable with a manual rate in settings (no outside rate source).
11. **Where the agent runs, and restarts.** The agent runs in the Box (design/T3-session-in-box.md, option A). The Host creates the Box, injects keys, and runs the gateway. A Host restart does not stop a turn running in a Box; the browser connection is lost until the thread is reopened. Requirement: on reopen, reconnect by recorded id, check the Box's crate server answers, restart it with secrets re-injected if not, and say so when processes died (a provider pause kills running processes). Today only the start-up reconcile is wired; the health check and restart step are not. Not yet proven on a real Box.
12. **Isolation.** One origin for Box pages with the existing CSRF and origin checks. Per-Box subdomain isolation is deferred and is a **launch blocker**: it must land before anyone other than the owner uses crate.
13. **Real-Box smoke test (approved, owner's login route).** One short run on a real Upstash Box, Codex, one trivial prompt, after T25 is merged. The owner cannot create OpenAI API keys, so the test signs Codex in with the owner's ChatGPT account through `codex login --device-auth` (needs device-code sign-in enabled in his ChatGPT security settings). **This test proves less than the shipped path:** crate injects an API key and runs `codex login --with-api-key` (HarnessLogin.ts), and the test does not exercise that. crate itself stays API-keys-only; the ChatGPT login is a one-off test. Conditions: a throwaway Box, never snapshotted, never paused, destroyed by recorded id with the official client, verified gone; auth.json is never read or copied out; the owner disconnects the session in ChatGPT settings afterwards. Because a platform auto-pause or auto-snapshot could capture auth.json even though crate never pauses, the test Box has a short hard time limit, is destroyed in a `finally`, and afterwards the Box handle is used to list snapshots and check that no `sdk-v1-*` auto-snapshot remains. That check only reports; deletes are limited to ids crate recorded itself. Also check, if cheap, that a turn started before a Host restart is still running afterwards. OpenAI sources: developers.openai.com/codex/auth (headless login), and the "Sign in with ChatGPT" page which limits plan-usage access to open-source and local personal projects. No source found that either allows or forbids this one-off test; it is the owner's own account and the official CLI.
