// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalConsole:off
/**
 * Ticket T25c (design/T25c-setup-button.md, SPEC addendum 7): the setup button. When a start
 * answers `noSnapshot`, the owner can run a standardized setup prompt in a large Box; the agent
 * writes or fixes the repo's t3.json Setup script. The agent Box holds the owner's provider key
 * and repo token, so it is NEVER snapshotted and is destroyed in `finally`, through the
 * lifecycle record created the moment the Box exists (cap and sweep see it). Only the t3.json
 * content leaves the Box; the owner approves it before the secret-free snapshot build runs it
 * (CloudSessions.buildSnapshot). The prompt is fixed and carries no secrets.
 *
 * The agent Box is the one place besides a session Box that holds a provider key. Accepted risk
 * and bounds are in the design note: no other secrets in the Box, a 20-minute wall-clock cap,
 * and destroy-in-finally. The repo token is the T24 best-matching token, the same one a start
 * would use; crate does not verify a token's scopes, so it MAY have write scope even though the
 * setup flow never pushes (the t3.json comes back as a file, not a commit).
 */
import { randomBytes } from "node:crypto";

import type { BoxLifecycle } from "./BoxLifecycle.ts";
import { isValidRepo, type ProviderKeyName, type RepoVisibility } from "./CredentialStore.ts";
import { CLOUD_HARNESS_KEYS, isCloudHarness } from "./CloudSessionStart.ts";
import { SESSION_CREDENTIAL_HELPER_SCRIPT } from "./EnvironmentSetup.ts";
import { loginHarnesses } from "./HarnessLogin.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { isSafeBranchName, SERVER_GIT_ENV } from "./SessionStart.ts";

const HELPER_PATH = "/tmp/crate-git-credential.sh";
/** Under the Box's working directory: a snapshot is documented to keep /workspace/home, and the first smoke run found /workspace/repo missing after a restore. */
const WORKDIR = "/workspace/home/repo";

/**
 * The standardized setup prompt (SPEC addendum 7). Fixed text, no secrets, no per-user input:
 * the Box already holds the repo.
 */
export const SETUP_PROMPT = [
  "This repository should work with t3/crate cloud boxes. Write (or fix) the `t3.json` file in",
  "the repository root so that its Setup script installs everything a fresh clone needs to build",
  "and test this project: package dependencies, code generation, and any caches or toolchains",
  "that installs normally create. Detect the package manager from the lockfiles that are present.",
  'Use the existing t3.json schema: a top-level "scripts" array with an entry named "Setup" whose',
  '"command" is the setup command, and "runOnWorktreeCreate" set to true, so the same script also',
  "serves new local worktrees. If a t3.json already exists, keep every other script and setting",
  "it declares. Change no file other than t3.json. Do not commit.",
].join(" ");

/** Wall-clock cap for the whole agent run, enforced in the Box and on the host. */
export const SETUP_RUN_TIMEOUT_MS = 20 * 60 * 1000;
/** Cap for the non-agent commands (clone, read-back), like BoxCheckpoint's step timeout. */
const STEP_TIMEOUT_MS = 60_000;

const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const GIT_ENV_PREFIX = Object.entries(SERVER_GIT_ENV)
  .map(([key, value]) => `${key}=${sh(value)}`)
  .join(" ");

/** The non-interactive agent command per harness. The Box is the isolation boundary. */
const AGENT_COMMANDS: Readonly<Record<string, (prompt: string, timeoutS: number) => string>> = {
  claudeAgent: (prompt, timeoutS) =>
    `timeout ${timeoutS} claude --dangerously-skip-permissions -p ${sh(prompt)}`,
  codex: (prompt, timeoutS) =>
    `timeout ${timeoutS} codex exec --sandbox workspace-write ${sh(prompt)}`,
};

export interface SetupRunRequest {
  /** owner/name */
  readonly repo: string;
  readonly branch: string;
  readonly harness: string;
  readonly repoVisibility?: RepoVisibility;
}

export type SetupRunResult =
  | {
      readonly kind: "setup-complete";
      readonly t3Json: string;
      readonly changed: boolean;
      readonly previousT3Json?: string;
    }
  | { readonly kind: "harnessUnavailable"; readonly harness: string }
  | { readonly kind: "missingKey"; readonly provider: ProviderKeyName };

export interface SetupRunDeps {
  readonly provider: CrateSandboxProvider;
  readonly lifecycle: BoxLifecycle;
  /** Same shape as a start's: provider key plus a matching repo token, `missing` when absent. */
  readonly sessionSecrets: (input: {
    readonly provider: ProviderKeyName;
    readonly repo: string;
    readonly repoVisibility?: RepoVisibility;
  }) => Promise<Record<string, string>>;
  readonly now?: () => number;
  readonly newId?: () => string;
  readonly runTimeoutMs?: number;
  readonly stepTimeoutMs?: number;
}

const isMissingKey = (cause: unknown): boolean =>
  cause instanceof Error &&
  "reason" in cause &&
  (cause as { reason?: unknown }).reason === "missing";

/** Runs a Box command with a timeout; names the step only, never the output. */
const runStep = async (
  box: CrateBox,
  command: string,
  what: string,
  timeoutMs: number,
): Promise<string> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      box.run(command),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      }),
    ]);
    if (!result.ok) throw new Error("command failed");
    return result.stdout;
  } catch {
    throw new Error(`setup ${what} failed`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Run the setup prompt and hand back the t3.json. Throws on any failure after the gates (the
 * caller logs an error name only); the Box is destroyed in `finally` either way.
 */
export const runSetupForProject = async (
  deps: SetupRunDeps,
  request: SetupRunRequest,
): Promise<SetupRunResult> => {
  if (!isCloudHarness(request.harness)) {
    return { kind: "harnessUnavailable", harness: request.harness };
  }
  if (!isValidRepo(request.repo) || !isSafeBranchName(request.branch)) {
    throw new Error("setup request must name a safe repo and branch");
  }
  const provider = CLOUD_HARNESS_KEYS[request.harness];

  let secrets: Record<string, string>;
  try {
    secrets = await deps.sessionSecrets({
      provider,
      repo: request.repo,
      ...(request.repoVisibility ? { repoVisibility: request.repoVisibility } : {}),
    });
  } catch (cause) {
    if (isMissingKey(cause)) return { kind: "missingKey", provider };
    throw cause;
  }

  const stepTimeoutMs = deps.stepTimeoutMs ?? STEP_TIMEOUT_MS;
  const runTimeoutMs = deps.runTimeoutMs ?? SETUP_RUN_TIMEOUT_MS;
  const timeoutS = Math.ceil(runTimeoutMs / 1000);
  const repo = request.repo.toLowerCase();

  // Large (SPEC 7: the largest size the provider offers). The Box carries the keys, so it is
  // never snapshotted; the lifecycle record below is what the cap and the sweep see.
  const box = await deps.provider.create({ secrets, size: "large" });
  const setupId = `setup_${(deps.newId ?? (() => randomBytes(12).toString("hex")))()}`;
  try {
    await deps.lifecycle.register(setupId, box, { repo, branch: request.branch });
  } catch (cause) {
    // register threw: the Box holds the owner's keys but has no record the sweep can see.
    // Destroy it by handle, now (same guard as CloudSessionStart's discardBox).
    await box.destroy().catch(() => undefined);
    throw cause;
  }
  try {
    await box.writeFile(HELPER_PATH, SESSION_CREDENTIAL_HELPER_SCRIPT);
    await runStep(box, `chmod 700 ${HELPER_PATH}`, "helper setup", stepTimeoutMs);
    await runStep(
      box,
      `${GIT_ENV_PREFIX} git clone --branch ${sh(request.branch)} --single-branch --depth 1 ` +
        `-- ${sh(`https://github.com/${repo}.git`)} ${sh(WORKDIR)}`,
      "clone",
      stepTimeoutMs * 3,
    );
    // The head's t3.json, for the client's clean-apply check. A missing file is not an error.
    const previous = await box
      .run(`git -C ${sh(WORKDIR)} show HEAD:t3.json`)
      .then((result) => (result.ok ? result.stdout : undefined))
      .catch(() => undefined);
    // Codex needs its API-key login before it can run; Claude reads its env key directly.
    await loginHarnesses(box, secrets);
    const agentFor = AGENT_COMMANDS[request.harness];
    if (!agentFor) throw new Error(`no setup agent command for harness ${request.harness}`);
    const agentCommand = agentFor(SETUP_PROMPT, timeoutS);
    await runStep(box, `cd ${sh(WORKDIR)} && ${agentCommand}`, "agent run", runTimeoutMs);
    const t3Json = await box.readFile(`${WORKDIR}/t3.json`).catch(() => {
      throw new Error("the setup agent did not write a t3.json");
    });
    if (!t3Json.includes('"Setup"')) {
      throw new Error("the setup agent did not write a Setup script");
    }
    return {
      kind: "setup-complete",
      t3Json,
      changed: previous === undefined || previous !== t3Json,
      ...(previous !== undefined ? { previousT3Json: previous } : {}),
    };
  } finally {
    // The stop path destroys by the recorded id and never checkpoints (this Box has no server).
    await deps.lifecycle.stop(setupId).catch((cause) => {
      console.warn(
        "crate: could not destroy the setup box after the run " +
          `(${cause instanceof Error ? cause.constructor.name : "unknown"}); ` +
          "the sweep retries it, or delete it by its id",
      );
    });
  }
};
