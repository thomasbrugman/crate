# Self-hosting crate

crate runs on your own machine or server. There is no hosted URL. This page says what works today and what does not yet, so you know what to expect.

## Status

- **Works now:** the crate server and web UI, run from a laptop or a server, with agent sessions on that same machine (this is T3 Code behavior, unchanged).
- **Cloud sessions are wired end to end:** pick "Cloud box" on the new-thread screen and the first send starts a Box for the project's GitHub branch. If the project has no environment snapshot yet, the "Set up this project" button runs the setup agent and builds one after you approve its t3.json. Settings, Cloud box lists the running Boxes and stops them; a Box signed in with a ChatGPT account is marked as such. Codex can run on the owner's ChatGPT account via a device sign-in (see Provider keys). The paths are tested against the in-memory provider; a final smoke test against a real Upstash Box runs before a release.

## Run the server

```
crate                 # start the server and open the web UI
crate serve           # start the server, no browser (for a server or headless machine)
```

Useful flags for `crate serve`:

| Flag                | What it does                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `--port <n>`        | HTTP and WebSocket port.                                                                              |
| `--host <addr>`     | Interface to bind, for example 127.0.0.1 or a Tailnet IP. Check `crate serve --help` for the default. |
| `--lan`             | Accept connections from your local network and tailnet.                                               |
| `--tailscale-serve` | Publish through Tailscale Serve (HTTPS).                                                              |
| `--base-dir <dir>`  | Data directory (same as `T3CODE_HOME`). Keep it private.                                              |

Exposing the server beyond this machine: pair other devices with `crate pair`, and do not bind to a public address without a reverse proxy and TLS in front. See [CLI reference](../user/cli.md).

## Environment variables

These keep the upstream `T3CODE_*` names on purpose (they are part of the server's existing contract).

| Variable                   | Used for                                                                                                                                                                                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `T3CODE_HOME`              | Data directory (same as `--base-dir`).                                                                                                                                                                                                                |
| `T3CODE_LAN`               | Same as `--lan`.                                                                                                                                                                                                                                      |
| `CRATE_BOX_CAP`            | Maximum running Boxes; a start over the cap is refused with a message. Default 5.                                                                                                                                                                     |
| `CRATE_BOX_WARN_AT`        | A start shows a cost warning at this many running Boxes, at most once per hour. Default 4.                                                                                                                                                            |
| `CRATE_BOX_SERVER_COMMAND` | Command that starts the crate server inside a session Box, listening on port 3773. Required: without it a cloud start answers "No crate server command is configured for the box". Run as-is in the Box, so set it only from trusted operator config. |
| `UPSTASH_BOX_API_KEY`      | Upstash Box account key. Read from the server's environment only. Needed for cloud sessions.                                                                                                                                                          |
| `GITHUB_TOKEN`             | Set by crate inside a session Box when a token is saved for the repo. Do not set it yourself on the host for this.                                                                                                                                    |

## Provider keys

Claude Code in a Box needs an Anthropic API key. Codex in a Box uses an OpenAI API key by default, or the owner's ChatGPT account: pick "ChatGPT account" under Codex sign-in in Settings, Cloud box. A saved OpenAI API key is used first while one is saved. Subscription logins are not used for Claude.

- Add and remove keys in Settings, Cloud box. Keys stay on the host, in the server's secrets directory under the data directory (directory mode 0700, files mode 0600). They are never stored in the cloud, and a saved key is never shown again.
- A key is handed to a session Box when the session starts, as a Box secret. It is not written into the Box's files, and Boxes that hold secrets are never snapshotted.
- With the ChatGPT method, starting a Box shows a sign-in link and a one-time code in the app; approving them in the browser signs the Box's Codex in. This needs device-code sign-in turned on in the owner's ChatGPT security settings. A Box whose sign-in is not approved is destroyed when the code expires.
- A Box that holds a ChatGPT sign-in is never snapshotted or paused. The sign-in file stays inside the Box; the server never reads it, and destroying the Box deletes it. Destroying does not revoke the session at OpenAI: after stopping such a Box, disconnect the session in ChatGPT settings, Security.
- For private repos, save a fine-grained GitHub token for that repo only, also in Settings, Cloud box (read access to contents is enough for cloning; add write if the agent should push). The token goes to the session the same way.
- OS keychain support is not built; the file store has the same trust level as the rest of the host's secrets (see [credential design](design/T4-credentials.md)).

## Upstash Box account

1. Create an Upstash account and a Box API key.
2. Put the key in `UPSTASH_BOX_API_KEY` for the server process.
3. Cost: Boxes bill while they run, and snapshots bill for storage until deleted. Session Boxes are small; the setup button's agent Box is large but runs for minutes, so a setup costs cents on pay-as-you-go billing. Idle destroy of session Boxes is inert until a busy probe exists (SPEC addendum 9): `CRATE_IDLE_STOP_MINUTES` is read, but without a probe it changes nothing and the server logs a line saying so at start. The hard age cap (`CRATE_IDLE_STOP_MAX_HOURS`, default 6 hours) does destroy old Boxes - first checkpointing uncommitted work to a `crate-checkpoint/<box id>` branch on the repo (next section). crate deletes only the snapshot ids it recorded itself. Check your Upstash dashboard for anything you made by hand.

### Checkpoint branches

When the age cap destroys a running Box, crate first pushes the Box's working tree to a `crate-checkpoint/<box id>` branch on the project's GitHub repo, so uncommitted work survives. These branches accumulate and are never deleted automatically. Delete them by hand when you have picked up the work, either on GitHub's branches page or with `git push origin --delete crate-checkpoint/<box id>`. The stop button skips the checkpoint and deletes the Box outright.

## Staying current with upstream

`node scripts/upstream-sync.ts` (lands with PR #25, T8) shows the next stable T3 Code release and which files would conflict. `--apply` opens a sync PR on your crate repo. See [T8 in TICKETS](TICKETS.md).

## Known gaps

Still says "T3 Code" in places (server messages, GNOME and GPO names, some locale files). `t3` appears in some CLI docs. No release builds or installers for crate yet, so run it from a checkout. Per-Box subdomain isolation is deferred (SPEC addendum 12): Box pages share one origin behind the existing CSRF and origin checks today, and per-Box subdomains are a launch blocker - they must land before anyone other than the owner uses crate.
