# T4: credential store (design)

## What it is
A small host-side service, `CredentialStore` (apps/server/src/sandbox/CredentialStore.ts), on top of the server's existing `ServerSecretStore`. That store already keeps secrets in a directory with mode 0700 and files with mode 0600, written atomically. Crate adds no cloud storage and no new crypto.

## What is stored
- One API key per harness provider (`anthropic`, `openai`). Only API keys, no subscription logins.
- One GitHub token per repo (`owner/name`).
- An index of names (no values) so the UI can show "saved" or "missing".

## How a session gets them
`sessionSecrets({ provider, repo })` returns `{ ANTHROPIC_API_KEY, GITHUB_TOKEN }` style env names and values. The caller passes that object to `startBoxEnvironment({ secrets })`, which gives it to the Box as SDK `secrets` (redacted from logs, not in the start command or env, see T3-secrets-in-box.md).
- Missing provider key: typed `missing` error, so the UI can say "add your Anthropic key".
- Repo token is included only when one is saved for that repo.

## Safety rules
- Values leave the module only through `sessionSecrets`. Errors and the list carry kind and name only.
- Repo names are validated (`owner/name`, no `..`), so a name cannot walk out of the secrets directory. The secret store also rejects path separators.
- Secrets are never part of a snapshot: T5 must stop all processes before it snapshots, and its scan test checks for a dummy key.
- Values are trimmed and must not contain control characters (a trailing newline would defeat exact-string redaction in the Box). Redaction in the Box matches the exact value only.
- Repo names are lowercased on entry (GitHub names are case-insensitive). File names use `owner~repo`, and `~` cannot occur in a valid name, so two repos never share a file.
- Provider names are checked at runtime against the known list.
- The index is validated when read. If it is unreadable, every operation fails loudly and nothing is overwritten. Writes put the secret first and the index second, removal does the reverse, so a crash never leaves a listed key without a secret or a removed key that still works. `list()` skips entries whose secret is gone.
- Writes to the store and its index run one at a time.

## Not in this ticket
- Settings UI and RPC to add or remove keys (needs a small UI; separate ticket).
- Mounting the gateway and registering a Box per session (T3 step 4).
- OS keychain support. The file store is the same trust level as the rest of the host's secrets. If the owner wants keychain, it becomes a different `ServerSecretStore` layer with no change here.

## Decisions
None needed from the owner now. Open for later: keychain vs file store.
