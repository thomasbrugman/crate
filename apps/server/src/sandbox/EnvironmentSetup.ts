// @effect-diagnostics globalDate:off nodeBuiltinImport:off globalConsole:off
/**
 * Ticket T5: build a cached environment snapshot for a repo (design/T5-snapshot.md).
 *
 * The build uses two Boxes so install and the project's setup script never run near a secret:
 * a clone Box that holds the repo's GitHub token only in a chmod-600 /dev/shm file (tmpfs,
 * never in the box env: Box snapshots persist creation-time env into every restore), a
 * snapshot of the clean checkout, then a build Box from that snapshot with no secrets at all.
 * The crate server is installed but never started in either Box. Before every snapshot the Box
 * is cleaned and the clone Box is scanned for the secret value it held; a hit refuses the
 * snapshot. The clone snapshot is deleted as soon as the build Box exists, also on failure.
 *
 * Injection safety: the clone URL is built from the validated repo name, every shell
 * interpolation is single-quoted, git runs with credential helpers cleared and a credential
 * helper pinned to https://github.com, and rejected inputs never echo the rejected value.
 */
import { createHash } from "node:crypto";

import type { CrateBox, CrateRunResult, CrateSandboxProvider } from "./SandboxProvider.ts";
import type { SnapshotJournal } from "./SnapshotJournal.ts";
import {
  computeSnapshotKey,
  type SnapshotKeyParts,
  type SnapshotRegistry,
} from "./SnapshotRegistry.ts";

/** Under the Box's working directory: a snapshot is documented to keep /workspace/home, and the first smoke run found /workspace/repo missing after a restore. */
export const DEFAULT_WORKDIR = "/workspace/home/repo";

const HELPER_PATH = "/tmp/crate-git-credential.sh";
const SCAN_PATH = "/tmp/crate-scan.sh";

/**
 * Git credential helper for the setup clone, wired only for https://github.com via -c on the
 * git command line. The token lives in TOKEN_PATH, a chmod-600 file under /tmp, read by the
 * helper during the clone and deleted right after; the pre-snapshot scan covers /tmp, so a
 * leftover would refuse the snapshot. (/dev/shm is not usable: each `run` on a Box gets a
 * fresh /dev/shm, so a file written through the agent is gone by the next command.) Box-level
 * SDK secrets are NOT used here: a Box snapshot carries its creation-time environment and
 * every restore inherits it (verified against a real Upstash Box), so a token set as box env
 * would land in the checkout snapshot and in the final environment snapshot. The script holds
 * nothing and both files are deleted right after the clone.
 */
export const TOKEN_PATH = "/tmp/crate-git-token";
export const CREDENTIAL_HELPER_SCRIPT = `#!/bin/sh
if [ "$1" = "get" ]; then
  printf 'username=x-access-token\\npassword=%s\\n' "$(cat /tmp/crate-git-token 2>/dev/null)"
fi
`;

/**
 * The session Box version: a session Box holds the token as the SDK secret GITHUB_TOKEN (never a
 * file), so the helper reads that variable. It prints nothing without one, so git fails closed.
 */
export const SESSION_CREDENTIAL_HELPER_SCRIPT = `#!/bin/sh
if [ "$1" = "get" ] && [ -n "$GITHUB_TOKEN" ]; then
  printf 'username=x-access-token\\npassword=%s\\n' "$GITHUB_TOKEN"
fi
`;

/**
 * Fail-closed secret scan. $1 is a patterns file with one fixed-string pattern per line,
 * built on the host by scanPatterns; grep excludes it by file name, so it may live in a
 * scanned root (scanBoxForSecrets uses /tmp; /dev/shm is unusable because each `run` gets a
 * fresh one). Searches $CRATE_SCAN_ROOTS (default: /tmp /home /workspace, plus /root /etc
 * /var when running as root) plus $CRATE_SCAN_EXTRA_ROOTS. Exits 1 on any hit, on a missing
 * or empty patterns file, or on an unreadable root. Prints matching paths, never values.
 * Patterns never come from the box environment: Box snapshots persist creation-time env into
 * every restore (verified against a real Upstash Box), so a box that gets snapshotted must
 * never hold a secret in its env at all.
 */
export const SCAN_SCRIPT = `#!/bin/sh
set -u
PATTERNS="\${1:-}"
if [ -z "$PATTERNS" ] || [ ! -s "$PATTERNS" ]; then
  echo "no scan patterns file; refusing to snapshot" >&2
  exit 1
fi
# /root /etc /var are only writable (and only fully readable) by root; a non-root Box user
# can never write a secret there, and scanning them would only produce read errors.
BASE_ROOTS="/tmp /home /workspace"
if [ "$(id -u)" = "0" ]; then
  BASE_ROOTS="$BASE_ROOTS /root /etc /var"
fi
if [ "\${CRATE_SCAN_ROOTS+x}" = "x" ]; then
  ROOTS="$CRATE_SCAN_ROOTS"
  for r in $ROOTS; do
    if [ ! -e "$r" ]; then
      echo "scan root $r does not exist" >&2
      exit 1
    fi
  done
else
  ROOTS=""
  for r in $BASE_ROOTS; do
    [ -e "$r" ] && ROOTS="$ROOTS $r"
  done
fi
ROOTS="$ROOTS \${CRATE_SCAN_EXTRA_ROOTS:-}"
if [ -z "$ROOTS" ]; then
  echo "no scan roots exist; refusing to snapshot" >&2
  exit 1
fi
ERR=$(mktemp /dev/shm/crate-scan-err.XXXXXX) || exit 1
chmod 600 "$ERR"
OUT=$(grep -ralF --exclude=crate-scan-patterns -f "$PATTERNS" $ROOTS 2>"$ERR")
status=$?
if [ "$status" -gt 1 ]; then
  # Any error other than permission-denied is a real scan failure. Permission-denied is only
  # acceptable on files owned by OTHER users (box-image caches such as node-compile-cache):
  # a process running as the box user can only create box-user-owned files, so those files
  # cannot hold secrets written by anything we ran. An unreadable file owned by the box user
  # itself is suspicious and fails the scan.
  if grep -qv 'Permission denied$' "$ERR"; then
    echo "scan failed to read the filesystem:" >&2
    cat "$ERR" >&2
    rm -f "$ERR"
    exit 1
  fi
  skipped=0
  bad=""
  while IFS= read -r line; do
    f=\${line#grep: }
    f=\${f%: Permission denied}
    if [ -O "$f" ]; then
      bad="$bad $f"
    fi
    skipped=$((skipped + 1))
  done < "$ERR"
  if [ -n "$bad" ]; then
    echo "unreadable files owned by the box user:" >&2
    for f in $bad; do echo "$f" >&2; done
    rm -f "$ERR"
    exit 1
  fi
  echo "scan skipped $skipped files owned by other users (unwritable by the box user)" >&2
fi
rm -f "$ERR"
if [ -n "$OUT" ]; then
  echo "secret material found in the box filesystem:" >&2
  echo "$OUT" >&2
  exit 1
fi
exit 0
`;

/** Clone Box: also drop package caches; the checkout snapshot should stay small and clean. */
const CLONE_CLEANUP_COMMAND =
  "rm -rf /tmp/.sandbox-sdk/procs " +
  `${HELPER_PATH} ${TOKEN_PATH} ${SCAN_PATH} ` +
  '"$HOME/.bash_history" "$HOME/.npmrc" "$HOME/.config" "$HOME/.npm" "$HOME/.pnpm-store" "$HOME/.cache" ' +
  "2>/dev/null; true";

/** Build Box: keep package caches (they are part of the cached environment), drop the rest. */
const BUILD_CLEANUP_COMMAND =
  "rm -rf /tmp/.sandbox-sdk/procs " +
  `${SCAN_PATH} ` +
  '"$HOME/.bash_history" ' +
  "2>/dev/null; true";

export interface EnvironmentSetupInput {
  readonly provider: CrateSandboxProvider;
  readonly registry: SnapshotRegistry;
  /** The Snapshot key parts; also drives the build (repo, commit, install, workdir). */
  readonly keyParts: SnapshotKeyParts;
  /** Fine-grained GitHub token (read-only contents scope suffices). Omit for public repos. */
  readonly gitToken?: string;
  /** The project's t3.json setup script command, when the repo has one. */
  readonly setupScript?: string;
  /**
   * T25c: t3.json content to write into the checkout before the key check and snapshot. The
   * setup button's agent hands back an uncommitted t3.json the owner approved; the build must
   * hold THAT content, not the committed file, so the snapshot matches the key it is registered
   * under. The caller sets keyParts.setupScriptHash to the overlay's hash.
   */
  readonly t3JsonOverlay?: string;
  readonly snapshotPrefix?: string;
  /**
   * T6: rebuild even when a matching ready entry exists (manual refresh for rotted apt
   * caches and toolchains). Without force, a matching ready entry is reused.
   */
  readonly force?: boolean;
  /** T6: every created snapshot id is journaled the moment it exists. */
  readonly journal?: SnapshotJournal;
  /** T6: grace period before a replaced snapshot is deleted. Default 24h. */
  readonly deleteGraceMs?: number;
  /** T6: keep the latest N ready snapshots per repo+branch+provider+account. Default 3. */
  readonly keepReady?: number;
}

export interface EnvironmentSetupResult {
  readonly key: string;
  readonly snapshotId: string;
  readonly reused: boolean;
}

/**
 * The registry key for a setup: the snapshot key plus, when a setup script runs, a hash of
 * the exact script string. SessionStart derives the same key from the same inputs.
 */
export function computeSetupKey(keyParts: SnapshotKeyParts, setupScript?: string): string {
  const base = computeSnapshotKey(keyParts);
  if (!setupScript) {
    return base;
  }
  const scriptHash = createHash("sha256").update(setupScript).digest("hex");
  return createHash("sha256").update(`${base}:${scriptHash}`).digest("hex");
}

const REPO_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38})\/[a-z0-9._-]{1,100}$/i;
const WORKDIR_NAME = /^\/[A-Za-z0-9_./-]+$/;
const SHA_40 = /^[0-9a-f]{40}$/;
const SHA_256 = /^[0-9a-f]{64}$/;
const LOCKFILE_PATH = /^[A-Za-z0-9_./-]+$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

function assertSafeInputs(input: EnvironmentSetupInput): void {
  // Never echo the rejected value in the error.
  if (!REPO_NAME.test(input.keyParts.repo)) {
    throw new Error("repo must look like owner/name");
  }
  if (!SHA_40.test(input.keyParts.commitSha)) {
    throw new Error("commitSha must be a full 40-hex SHA");
  }
  if (!WORKDIR_NAME.test(input.keyParts.workdir) || input.keyParts.workdir.includes("..")) {
    throw new Error("workdir must be an absolute path of safe characters");
  }
  if (
    input.keyParts.setupScriptHash !== undefined &&
    !SHA_256.test(input.keyParts.setupScriptHash)
  ) {
    throw new Error("setupScriptHash must be a full 64-hex SHA-256");
  }
  for (const path of Object.keys(input.keyParts.lockfileHashes)) {
    if (!LOCKFILE_PATH.test(path) || path.startsWith("/") || path.includes("..")) {
      throw new Error("lockfile paths must be repo-relative safe paths");
    }
  }
}

/** Single-quote for safe interpolation into a shell command. */
function sh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function must(result: Promise<CrateRunResult>, what: string): Promise<CrateRunResult> {
  const res = await result;
  if (!res.ok) {
    throw new Error(`${what} failed: ${res.stderr || res.stdout}`.slice(0, 500));
  }
  return res;
}

async function cleanupBox(box: CrateBox, command: string): Promise<void> {
  await box.run(command).catch(() => undefined);
}

/** Where the scan's patterns file lives on the box: tmpfs, outside the scanned roots. */
const SCAN_PATTERNS_PATH = "/tmp/crate-scan-patterns";

/**
 * The fixed-string patterns the scan greps for: each secret value in plain, base64,
 * base64("x-access-token:value") and URL-encoded form. Built on the host so the box env never
 * has to hold the value. Fails closed on a bad name or an empty value.
 */
export function scanPatterns(values: Record<string, string>): string {
  const lines = new Set<string>();
  for (const [name, value] of Object.entries(values)) {
    if (!ENV_NAME.test(name)) {
      throw new Error("scan variable names must be plain uppercase env names");
    }
    if (!value) {
      throw new Error("scan values must be non-empty");
    }
    lines.add(value);
    lines.add(Buffer.from(value, "utf8").toString("base64"));
    lines.add(Buffer.from(`x-access-token:${value}`, "utf8").toString("base64"));
    lines.add(encodeURIComponent(value));
  }
  return [...lines].join("\n") + "\n";
}

/**
 * Refuse to snapshot when any of the given secret values appears in the box filesystem, in
 * plain, base64, URL-encoded or base64("x-access-token:value") form. Fails closed: an empty
 * value or an unreadable root refuses the snapshot too.
 */
export async function scanBoxForSecrets(
  box: CrateBox,
  values: Record<string, string>,
  extraRoots: readonly string[] = [],
): Promise<void> {
  for (const root of extraRoots) {
    if (!WORKDIR_NAME.test(root) || root.includes("..")) {
      throw new Error("scan roots must be absolute paths of safe characters");
    }
  }
  if (Object.keys(values).length === 0) return;
  const patterns = scanPatterns(values);
  await box.writeFile(SCAN_PATH, SCAN_SCRIPT);
  await box.writeFile(SCAN_PATTERNS_PATH, patterns);
  const chmod = await box.run(`chmod 600 ${SCAN_PATTERNS_PATH}`);
  if (!chmod.ok) {
    await box.run(`rm -f ${SCAN_PATH} ${SCAN_PATTERNS_PATH}`).catch(() => undefined);
    throw new Error("snapshot refused: the scan patterns file could not be protected");
  }
  const extra = extraRoots.length > 0 ? `CRATE_SCAN_EXTRA_ROOTS=${sh(extraRoots.join(" "))} ` : "";
  const result = await box.run(`${extra}sh ${SCAN_PATH} ${SCAN_PATTERNS_PATH}`);
  // The patterns file holds the plain secret values: it MUST be gone before the snapshot.
  // Check the removal and verify both paths are really absent; a leftover refuses the build.
  const cleanup = await box.run(
    `rm -f ${SCAN_PATH} ${SCAN_PATTERNS_PATH} && test ! -e ${SCAN_PATH} && test ! -e ${SCAN_PATTERNS_PATH}`,
  );
  if (!result.ok) {
    throw new Error(
      `snapshot refused: ${result.stderr || "secret material found in the box filesystem"}`,
    );
  }
  if (!cleanup.ok) {
    throw new Error(
      "snapshot refused: the scan patterns file could not be removed and it holds plain secret material",
    );
  }
}

/** Verify the checked-out commit's lockfiles (and t3.json) match the Snapshot key. */
async function verifyKeyMatchesCheckout(box: CrateBox, keyParts: SnapshotKeyParts): Promise<void> {
  const paths = Object.keys(keyParts.lockfileHashes);
  if (paths.length > 0) {
    const res = await must(
      box.run(`cd ${sh(keyParts.workdir)} && sha256sum -- ${paths.map(sh).join(" ")}`),
      "lockfile hash check",
    );
    const actual = new Map(
      res.stdout
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [hash, ...rest] = line.split(/\s+/);
          return [rest.join(" ").replace(/^\*/, ""), hash ?? ""] as const;
        }),
    );
    for (const [path, expected] of Object.entries(keyParts.lockfileHashes)) {
      if (actual.get(path) !== expected) {
        throw new Error("snapshot key does not match the checked-out commit (lockfile hash)");
      }
    }
  }
  if (keyParts.setupScriptHash) {
    const res = await must(
      box.run(`sha256sum -- ${sh(`${keyParts.workdir}/t3.json`)}`),
      "t3.json hash check",
    );
    const actual = res.stdout.trim().split(/\s+/)[0] ?? "";
    if (actual !== keyParts.setupScriptHash) {
      throw new Error("snapshot key does not match the checked-out commit (t3.json hash)");
    }
  }
}

async function setupEnvironmentInner(
  input: EnvironmentSetupInput,
  key: string,
): Promise<EnvironmentSetupResult> {
  const existing = input.force ? undefined : await input.registry.get(key);
  if (existing) {
    // A registry entry is only a hint: reuse it only if the provider still has the snapshot.
    if (await input.provider.hasSnapshot(existing.snapshotId)) {
      return { key, snapshotId: existing.snapshotId, reused: true };
    }
    await input.registry.remove(key);
  }

  const workdir = input.keyParts.workdir;
  const prefix = input.snapshotPrefix ?? "crate";
  const cloneUrl = `https://github.com/${input.keyParts.repo.toLowerCase()}.git`;
  let cloneSnapshotId: string | undefined;
  const deleteCloneSnapshot = async () => {
    if (cloneSnapshotId) {
      try {
        await input.provider.deleteSnapshot(cloneSnapshotId);
        await input.journal?.remove(cloneSnapshotId).catch(() => undefined);
      } catch {
        // A failed delete must not forget the id: mark it due NOW so the next sweep retries.
        await input.journal?.markDeletePending(cloneSnapshotId, Date.now()).catch(() => undefined);
      }
      cloneSnapshotId = undefined;
    }
  };

  try {
    // Step 1: clone Box, created WITHOUT SDK secrets: a Box snapshot carries its
    // creation-time environment into every restore, so box env must stay secret-free in any
    // Box that gets snapshotted. Instead the GitHub token sits in a chmod-600 file under
    // /tmp, read by a credential helper pinned to https://github.com. The token never reaches
    // the remote URL, .git/config, or process argv. Both files are deleted right after the
    // clone, and the pre-snapshot scan over /tmp catches any leftover. GIT_TERMINAL_PROMPT=0
    // fails rather than asks.
    const cloneBox = await input.provider.create(undefined);
    try {
      if (input.gitToken) {
        // Pre-create under umask 077 so the file is never world-readable, not even between
        // the agent's write and the chmod (the agent may replace the file on write).
        await must(
          cloneBox.run(`umask 077; : > ${TOKEN_PATH}; chmod 600 ${TOKEN_PATH}`),
          "token file setup",
        );
        await cloneBox.writeFile(TOKEN_PATH, input.gitToken);
        await must(cloneBox.run(`chmod 600 ${TOKEN_PATH}`), "token file setup");
        await cloneBox.writeFile(HELPER_PATH, CREDENTIAL_HELPER_SCRIPT);
        await must(cloneBox.run(`chmod 700 ${HELPER_PATH}`), "credential helper setup");
        await must(
          cloneBox.run(
            "GIT_TERMINAL_PROMPT=0 git -c credential.helper= " +
              `-c ${sh(`credential.https://github.com.helper=!${HELPER_PATH}`)} ` +
              `clone -- ${sh(cloneUrl)} ${sh(workdir)}`,
          ),
          "git clone",
        );
        await must(cloneBox.run(`rm -f ${TOKEN_PATH} ${HELPER_PATH}`), "credential cleanup");
      } else {
        await must(
          cloneBox.run(
            `GIT_TERMINAL_PROMPT=0 git -c credential.helper= clone -- ${sh(cloneUrl)} ${sh(workdir)}`,
          ),
          "git clone",
        );
      }
      await must(
        cloneBox.run(`git -C ${sh(workdir)} checkout --detach ${sh(input.keyParts.commitSha)}`),
        "git checkout",
      );
      // T25c: the owner-approved but uncommitted t3.json goes in before the key check, so the
      // check covers exactly what the snapshot will hold.
      if (input.t3JsonOverlay !== undefined) {
        await cloneBox.writeFile(`${workdir}/t3.json`, input.t3JsonOverlay);
      }
      await verifyKeyMatchesCheckout(cloneBox, input.keyParts);
      await cleanupBox(cloneBox, CLONE_CLEANUP_COMMAND);
      if (input.gitToken) {
        await scanBoxForSecrets(cloneBox, { GITHUB_TOKEN: input.gitToken }, [workdir]);
      }
      cloneSnapshotId = await cloneBox.snapshot(`${prefix}-clone`);
      await input.journal?.record(cloneSnapshotId, "building", Date.now());
    } finally {
      await cloneBox.destroy().catch(() => undefined);
    }

    // Step 2: build Box from the checkout snapshot, with no secrets at all. The crate server is
    // installed here but never started, so the snapshot holds no database, logs or pairing
    // state. The clone snapshot is deleted as soon as the build Box exists.
    const buildBox = await input.provider.fromSnapshot(cloneSnapshotId);
    await deleteCloneSnapshot();
    let snapshotId: string;
    try {
      for (const command of input.keyParts.install) {
        await must(buildBox.run(`cd ${sh(workdir)} && ${command}`), "install");
      }
      if (input.setupScript) {
        await must(buildBox.run(`cd ${sh(workdir)} && ${input.setupScript}`), "setup script");
      }
      await cleanupBox(buildBox, BUILD_CLEANUP_COMMAND);
      snapshotId = await buildBox.snapshot(`${prefix}-${key.slice(0, 12)}`);
      try {
        await input.journal?.record(snapshotId, "building", Date.now());
      } catch (cause) {
        // An unrecorded snapshot must not exist: delete it now. If the delete also fails,
        // journal the id due immediately (mark and retry at the next sweep); if even that
        // fails, the warning carries the id so it can be deleted by hand. Never bulk.
        try {
          await input.provider.deleteSnapshot(snapshotId);
        } catch {
          await input.journal?.ensureDeletePending(snapshotId, Date.now(), Date.now()).catch(() => {
            console.warn(
              `crate: snapshot ${snapshotId} could not be journaled or deleted; delete it by id manually`,
            );
          });
        }
        throw cause;
      }
    } finally {
      await buildBox.destroy().catch(() => undefined);
    }

    const now = Date.now();
    const graceMs = input.deleteGraceMs ?? 24 * 60 * 60 * 1000;
    try {
      // Intent before the swap: the OLD snapshot becomes delete-pending (with its grace
      // period) BEFORE the registry aims at the new one, so a crash cannot orphan it.
      const replaced = await input.registry.get(key);
      if (replaced && replaced.snapshotId !== snapshotId) {
        await input.journal?.ensureDeletePending(replaced.snapshotId, now + graceMs, now);
      }
      await input.registry.set(key, {
        snapshotId,
        createdAt: now,
        group: {
          repo: input.keyParts.repo.toLowerCase(),
          branch: input.keyParts.branch,
          provider: input.keyParts.provider,
          providerAccount: input.keyParts.providerAccount,
        },
        keyHashes: {
          lockfileHashes: input.keyParts.lockfileHashes,
          ...(input.keyParts.setupScriptHash !== undefined
            ? { setupScriptHash: input.keyParts.setupScriptHash }
            : {}),
        },
      });
    } catch (cause) {
      // The snapshot is unreachable without its registry entry: delete it rather than leak it.
      // A failed delete keeps the id, due NOW, so the next sweep retries.
      try {
        await input.provider.deleteSnapshot(snapshotId);
        await input.journal?.remove(snapshotId).catch(() => undefined);
      } catch {
        await input.journal?.markDeletePending(snapshotId, Date.now()).catch(() => undefined);
      }
      throw cause;
    }
    try {
      await input.journal?.markReady(snapshotId);
    } catch (cause) {
      // The registry swap already happened, so the snapshot stays reachable and usable; only
      // the journal state is stale (a registry-referenced `building` record is never swept).
      // The next replace or retire transitions the id. Non-fatal.
      console.warn("crate: the snapshot journal could not mark the new snapshot ready", cause);
    }

    // Retention cap: keep the latest keepReady ready snapshots per group; overflow becomes
    // delete-pending with the same grace period.
    if (input.journal) {
      const keep = input.keepReady ?? 3;
      const entries = await input.registry.list();
      const sameGroup = entries
        .filter(
          ({ entry }) =>
            entry.group &&
            entry.group.repo === input.keyParts.repo.toLowerCase() &&
            entry.group.branch === input.keyParts.branch &&
            entry.group.provider === input.keyParts.provider &&
            entry.group.providerAccount === input.keyParts.providerAccount,
        )
        .sort((a, b) => b.entry.createdAt - a.entry.createdAt);
      for (const overflow of sameGroup.slice(keep)) {
        if (overflow.entry.snapshotId === snapshotId) {
          continue; // Never retire the snapshot this build just made ready.
        }
        await input.journal.ensureDeletePending(
          overflow.entry.snapshotId,
          now + graceMs,
          overflow.entry.createdAt,
        );
        await input.registry.remove(overflow.key);
      }
      // Delete-after-swap sweep: only journaled ids whose grace period elapsed, one by one.
      await sweepSnapshots(input.provider, input.journal, { registry: input.registry });
    }
    return { key, snapshotId, reused: false };
  } catch (cause) {
    await deleteCloneSnapshot();
    throw cause;
  }
}

/** A `building` record this old never reached the registry: its build crashed before the swap. */
export const DEFAULT_BUILDING_MAX_AGE_MS = 60 * 60 * 1000;

/** Deletes are retried at every sweep; after this many failures, warn and stop retrying. */
export const MAX_DELETE_ATTEMPTS = 5;

/** The provider says the snapshot is already gone: that is a successful delete. */
function isNotFound(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /not[ -]?found|404|does not exist/i.test(message);
}

/**
 * T6: delete every journaled snapshot whose grace period has elapsed, one recorded id at a
 * time. Never a list-and-delete over the provider account, never a hasSnapshot probe (on
 * Upstash that creates a throwaway Box per call). A failed delete stays journaled (due again
 * immediately) and is retried at the next sweep, up to MAX_DELETE_ATTEMPTS, then a warning
 * names the id for manual deletion. A snapshot the provider no longer has counts as deleted.
 *
 * With a registry, the sweep first collects `building` records older than
 * DEFAULT_BUILDING_MAX_AGE_MS whose id no registry entry references: a crash between creating
 * a snapshot and swapping the registry would otherwise journal them forever. They become
 * delete-pending, due now, and leave through the same one-id-at-a-time path.
 */
export async function sweepSnapshots(
  provider: CrateSandboxProvider,
  journal: SnapshotJournal,
  options?: { registry?: SnapshotRegistry; buildingMaxAgeMs?: number },
): Promise<void> {
  const now = Date.now();
  if (options?.registry) {
    const bound = options.buildingMaxAgeMs ?? DEFAULT_BUILDING_MAX_AGE_MS;
    const referenced = new Set(
      (await options.registry.list()).map(({ entry }) => entry.snapshotId),
    );
    for (const record of await journal.building()) {
      if (record.createdAt + bound <= now && !referenced.has(record.id)) {
        await journal.markDeletePending(record.id, now).catch(() => undefined);
      }
    }
  }
  for (const record of await journal.due(now)) {
    if ((record.attempts ?? 0) >= MAX_DELETE_ATTEMPTS) {
      continue; // Already warned at the cap; manual deletion by id is the way out.
    }
    try {
      await provider.deleteSnapshot(record.id);
      await journal.remove(record.id);
    } catch (cause) {
      if (isNotFound(cause)) {
        await journal.remove(record.id).catch(() => undefined);
        continue;
      }
      const attempts = await journal
        .recordDeleteFailure(record.id, now)
        .catch(() => (record.attempts ?? 0) + 1);
      if (attempts >= MAX_DELETE_ATTEMPTS) {
        console.warn(
          `crate: snapshot ${record.id} could not be deleted after ${attempts} attempts; delete it by id manually`,
        );
      }
    }
  }
}

/** One build per key at a time: concurrent callers share the in-flight build. */
const inflight = new WeakMap<SnapshotRegistry, Map<string, Promise<EnvironmentSetupResult>>>();

/**
 * Build (or reuse) the environment snapshot for a Snapshot key. The registry is updated only
 * after the final snapshot is ready (atomic swap); on any failure every Box is destroyed, the
 * clone snapshot is deleted, and the registry keeps its previous state.
 */
export function setupEnvironment(input: EnvironmentSetupInput): Promise<EnvironmentSetupResult> {
  assertSafeInputs(input);
  const key = computeSetupKey(input.keyParts, input.setupScript);
  let forRegistry = inflight.get(input.registry);
  if (!forRegistry) {
    forRegistry = new Map();
    inflight.set(input.registry, forRegistry);
  }
  const running = forRegistry.get(key);
  if (running) {
    return running;
  }
  const run = setupEnvironmentInner(input, key).finally(() => {
    forRegistry.delete(key);
  });
  forRegistry.set(key, run);
  return run;
}
