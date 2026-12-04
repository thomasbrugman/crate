// @effect-diagnostics nodeBuiltinImport:off
/**
 * T26g (ticket in TICKETS.md): the hard age cap can destroy a Box with uncommitted work in it.
 * Before a sweep destroy, commit and push the working tree so the work survives on the branch.
 * Commit/push only, never a provider snapshot (a snapshot would carry the Box's secrets). Git
 * authenticates through the pinned credential helper the session start installed
 * (SERVER_GIT_ENV): the token stays in the Box's secret environment, never on argv or in a file.
 * The stop button does not checkpoint: its confirm text already says a running turn is lost,
 * and a failed checkpoint must not block an explicit stop (BoxLifecycle.stop skips the hook).
 */
import type { BoxRecord } from "./BoxLifecycle.ts";
import type { CrateBox, CrateRunResult } from "./SandboxProvider.ts";
import { SERVER_GIT_ENV } from "./SessionStart.ts";

const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const GIT_ENV_PREFIX = Object.entries(SERVER_GIT_ENV)
  .map(([key, value]) => `${key}=${sh(value)}`)
  .join(" ");

const COMMIT_MESSAGE = "crate: checkpoint before the hard age cap destroys this box";

/** Names the failed step only: command output can echo remote details. */
const run = async (box: CrateBox, command: string, what: string): Promise<CrateRunResult> => {
  const result = await box.run(command);
  if (!result.ok) throw new Error(`checkpoint ${what} failed`);
  return result;
};

/**
 * Commit and push the Box's working tree. A record with no workdir (pre-T26c) or a clean tree
 * needs nothing. Throws on any failure: an idle destroy keeps the Box then; only the hard cap
 * proceeds, and it logs the failure (BoxLifecycle).
 */
export const checkpointBoxWorkingTree = async (record: BoxRecord, box: CrateBox): Promise<void> => {
  const workdir = record.server?.cwd;
  if (workdir === undefined) return;
  const status = await run(
    box,
    `${GIT_ENV_PREFIX} git -C ${sh(workdir)} status --porcelain`,
    "status",
  );
  if (status.stdout.trim() === "") return;
  await run(box, `${GIT_ENV_PREFIX} git -C ${sh(workdir)} add -A`, "add");
  await run(
    box,
    `${GIT_ENV_PREFIX} git -c user.name=crate -c user.email=crate@localhost ` +
      `-C ${sh(workdir)} commit -m ${sh(COMMIT_MESSAGE)}`,
    "commit",
  );
  await run(
    box,
    `${GIT_ENV_PREFIX} git -C ${sh(workdir)} push origin ${sh(`HEAD:${record.branch}`)}`,
    "push",
  );
};
