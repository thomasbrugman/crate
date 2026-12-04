# Crate glossary

- **Crate**: this project. A fork of T3 Code (stable v0.1.13) where agent sessions run in cloud sandboxes.
- **Host**: the machine running the crate server and web UI (user's laptop or own server). Self-hosted, no hosted URL.
- **Box**: one cloud sandbox created through opencoredev/sandbox-sdk. Upstash Box is the first provider.
- **Provider**: a sandbox-sdk backend that creates Boxes (Upstash first, others later).
- **Environment**: a repo cloned into a Box with dependencies installed and the project's `t3.json` setup script run.
- **Environment snapshot**: a saved Environment. Every new session starts from it instead of cloning and installing again.
- **Snapshot key**: repo + base branch + lockfile hash. A changed lockfile means a new snapshot.
- **Session**: one agent run (thread) inside a Box started from an Environment snapshot.
- **Harness**: the coding agent CLI running in a Box (Claude Code, Codex, others later).
- **Credential store**: host-side storage of API keys. Keys are injected into a Box when a session starts and never written into a snapshot.
- **Upstream sync**: the script that merges the newest stable pingdotgg/t3code tag into crate through a PR.
- **Cloud box settings**: the Settings category with the provider keys, GitHub tokens and the running-Boxes list.
- **Token scope**: which repos a saved GitHub token may be used for: private only, public only, all, or a list of repos.
- **Box cap**: the configurable maximum of Boxes crate runs at once.
- **Setup prompt**: the standard prompt sent to the default provider to set up a project's Box dependencies and environment when no Environment snapshot exists.
