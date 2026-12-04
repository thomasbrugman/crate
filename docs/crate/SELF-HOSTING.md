# Self-hosting crate

crate runs on your own machine or server. There is no hosted URL. This page says what works today and what does not yet, so you know what to expect.

## Status

- **Works now:** the crate server and web UI, run from a laptop or a server, with agent sessions on that same machine (this is T3 Code behavior, unchanged).
- **Built, not yet connected end to end:** the cloud pieces (Box provider, repo snapshots, credential store, host gateway, session server inside a Box). They are tested, and several were checked against a real Upstash Box, but the server does not yet start a session in a Box from the UI. That needs the remaining wiring tickets (T6 part 4b, T7, and the session step of T3). Until then, nothing here spends Upstash money unless you run the tests that say they use a real Box.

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

| Variable              | Used for                                                                                                           |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `T3CODE_HOME`         | Data directory (same as `--base-dir`).                                                                             |
| `T3CODE_LAN`          | Same as `--lan`.                                                                                                   |
| `UPSTASH_BOX_API_KEY` | Upstash Box account key. Read from the server's environment only. Needed for cloud sessions.                       |
| `GITHUB_TOKEN`        | Set by crate inside a session Box when a token is saved for the repo. Do not set it yourself on the host for this. |

## Provider keys

crate uses **API keys only**, for every harness (Anthropic and OpenAI). It does not use subscription logins (Claude or ChatGPT sign-in).

- Keys stay on the host, in the server's secrets directory under the data directory (directory mode 0700, files mode 0600). They are never stored in the cloud.
- A key is handed to a session Box when the session starts, as a Box secret. It is not written into the Box's files, and Boxes that hold secrets are never snapshotted.
- For private repos, save a fine-grained GitHub token for that repo only (read access to contents is enough for cloning; add write if the agent should push). The token goes to the session the same way.
- There is no settings screen for keys yet. Until the UI exists, the store is used by the server code only (see [credential design](design/T4-credentials.md)). OS keychain support is not built; the file store has the same trust level as the rest of the host's secrets.

## Upstash Box account

1. Create an Upstash account and a Box API key.
2. Put the key in `UPSTASH_BOX_API_KEY` for the server process.
3. Cost: Boxes bill while they run, and snapshots bill for storage until deleted. Idle destroy of session Boxes is inert until a busy probe exists (SPEC addendum 9): `CRATE_IDLE_STOP_MINUTES` is read, but without a probe it changes nothing and the server logs a line saying so at start. The hard age cap (`CRATE_IDLE_STOP_MAX_HOURS`, default 6 hours) does destroy old Boxes. crate deletes only the snapshot ids it recorded itself. Check your Upstash dashboard for anything you made by hand.

## Staying current with upstream

`node scripts/upstream-sync.ts` (lands with PR #25, T8) shows the next stable T3 Code release and which files would conflict. `--apply` opens a sync PR on your crate repo. See [T8 in TICKETS](TICKETS.md).

## Known gaps

Still says "T3 Code" in places (server messages, GNOME and GPO names, some locale files). `t3` appears in some CLI docs. No release builds or installers for crate yet, so run it from a checkout.
