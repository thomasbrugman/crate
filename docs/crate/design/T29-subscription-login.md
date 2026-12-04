# T29: subscription login for harnesses in Boxes (design and terms check)

Status: proposal for review, docs only. No code in this ticket until the owner accepts the terms position below. SPEC addendum 14 lists the open risks; this note answers them as far as public sources allow.

## Terms check (sources read December 2026)

**OpenAI, Codex with a ChatGPT login.**

- Codex supports two sign-ins: ChatGPT (subscription) and an API key. For a remote or headless machine the documented route is `codex login --device-auth` (the CLI itself says so). Source: https://developers.openai.com/codex/auth and https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan.
- OpenAI's terms of use say "You may not share your account credentials or make your account available to anyone else" (https://openai.com/policies/row-terms-of-use/). A single owner signing his own account into his own Box with the official CLI does not share it with anyone. Nothing in these pages forbids or allows a self-hosted tool that starts the official CLI in a rented sandbox on the owner's own account.
- "Sign in with ChatGPT" for apps limits plan usage to open-source tools and personal projects that run locally and sends paid or hosted apps to a waitlist (https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt). That page is about a different integration (an app asking a user to sign in). The Codex CLI login is not that integration, but the intent (plan usage for personal, local-ish tools) is worth knowing.
- Codex access tokens exist but are for Enterprise workspaces and trusted CI runners, so they do not apply to a personal Plus or Pro account.
- Position: low risk for one owner using the official CLI on his own account, not explicitly permitted. This is the owner's call. The decision to record: "accepted, one owner, own account, official CLI, crate never reads or stores the login".

**Anthropic, Claude.**

- Anthropic's Claude Code legal page (https://code.claude.com/docs/en/legal-and-compliance) says OAuth login "is intended exclusively for purchasers of ... subscription plans" for ordinary use of Claude Code and native Anthropic apps; developers building products with the Agent SDK "should use API key authentication"; Anthropic "does not permit third-party developers to offer Claude.ai login into their own applications, or to route requests through ... plan credentials on behalf of their users", and developers "may not collect, store, or intermediate Claude.ai credentials or session tokens"; sign-in "must complete through Anthropic's own flow".
- The same page says nothing prevents "an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code".
- crate drives Claude through the Agent SDK inside its own server (the claudeAgent harness), not through the interactive unmodified CLI. That is the pattern the page says to use an API key for. Position: **not allowed to build on a subscription login with the current harness.** It needs a written answer from Anthropic (their page points to sales) or a different harness that runs the unmodified CLI. Until then Claude stays on API keys.
- Anthropic's help page notes that Max, Ultra and Team plans include monthly API credits that work with the Agent SDK when used with an API key from a linked Console organization (https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan). That is an API key, so it already works with the shipped path. Worth one line in SELF-HOSTING for owners on those plans (the owner of this repo has no Claude plan or Claude Code).

## Scope recommended

Codex only, ChatGPT device login, one owner. Claude out of scope until Anthropic answers.

## Design (Codex)

1. **Where the login lives: in the Box, never on the Host.** The owner signs in inside the session Box with `codex login --device-auth`. crate shows him the verification URL and the one-time code (they are not secrets once used, and expire in minutes), he approves in his own browser, and the tokens are written by Codex into its own store in the Box. crate never sees, copies, logs or stores them. This also satisfies Anthropic-style "must complete through the vendor's own flow".
2. **No auth file reads.** crate never reads `auth.json`. It checks the login with `codex login status` only (exit code, no output stored).
3. **Credential store.** Codex can keep credentials in memory only (`cli_auth_credentials_store = "ephemeral"`) or in a file. The login process and the app-server are separate processes, so ephemeral probably does not carry over. Verify in the smoke test; if it does not, use the file store inside the Box and rely on the Box rules below.
4. **A Box that holds a login is marked `holdsLogin` in its record.** Rules for such a Box: never snapshot (the provider already refuses a snapshot from a Box created with secrets, and crate adds its own refusal), never pause, destroyed by recorded id when the session ends or on Stop, destroy-on-failure like any session Box, counted by the cap like any other. The snapshot a later session starts from is built from a separate Box with no login, as now.
5. **Refresh-token rotation.** Rotation breaks when a signed-in Box is snapshotted and reused (SPEC 14b). With rule 4 a login lives and dies with one Box, so there is no second copy to rotate against. Whether the same ChatGPT login used at the same time on the owner's own machine invalidates the Box session is unknown; the smoke test notes it.
6. **Revocation.** Destroying a Box does not revoke the token at OpenAI. After a session that used a login the page says: "Disconnect this session in ChatGPT settings, Security". Stop on such a Box says it too. The owner must also enable device-code sign-in in his ChatGPT security settings first, and the page says so when the login step fails with the device-code-disabled error.
7. **Selection.** In Settings, Cloud box: "OpenAI login: API key or ChatGPT login". With ChatGPT login selected and no API key saved, a Codex cloud thread starts the device login in the new Box before the first prompt. Start is two steps for the owner (approve in browser), so the start RPC answers `loginRequired` with the URL and code and a later call completes. This is new contract surface; its own ticket after the design is accepted.

## Tests when it is built

The login step is exercised with a fake provider and a fake CLI that prints a URL and code, and with no real account. Real-account behavior is checked once by hand under the smoke test conditions (SPEC 13). Checks: `holdsLogin` Boxes refuse snapshot and pause, a scan of the snapshots crate recorded finds no `auth.json`, no log line or answer contains the code after expiry or any token, destroy runs in a finally.

## Decisions for the owner

1. Accept the OpenAI terms position above (own account, one owner, official CLI, not explicitly permitted)?
2. Keep Claude out of scope until Anthropic confirms in writing? (Recommended.)

## Not in this ticket

Any code, a Claude login, Host-side token storage, multi-user logins.
