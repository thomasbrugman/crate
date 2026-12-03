/**
 * T7: get a harness ready to use its API key inside a session Box.
 *
 * Claude Code and Codex are both preinstalled in the Upstash Box image (codex-cli 0.159.2 on
 * Dec 3, 2026), so crate installs nothing. Checked on a real Box (Dec 3, 2026):
 *
 * - Codex does NOT use an OPENAI_API_KEY environment variable by itself. With the key present
 *   as an SDK secret, `codex app-server` answers `account/read` with no account and
 *   `requiresOpenaiAuth: true`, which the crate server shows as "not signed in".
 * - `printenv OPENAI_API_KEY | codex login --with-api-key` fixes that: the key goes from the
 *   Box's secret env to codex on stdin (never in argv), and `account/read` then reports
 *   `{"type":"apiKey"}`.
 * - The login writes the key to `~/.codex/auth.json` (mode 0600) in the Box. That is why a Box
 *   with secrets is never snapshotted (seam rule, T3-secrets-in-box) and idle Boxes are
 *   destroyed, not paused.
 */
import type { CrateBox } from "./SandboxProvider.ts";

/** Secret env name in the Box -> command that signs that harness in with it. */
export const HARNESS_LOGINS: ReadonlyArray<{
  readonly harness: string;
  readonly secretName: string;
  readonly command: string;
}> = [
  {
    harness: "codex",
    secretName: "OPENAI_API_KEY",
    command: "printenv OPENAI_API_KEY | codex login --with-api-key",
  },
];

/**
 * Sign in every harness whose key is among the session secrets. A failure throws without the
 * command's output (it could carry the key); the caller destroys the Box.
 */
export async function loginHarnesses(
  box: CrateBox,
  secrets: Readonly<Record<string, string>>,
): Promise<string[]> {
  const done: string[] = [];
  for (const login of HARNESS_LOGINS) {
    if (!secrets[login.secretName]) continue;
    const result = await box.run(login.command);
    if (!result.ok) throw new Error(`${login.harness} login failed (output withheld)`);
    done.push(login.harness);
  }
  return done;
}
