# T24: Cloud box settings, keys screen (design)

Ticket: `docs/crate/TICKETS.md` T24. Spec: `docs/crate/SPEC.md`, "UI wiring" addendum, items 1 to 4. Builds on T4 (`CredentialStore`, design/T4-credentials.md).

## What it adds

A "Cloud box" Settings category with a keys screen: add, replace and remove the Anthropic key, the OpenAI key and GitHub tokens, each token with a scope. The Upstash Box key is not on the screen (env var only).

## Store changes (`apps/server/src/sandbox/CredentialStore.ts`)

Today a GitHub token is stored per repo (`crate-repo-<owner>~<repo>`). The addendum wants a token with a scope: private only, public only, all, or specific repos. New model:

- A **token entry** has a short id (generated, `[a-z0-9]{8}`), a label (free text, shown in the list, never a secret), a scope (`private` | `public` | `all` | `repos` with a list of `owner/name`), and a secret value stored as `crate-token-<id>`.
- The index (names only, no values) stores id, label and scope.
- **Migration.** Existing per-repo entries are read as tokens with scope `repos: [that repo]` and label the repo name, so nothing saved is lost and nothing is rewritten until the user edits it.
- **Lookup for a session** (`sessionSecrets({ provider, repo, repoVisibility })`): among tokens whose scope matches the repo, the most specific wins: `repos` containing the repo, then `private` or `public` matching `repoVisibility`, then `all`; ties go to the newest. No match: no `GITHUB_TOKEN` in the result, as today. `repoVisibility` is supplied by the caller (T25 decides it with an anonymous public check); unknown visibility matches only `repos` and `all`.
- Removing and replacing keep the T4 ordering rules (secret and index written in a crash-safe order, serialized by the lock).

## RPC (`packages/contracts`, `apps/server/src/ws.ts`)

Five methods under `cloudCredentials.*`, authorized with the settings-write scope like the other credential-adjacent calls:
`summary` (names, labels, scopes and last 4 characters; never values), `setProviderKey`, `removeProviderKey`, `saveToken` (add, or replace by id) and `removeToken`.
Values are capped at 4096 characters. A legacy per-repo token cannot be replaced through `saveToken` (its id is `repo:<owner/name>`, which is not a token id); save a new token with that repo in its scope instead. It ranks as the oldest entry among `repos` tokens, so any newer matching token wins over it.
The last 4 characters are computed on the server when a value is saved and stored in the index, so listing never reads a secret. Values are accepted only in the request payload of the set calls, and are never echoed, logged or put in a span attribute (RPC instrumentation records only the method name; this is by construction and not tested).

## UI (`apps/web`)

Settings category "Cloud box" (route `/settings/cloud-box`, sidebar entry, settings search entry). The keys section shows one row per provider ("saved, ending 1234" or "not set") with Replace and Remove, and a tokens list with Add token (label, value, scope picker, repo list when scope is specific). Values are typed into a password input, cleared after save, and never shown again. The running-Boxes list lands in T26 in the same category. Web only; mobile is a non-goal. New copy goes through the i18n files like the rest of the app.

## Safety

- No response, log line, span attribute or test snapshot contains a value. A ws-level test saves a dummy key and checks that the summary, the error payloads and the captured log lines never contain it, and that a client without the settings-write scope is refused on all five methods. The secret file itself is the only place a value appears (mode 0600).
- Scope is crate's own mapping and does not call GitHub. A classic token's `X-OAuth-Scopes` pre-fill and the "check this token against this repo" button are out of T24 (they make a call with the user's token); they can follow as a small ticket if wanted.
- Providers are checked against the known list at runtime, repo names with the existing validators.

## Not in T24

Starting a cloud thread (T25), the Boxes list (T26), docs refresh (T27), subscription login (T29).
