// @effect-diagnostics globalDate:off nodeBuiltinImport:off
/**
 * Ticket T5: start a session from a cached environment snapshot (design/T5-snapshot.md).
 *
 * A session Box comes from the snapshot registered for the snapshot key, gets the session's
 * secrets as SDK secrets, fetches and checks out the session's branch (or a pinned commit),
 * and starts the crate server. No clone, no install, no setup script. When the checkout no
 * longer matches the snapshot key (lockfiles or t3.json changed, or the branch added a
 * lockfile), install and the setup script from the CHECKED-OUT t3.json run once in the
 * session Box (slow path, with the session's secrets present: the repo's own scripts, same
 * trust as running them locally) and the snapshot is reported stale for T6 to refresh.
 *
 * Fallbacks: a registry entry the provider no longer holds is dropped and rebuilt through
 * the caller's full setup; a fromSnapshot failure retries once with a fresh build. Session
 * start never depends on a snapshot existing.
 *
 * Injection safety: the token reaches git only through a pinned credential helper (never in
 * the URL, .git/config or argv), every shell interpolation is single-quoted, and branch,
 * commit, workdir and secret names are validated before any Box is created. Rejected input
 * is never echoed.
 */
import { createHash } from "node:crypto";

import { loginHarnesses } from "./HarnessLogin.ts";
import { startServerInBox, type BoxEnvironment } from "./BoxEnvironment.ts";
import { PROVIDER_ENV, REPO_TOKEN_ENV } from "./CredentialStore.ts";
import { SESSION_CREDENTIAL_HELPER_SCRIPT, computeSetupKey } from "./EnvironmentSetup.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import type { SnapshotJournal } from "./SnapshotJournal.ts";
import type { SnapshotKeyParts, SnapshotRegistry } from "./SnapshotRegistry.ts";

/**
 * T25: the per-Box credential the host gateway presents to the Box's own crate server (design/T25-cloud-thread.md).
 * Random per session, handed over as an SDK secret like the provider key, never snapshotted.
 */
export const BOX_CREDENTIAL_ENV = "CRATE_BOX_CREDENTIAL";

const HELPER_PATH = "/tmp/crate-git-credential.sh";
const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA_40 = /^[0-9a-f]{40}$/;
const WORKDIR_SAFE = /^\/[A-Za-z0-9_./-]+$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
/** Lockfiles that drive install; a branch that adds one needs the slow path. */
const LOCKFILE_NAME =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum)$/;
/** Secret names a session may carry: the provider API keys plus the repo token (T4). */
const ALLOWED_SECRET_NAMES: ReadonlySet<string> = new Set([
  ...Object.values(PROVIDER_ENV),
  REPO_TOKEN_ENV,
  BOX_CREDENTIAL_ENV,
]);

/** Single-quote a value for sh. Inputs are allowlisted first; this is the second wall. */
/**
 * T22: git settings for every git process the crate server spawns, through git's own environment
 * config (GIT_CONFIG_COUNT/KEY/VALUE, git 2.31+). Same effect as the per-command `-c` flags used
 * during session start: user and system helpers cleared, one helper pinned to github.com, no
 * prompting. Nothing here is secret, so it is safe in the process record; the helper reads the
 * token from the Box's secret environment.
 */
export const SERVER_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "credential.helper",
  GIT_CONFIG_VALUE_0: "",
  GIT_CONFIG_KEY_1: "credential.https://github.com.helper",
  GIT_CONFIG_VALUE_1: `!${HELPER_PATH}`,
};

const sh = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export interface SessionStartInput {
  readonly provider: CrateSandboxProvider;
  readonly registry: SnapshotRegistry;
  readonly keyParts: SnapshotKeyParts;
  /**
   * Build the snapshot when the registry has none or the provider lost it (usually a closure
   * over setupEnvironment). Called again when fromSnapshot fails on a dead snapshot.
   */
  readonly buildSnapshot: () => Promise<{ snapshotId: string }>;
  /**
   * Session secrets from CredentialStore.sessionSecrets (provider key, repo token). Names are
   * validated against the T4 allowlist before any Box is created.
   */
  readonly secrets: Record<string, string>;
  /** Branch the session works on; must match the snapshot key's branch. */
  readonly branch: string;
  /** When set, the session pins this 40-hex commit and gets a detached checkout. */
  readonly commitSha?: string;
  readonly serverCommand: string;
  /**
   * The project's setup script string, used only for the registry key (computeSetupKey). The
   * slow path runs the scripts from the t3.json actually checked out, never this string.
   */
  readonly setupScript?: string;
  readonly readyTimeoutMs?: number;
  /**
   * T29: stop after the checkout and the harness key logins, before the crate server starts.
   * The device-login flow starts the server only after the owner approves the login. The
   * result's `environment` is absent then; `server` still says how to start it later.
   */
  readonly deferServerStart?: boolean;
  /**
   * T6: called (fire-and-forget) when the checkout no longer matches the snapshot key.
   * The consumer recomputes the key parts for the branch's CURRENT head and starts a
   * background rebuild (setupEnvironment); the session itself is already running.
   */
  readonly onStale?: () => void;
  /**
   * T6: when given, a dead branch pointer's snapshot id is journaled delete-pending (grace
   * period below), so a probe that lied still gets its snapshot deleted by the sweeper.
   */
  readonly journal?: SnapshotJournal;
  /** Grace period before a dead pointer's snapshot is deleted (default 24 h). */
  readonly deleteGraceMs?: number;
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
  /** The session Box, so the caller can record its id (BoxLifecycle.register). */
  readonly box: CrateBox;
  /** Absent when `deferServerStart` skipped the server start (T29 device login). */
  readonly environment?: BoxEnvironment;
  readonly snapshotId: string;
  /** True when buildSnapshot ran (no entry, dead snapshot, or failed restore). */
  readonly builtSnapshot: boolean;
  /** True when the checkout no longer matches the snapshot key; T6 should refresh. */
  readonly stale: boolean;
  /**
   * T26c: exactly what the crate server was started with (command, working directory, non-secret
   * process env). The host records it so a later reopen can start the same server in place.
   */
  readonly server: {
    readonly command: string;
    readonly cwd: string;
    readonly env?: Record<string, string>;
  };
  readonly timings: SessionStartTimings;
}

async function mustRun(box: CrateBox, command: string, what: string): Promise<string> {
  const result = await box.run(command);
  if (!result.ok) {
    throw new Error(`${what} failed: ${result.stderr || result.stdout}`.slice(0, 500));
  }
  return result.stdout;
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

/** Lockfiles tracked on the checked-out branch that the snapshot key does not know about. */
async function unknownLockfiles(box: CrateBox, keyParts: SnapshotKeyParts): Promise<boolean> {
  const stdout = await mustRun(box, `git -C ${sh(keyParts.workdir)} ls-files`, "lockfile listing");
  const known = new Set(Object.keys(keyParts.lockfileHashes));
  return stdout.split("\n").some((path) => LOCKFILE_NAME.test(path) && !known.has(path));
}

/** Setup script commands from the t3.json just checked out (runOnWorktreeCreate). */
async function checkedOutSetupScripts(box: CrateBox, workdir: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await box.readFile(`${workdir}/t3.json`);
  } catch {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Array.isArray((parsed as { scripts?: unknown }).scripts)
    ) {
      return [];
    }
    return (parsed as { scripts: unknown[] }).scripts
      .filter(
        (script): script is { command: string; runOnWorktreeCreate: true } =>
          typeof script === "object" &&
          script !== null &&
          (script as { runOnWorktreeCreate?: unknown }).runOnWorktreeCreate === true &&
          typeof (script as { command?: unknown }).command === "string",
      )
      .map((script) => script.command);
  } catch {
    return [];
  }
}

/** A plain git branch name, safe to put in a single-quoted shell word. */
export const isSafeBranchName = (branch: string): boolean =>
  BRANCH_NAME.test(branch) &&
  !branch.includes("..") &&
  !branch.includes("//") &&
  !branch.endsWith(".lock");

/** Validate everything that reaches a shell before any Box exists. Never echo the value. */
function assertSafeSessionInput(input: SessionStartInput): void {
  if (!isSafeBranchName(input.branch)) {
    throw new Error("branch must be a plain git branch name");
  }
  if (input.branch !== input.keyParts.branch) {
    throw new Error("the session branch must match the snapshot key's branch");
  }
  if (input.commitSha !== undefined && !SHA_40.test(input.commitSha)) {
    throw new Error("commitSha must be a full 40-hex SHA");
  }
  if (!WORKDIR_SAFE.test(input.keyParts.workdir) || input.keyParts.workdir.includes("..")) {
    throw new Error("workdir must be an absolute path of safe characters");
  }
  for (const name of Object.keys(input.secrets)) {
    if (!ENV_NAME.test(name) || !ALLOWED_SECRET_NAMES.has(name)) {
      throw new Error(
        "session secrets may only hold a provider key, the repo token and the Box credential",
      );
    }
  }
}

export async function startSession(input: SessionStartInput): Promise<SessionStartResult> {
  assertSafeSessionInput(input);

  const startedAt = Date.now();
  const workdir = input.keyParts.workdir;
  const key = computeSetupKey(input.keyParts, input.setupScript);

  // Resolve the snapshot: a registry entry counts only while the provider still holds it;
  // a restore failure rebuilds once through the caller's full setup.
  let builtSnapshot = false;
  const build = async (): Promise<string> => {
    builtSnapshot = true;
    return (await input.buildSnapshot()).snapshotId;
  };
  let snapshotId: string;
  // The hashes the checked-out files must match: the head's own key parts for an exact hit,
  // but the SNAPSHOT's stored hashes for a branch-pointer fallback — a snapshot built at an
  // older commit has that commit's node_modules, so matching the head's lockfiles would
  // prove nothing (the checked-out files trivially match the head's own key parts).
  let verifyParts: SnapshotKeyParts = input.keyParts;
  let usedBranchFallback = false;
  let fallbackUnverifiable = false;
  const entry = await input.registry.get(key);
  if (entry && (await input.provider.hasSnapshot(entry.snapshotId))) {
    snapshotId = entry.snapshotId;
  } else {
    if (entry) {
      await input.registry.remove(key);
    }
    // T6 per-branch pointer: on an exact-key miss, start from the branch's latest ready
    // snapshot and take the slow path for what changed, instead of a full build. The
    // commit SHA in the key makes every push a new key; the pointer keeps starts fast.
    const branchEntry = await input.registry.resolveBranch(
      input.keyParts.repo.toLowerCase(),
      input.keyParts.branch,
    );
    if (branchEntry && (await input.provider.hasSnapshot(branchEntry.snapshotId))) {
      snapshotId = branchEntry.snapshotId;
      usedBranchFallback = true;
      if (branchEntry.keyHashes) {
        const { setupScriptHash: _headSetupScriptHash, ...headRest } = input.keyParts;
        verifyParts =
          branchEntry.keyHashes.setupScriptHash !== undefined
            ? {
                ...headRest,
                lockfileHashes: branchEntry.keyHashes.lockfileHashes,
                setupScriptHash: branchEntry.keyHashes.setupScriptHash,
              }
            : { ...headRest, lockfileHashes: branchEntry.keyHashes.lockfileHashes };
      } else {
        // A pre-T6 entry without stored hashes cannot prove freshness: take the slow path
        // and let the refresh rebuild it with hashes.
        fallbackUnverifiable = true;
      }
    } else {
      if (branchEntry) {
        // Dead pointer: drop it (and its entry) so later starts stop probing a gone id,
        // and journal the id so the sweeper deletes it if the probe lied.
        const dropped = await input.registry.dropBranch(
          input.keyParts.repo.toLowerCase(),
          input.keyParts.branch,
        );
        const graceMs = input.deleteGraceMs ?? 24 * 60 * 60 * 1000;
        if (dropped) {
          await input.journal
            ?.ensureDeletePending(dropped.snapshotId, Date.now() + graceMs, Date.now())
            .catch(() => undefined);
        }
      }
      snapshotId = await build();
    }
  }

  const boxAt = Date.now();
  let box: CrateBox;
  try {
    box = await input.provider.fromSnapshot(snapshotId, { secrets: input.secrets });
  } catch {
    // The provider lost the snapshot between probe and create: rebuild once, then give up.
    await input.registry.remove(key).catch(() => undefined);
    snapshotId = await build();
    box = await input.provider.fromSnapshot(snapshotId, { secrets: input.secrets });
  }
  const boxCreateMs = Date.now() - boxAt;

  // The token reaches git only through this helper, pinned to github.com; the helper file
  // stays for the crate server's own fetch/push during the session.
  const hasToken =
    typeof input.secrets.GITHUB_TOKEN === "string" && input.secrets.GITHUB_TOKEN !== "";
  const gitBase = hasToken
    ? "GIT_TERMINAL_PROMPT=0 git -c credential.helper= " +
      `-c ${sh(`credential.https://github.com.helper=!${HELPER_PATH}`)} `
    : "GIT_TERMINAL_PROMPT=0 git -c credential.helper= ";

  try {
    if (hasToken) {
      await box.writeFile(HELPER_PATH, SESSION_CREDENTIAL_HELPER_SCRIPT);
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
    // A t3.json that the head ADDED since the snapshot was built (the snapshot's stored
    // hashes know none) means its setup scripts never ran: slow path.
    const t3jsonAppeared =
      usedBranchFallback &&
      verifyParts.setupScriptHash === undefined &&
      input.keyParts.setupScriptHash !== undefined;
    const stale =
      fallbackUnverifiable ||
      t3jsonAppeared ||
      !(await keyFilesMatch(box, verifyParts)) ||
      (await unknownLockfiles(box, verifyParts));
    if (stale) {
      const slowAt = Date.now();
      for (const command of input.keyParts.install) {
        await mustRun(box, `cd ${sh(workdir)} && ${command}`, "install");
      }
      // The setup scripts come from the t3.json just checked out, not the caller's string:
      // the branch is what runs, with the session's secrets present (same trust as local).
      for (const command of await checkedOutSetupScripts(box, workdir)) {
        await mustRun(box, `cd ${sh(workdir)} && ${command}`, "setup script");
      }
      slowPathMs = Date.now() - slowAt;
      // T6 consumes the stale report: a background rebuild for the branch's current head.
      // Fire-and-forget: the session is already running and must not wait on it.
      if (input.onStale) {
        try {
          input.onStale();
        } catch {
          // A consumer bug must never break a session start.
        }
      }
    }

    // T7: Codex needs an explicit API-key login (HarnessLogin.ts); the key stays off argv.
    await loginHarnesses(box, input.secrets);

    // T29: the device-login path starts the server only after the owner approves the login.
    if (input.deferServerStart) {
      return {
        box,
        snapshotId,
        builtSnapshot,
        stale,
        server: {
          command: input.serverCommand,
          cwd: workdir,
          ...(hasToken ? { env: { ...SERVER_GIT_ENV } } : {}),
        },
        timings: {
          boxCreateMs,
          fetchCheckoutMs,
          ...(slowPathMs !== undefined ? { slowPathMs } : {}),
          serverStartMs: 0,
          totalMs: Date.now() - startedAt,
        },
      };
    }

    const serverAt = Date.now();
    const serverEnv = hasToken ? { ...SERVER_GIT_ENV } : undefined;
    const server = await startServerInBox(box, {
      serverCommand: input.serverCommand,
      cwd: workdir,
      ...(serverEnv ? { env: serverEnv } : {}),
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
      box,
      environment,
      snapshotId,
      builtSnapshot,
      stale,
      server: {
        command: input.serverCommand,
        cwd: workdir,
        ...(serverEnv ? { env: serverEnv } : {}),
      },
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
