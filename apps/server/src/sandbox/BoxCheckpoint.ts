// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * T26g (ticket in TICKETS.md): the hard age cap can destroy a Box with uncommitted work in it.
 * Before a sweep destroy, commit and push the working tree so the work survives. Commit/push
 * only, never a provider snapshot (a snapshot would carry the Box's secrets). Git authenticates
 * through the pinned credential helper the session start installed (SERVER_GIT_ENV): the token
 * stays in the Box's secret environment, never on argv or in a file. The stop button does not
 * checkpoint: its confirm text already says a running turn is lost, and a failed checkpoint must
 * not block an explicit stop (BoxLifecycle.stop skips the hook).
 *
 * Review decisions on the first round:
 * - Every command has a timeout: a push stalled on the network must not hang the sweep, or the
 *   hard-cap destroy never happens. A timeout throws like any other failed step.
 * - The commit never includes common secret paths (.env, .env.*, *.pem, *.key at any depth):
 *   pushed, they would persist in history.
 * - The push goes to a checkpoint side branch (crate-checkpoint/<box id>), never the recorded
 *   branch: the recorded branch may be protected, and a rejected push must not lose the work.
 */
import type { BoxRecord } from "./BoxLifecycle.ts";
import type { CrateBox, CrateRunResult } from "./SandboxProvider.ts";
import { SERVER_GIT_ENV } from "./SessionStart.ts";

const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const GIT_ENV_PREFIX = Object.entries(SERVER_GIT_ENV)
  .map(([key, value]) => `${key}=${sh(value)}`)
  .join(" ");

const COMMIT_MESSAGE = "crate: checkpoint before the hard age cap destroys this box";

// Quoted: the * in these pathspecs must reach git, not the shell.
const SECRET_PATHSPEC_EXCLUDES = [
  ":(exclude).env",
  ":(exclude).env.*",
  ":(exclude)**/.env",
  ":(exclude)**/.env.*",
  ":(exclude)*.pem",
  ":(exclude)**/*.pem",
  ":(exclude)*.key",
  ":(exclude)**/*.key",
]
  .map(sh)
  .join(" ");

/** A stalled network must not hang the sweep; one minute per step is generous for a commit/push. */
const DEFAULT_STEP_TIMEOUT_MS = 60_000;

/**
 * Names the failed step only: command output can echo remote details. A timeout is a failure
 * like any other: it throws so the caller can keep the Box (idle) or log and destroy (cap).
 */
const run = async (
  box: CrateBox,
  command: string,
  what: string,
  timeoutMs: number,
): Promise<CrateRunResult> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      box.run(command),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
      }),
    ]);
    if (!result.ok) throw new Error("command failed");
    return result;
  } catch (error) {
    const suffix = error instanceof Error && error.message === "timed out" ? " (timeout)" : "";
    throw new Error(`checkpoint ${what} failed${suffix}`);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/**
 * Commit (when the tree is dirty) and push the Box's working tree to its checkpoint branch.
 * A record with no workdir (pre-T26c) needs nothing. A clean tree still pushes: earlier commits
 * may never have left the Box. Throws on any failure: an idle destroy keeps the Box then; only
 * the hard cap proceeds, and it logs the failure (BoxLifecycle).
 */
export const checkpointBoxWorkingTree = async (
  record: BoxRecord,
  box: CrateBox,
  options?: { timeoutMs?: number },
): Promise<void> => {
  const workdir = record.server?.cwd;
  if (workdir === undefined) return;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const status = await run(
    box,
    `${GIT_ENV_PREFIX} git -C ${sh(workdir)} status --porcelain`,
    "status",
    timeoutMs,
  );
  if (status.stdout.trim() !== "") {
    await run(
      box,
      `${GIT_ENV_PREFIX} git -C ${sh(workdir)} add -A -- . ${SECRET_PATHSPEC_EXCLUDES}`,
      "add",
      timeoutMs,
    );
    await run(
      box,
      `${GIT_ENV_PREFIX} git -c user.name=crate -c user.email=crate@localhost ` +
        `-C ${sh(workdir)} commit -m ${sh(COMMIT_MESSAGE)}`,
      "commit",
      timeoutMs,
    );
  }
  const checkpointRef = `refs/heads/crate-checkpoint/${record.boxId.replaceAll(/[^A-Za-z0-9._-]/g, "-")}`;
  await run(
    box,
    `${GIT_ENV_PREFIX} git -C ${sh(workdir)} push --force origin ${sh(`HEAD:${checkpointRef}`)}`,
    "push",
    timeoutMs,
  );
};
