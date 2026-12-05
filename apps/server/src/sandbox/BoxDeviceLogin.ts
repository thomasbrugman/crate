// @effect-diagnostics nodeBuiltinImport:off extendsNativeError:off globalTimers:off
/**
 * T29 (design/T29-subscription-login.md): the Codex ChatGPT device login inside a session Box.
 *
 * crate runs the official CLI's `codex login --device-auth` in the Box and hands the owner the
 * verification URL and the one-time code: they are not secrets once used and expire in minutes.
 * The owner approves in his own browser; Codex writes the tokens into its own store in the Box.
 * crate never reads, copies, logs or stores them: the result is checked with
 * `codex login status` (exit code only), never by opening the auth file.
 *
 * The CLI's exact wording is parsed tolerantly (first https URL, then a hyphenated or labeled
 * code); the smoke test verifies the real output of the pinned CLI version.
 */
import type { CrateBox, CrateProcess } from "./SandboxProvider.ts";

/** How long the begin step waits for the CLI to print the URL and code. */
const BEGIN_TIMEOUT_MS = 30_000;
const BEGIN_POLL_MS = 500;
/** Device codes are short-lived; without a CLI-reported expiry the owner gets 15 minutes. */
export const LOGIN_CODE_TTL_MS = 15 * 60 * 1000;

/** The owner must enable device-code sign-in in his ChatGPT security settings first. */
const DISABLED = /device[ -]?code.*(disabled|not enabled|off)|enable device[ -]?code/i;
const DENIED = /denied|declined|refused/i;
const EXPIRED = /expired|timed? ?out/i;

export type DeviceLoginFailure = "device-code-disabled" | "failed";

/** A begin failure names the reason, never the CLI's output (it could echo account details). */
export class DeviceLoginError extends Error {
  readonly reason: DeviceLoginFailure;
  constructor(reason: DeviceLoginFailure) {
    super(`codex device login could not begin: ${reason}`);
    this.name = "DeviceLoginError";
    this.reason = reason;
  }
}

export interface DeviceLoginBegin {
  readonly process: CrateProcess;
  readonly verificationUrl: string;
  readonly userCode: string;
  /** Unix ms when the code stops working. */
  readonly expiresAt: number;
}

const URL_PATTERN = /https:\/\/[^\s)"']+/;
/** Codes look like ABCD-1234; fall back to a labeled word ("code: ABCD1234"). */
const CODE_PATTERNS = [
  /\b([A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+)\b/,
  // The labeled word must contain a digit or a hyphen: Codex v0.172.0 prints "...device code
  // authorization:" before the real code, which a bare word match took for the code.
  /\bcode[:\s]+((?=[A-Z0-9-]*[0-9-])[A-Z0-9-]{4,})/i,
];
/** The CLI colors its output; escape sequences glue to the code and break word boundaries. */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*[A-Za-z]/g;

export function parseDeviceLoginOutput(text: string): {
  verificationUrl: string;
  userCode: string;
} | null {
  text = text.replace(ANSI_PATTERN, "");
  const url = URL_PATTERN.exec(text)?.[0];
  if (url === undefined) return null;
  for (const pattern of CODE_PATTERNS) {
    const code = pattern.exec(text)?.[1];
    if (code !== undefined) return { verificationUrl: url, userCode: code };
  }
  return null;
}

/**
 * Start `codex login --device-auth` in the Box and wait for the URL and code it prints.
 * The URL and code come back to the owner; the running process keeps polling OpenAI until the
 * owner approves, the code expires, or the Box is destroyed.
 */
export async function beginCodexDeviceLogin(
  box: CrateBox,
  options?: { readonly timeoutMs?: number; readonly now?: () => number },
): Promise<DeviceLoginBegin> {
  const now = options?.now ?? Date.now;
  const process = await box.start("codex login --device-auth");
  const deadline = now() + (options?.timeoutMs ?? BEGIN_TIMEOUT_MS);
  for (;;) {
    const logs = await process.logs().catch(() => "");
    if (DISABLED.test(logs)) {
      await process.stop().catch(() => undefined);
      throw new DeviceLoginError("device-code-disabled");
    }
    const parsed = parseDeviceLoginOutput(logs);
    if (parsed !== null) {
      return { process, ...parsed, expiresAt: now() + LOGIN_CODE_TTL_MS };
    }
    if (now() >= deadline) {
      await process.stop().catch(() => undefined);
      throw new DeviceLoginError("failed");
    }
    await new Promise((resolve) => setTimeout(resolve, BEGIN_POLL_MS));
  }
}

/**
 * Whether the Box's Codex is signed in. Runs `codex login status` and reads the exit code
 * only; the output (which can name the account) is never returned or stored.
 */
export async function codexLoginOk(box: CrateBox): Promise<boolean> {
  const result = await box.run("codex login status").catch(() => undefined);
  return result?.ok === true;
}

/** Why a waiting login failed, from the login process's own output. `undefined` = still waiting. */
export async function deviceLoginFailure(
  process: CrateProcess,
): Promise<"denied" | "expired" | "failed" | undefined> {
  const logs = await process.logs().catch(() => "");
  if (DENIED.test(logs)) return "denied";
  if (EXPIRED.test(logs)) return "expired";
  return undefined;
}
