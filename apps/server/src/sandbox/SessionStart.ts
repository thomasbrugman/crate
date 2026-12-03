// @effect-diagnostics globalDate:off nodeBuiltinImport:off
/**
 * Ticket T5: start a session from a cached environment snapshot (design/T5-snapshot.md).
 *
 * A session Box comes from the snapshot registered for the snapshot key, gets the session's
 * secrets as SDK secrets, fetches and checks out the session's branch (or a pinned commit),
 * and starts the crate server. No clone, no install, no setup script. When the lockfiles or
 * t3.json no longer match the snapshot key, install and the setup script run once in the
 * session Box (slow path) and the snapshot is reported stale for T6 to refresh. When the
 * registry has no entry, the caller's full setup runs first: session start never depends on
 * a snapshot existing.
 *
 * Git operations follow the same rules as EnvironmentSetup: the token reaches git only
 * through a pinned credential helper (never in the URL, .git/config or argv), every
 * interpolation is single-quoted, and unsafe input is rejected before any Box is created.
 */
import { createHash } from "node:crypto";

import { startServerInBox, type BoxEnvironment } from "./BoxEnvironment.ts";
import { CREDENTIAL_HELPER_SCRIPT, computeSetupKey } from "./EnvironmentSetup.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import type { SnapshotKeyParts, SnapshotRegistry } from "./SnapshotRegistry.ts";

const HELPER_PATH = "/tmp/crate-git-credential.sh";
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA_40 = /^[0-9a-f]{40}$/;
const WORKDIR_SAFE = /^\/[A-Za-z0-9_./-]+$/;

/** Single-quote a value for sh. Inputs are allowlisted first; this is the second wall. */
const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export interface SessionStartInput {
  readonly provider: CrateSandboxProvider;
  readonly registry: SnapshotRegistry;
  readonly keyParts: SnapshotKeyParts;
  /**
   * Build the snapshot when the registry has none (usually a closure over setupEnvironment).
   * Not called when the registry has an entry.
   */
  readonly buildSnapshot: () => Promise<{ snapshotId: string }>;
  /** Session secrets from CredentialStore.sessionSecrets (provider key, repo token). */
  readonly secrets: Record<string, string>;
  /** Branch the session works on; checked out after the fetch. */
  readonly branch: string;
  /** When set, the session pins this 40-hex commit and gets a detached checkout. */
  readonly commitSha?: string;
  readonly serverCommand: string;
  /** The project's t3.json setup script, for the slow path. */
  readonly setupScript?: string;
  readonly readyTimeoutMs?: number;
}

export interface SessionStartTimings {
  readonly boxCreateMs: number;
  readonly fetchCheckoutMs: number;
  /** Present only when the key-mismatch slow path ran. */
  readonly slowPathMs?: number;
  readonly serverStartMs: number;
  readonly totalMs: number;
}

export interface SessionStartResult {
  readonly environment: BoxEnvironment;
  readonly snapshotId: string;
  /** True when the registry had no entry and buildSnapshot ran. */
  readonly builtSnapshot: boolean;
  /** True when the checkout no longer matches the snapshot key; T6 should refresh. */
  readonly stale: boolean;
  readonly timings: SessionStartTimings;
}

async function mustRun(box: CrateBox, command: string, what: string): Promise<void> {
  const result = await box.run(command);
  if (!result.ok) {
    throw new Error(`${what} failed: ${result.stderr || result.stdout}`.slice(0, 500));
  }
}

const sha256 = (contents: string) => createHash("sha256").update(contents).digest("hex");

/**
 * Re-hash the lockfiles and t3.json in the box (after the checkout) and compare them with
 * the snapshot key. Any mismatch or unreadable file marks the snapshot stale.
 */
async function keyFilesMatch(box: CrateBox, keyParts: SnapshotKeyParts): Promise<boolean> {
  const read = async (path: string): Promise<string | undefined> => {
    try {
      return await box.readFile(`${keyParts.workdir}/${path}`);
    } catch {
      return undefined;
    }
  };
  for (const [path, hash] of Object.entries(keyParts.lockfileHashes)) {
    const contents = await read(path);
    if (contents === undefined || sha256(contents) !== hash) {
      return false;
    }
  }
  if (keyParts.setupScriptHash !== undefined) {
    const contents = await read("t3.json");
    if (contents === undefined || sha256(contents) !== keyParts.setupScriptHash) {
      return false;
    }
  }
  return true;
}

export async function startSession(input: SessionStartInput): Promise<SessionStartResult> {
  // Validate everything that reaches a shell before any Box exists. Never echo the value.
  if (!BRANCH_NAME.test(input.branch)) {
    throw new Error("branch may only contain letters, digits, dots, dashes, slashes and underscores");
  }
  if (input.commitSha !== undefined && !SHA_40.test(input.commitSha)) {
    throw new Error("commitSha must be a full 40-hex SHA");
  }
  if (!WORKDIR_SAFE.test(input.keyParts.workdir)) {
    throw new Error("workdir may only contain letters, digits, dots, dashes, slashes and underscores");
  }

  const startedAt = Date.now();
  const workdir = input.keyParts.workdir;
  const key = computeSetupKey(input.keyParts, input.setupScript);
  const entry = await input.registry.get(key);
  const snapshotId = entry?.snapshotId ?? (await input.buildSnapshot()).snapshotId;
  const builtSnapshot = !entry;

  const boxAt = Date.now();
  const box = await input.provider.fromSnapshot(snapshotId, { secrets: input.secrets });
  const boxCreateMs = Date.now() - boxAt;

  // The token reaches git only through this helper, pinned to github.com; the helper file
  // stays for the crate server's own fetch/push during the session.
  const hasToken = typeof input.secrets.GITHUB_TOKEN === "string" && input.secrets.GITHUB_TOKEN !== "";
  const gitBase = hasToken
    ? "GIT_TERMINAL_PROMPT=0 git -c credential.helper= " +
      `-c ${sh(`credential.https://github.com.helper=!${HELPER_PATH}`)} `
    : "GIT_TERMINAL_PROMPT=0 git -c credential.helper= ";

  try {
    if (hasToken) {
      await box.writeFile(HELPER_PATH, CREDENTIAL_HELPER_SCRIPT);
      await mustRun(box, `chmod 700 ${HELPER_PATH}`, "credential helper setup");
    }

    const fetchAt = Date.now();
    await mustRun(box, `${gitBase}-C ${sh(workdir)} fetch origin`, "git fetch");
    if (input.commitSha) {
      await mustRun(
        box,
        `${gitBase}-C ${sh(workdir)} checkout --detach ${sh(input.commitSha)}`,
        "git checkout",
      );
    } else {
      // -B resets the local branch to the remote one, so force-pushes and moved branches are fine.
      await mustRun(
        box,
        `${gitBase}-C ${sh(workdir)} checkout -B ${sh(input.branch)} ${sh(`origin/${input.branch}`)}`,
        "git checkout (a deleted branch fails here: the branch is gone)",
      );
    }
    const fetchCheckoutMs = Date.now() - fetchAt;

    let slowPathMs: number | undefined;
    const stale = !(await keyFilesMatch(box, input.keyParts));
    if (stale) {
      const slowAt = Date.now();
      for (const command of input.keyParts.install) {
        await mustRun(box, `cd ${sh(workdir)} && ${command}`, "install");
      }
      if (input.setupScript) {
        await mustRun(box, `cd ${sh(workdir)} && ${input.setupScript}`, "setup script");
      }
      slowPathMs = Date.now() - slowAt;
    }

    const serverAt = Date.now();
    const server = await startServerInBox(box, {
      serverCommand: input.serverCommand,
      cwd: workdir,
      ...(input.readyTimeoutMs ? { readyTimeoutMs: input.readyTimeoutMs } : {}),
    });
    const environment: BoxEnvironment = {
      provider: input.provider.name,
      preview: server.preview,
      logs: server.logs,
      stop: async () => {
        await server.stop();
        await box.destroy().catch(() => undefined);
      },
    };
    return {
      environment,
      snapshotId,
      builtSnapshot,
      stale,
      timings: {
        boxCreateMs,
        fetchCheckoutMs,
        ...(slowPathMs !== undefined ? { slowPathMs } : {}),
        serverStartMs: Date.now() - serverAt,
        totalMs: Date.now() - startedAt,
      },
    };
  } catch (cause) {
    await box.destroy().catch(() => undefined);
    throw cause;
  }
}
