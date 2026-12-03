// @effect-diagnostics globalDate:off nodeBuiltinImport:off
/**
 * Ticket T5: build a cached environment snapshot for a repo (design/T5-snapshot.md).
 *
 * The build uses two Boxes so install and the project's setup script never run near a secret:
 * a clone Box that holds only the repo's GitHub token as an SDK secret, a snapshot of the clean
 * checkout, then a build Box from that snapshot with no secrets at all. The crate server is
 * installed but never started in either Box. Before every snapshot the Box is cleaned and the
 * clone Box is scanned for the secret values it held; a hit refuses the snapshot. The clone
 * snapshot is deleted as soon as the build Box exists, also on failure.
 *
 * Injection safety: the clone URL is built from the validated repo name, every shell
 * interpolation is single-quoted, git runs with credential helpers cleared and a credential
 * helper pinned to https://github.com, and rejected inputs never echo the rejected value.
 */
import { createHash } from "node:crypto";

import type { CrateBox, CrateRunResult, CrateSandboxProvider } from "./SandboxProvider.ts";
import { computeSnapshotKey, type SnapshotKeyParts, type SnapshotRegistry } from "./SnapshotRegistry.ts";

export const DEFAULT_WORKDIR = "/workspace/repo";

const HELPER_PATH = "/tmp/crate-git-credential.sh";
const SCAN_PATH = "/tmp/crate-scan.sh";

/**
 * Git credential helper for the setup clone, wired only for https://github.com via -c on the
 * git command line. The token stays in the box's SDK secret environment; the script holds
 * nothing and is deleted right after the clone.
 */
export const CREDENTIAL_HELPER_SCRIPT = `#!/bin/sh
if [ "$1" = "get" ]; then
  printf 'username=x-access-token\\npassword=%s\\n' "\${GITHUB_TOKEN:-}"
fi
`;

/**
 * Fail-closed secret scan. Searches the roots in $CRATE_SCAN_ROOTS (default: the whole
 * user-writable filesystem) for the values of the env vars named in "$@", each in plain,
 * base64, URL-encoded and base64("x-access-token:value") form. Exits 1 on any hit, on an
 * unset named variable, or on an empty pattern set. Prints matching paths, never values. The
 * patterns file lives in /dev/shm, outside the scanned roots.
 */
export const SCAN_SCRIPT = `#!/bin/sh
set -u
ROOTS=\${CRATE_SCAN_ROOTS:-/tmp /home /workspace /root /etc /var}
PATTERNS=$(mktemp /dev/shm/crate-scan.XXXXXX) || exit 1
chmod 600 "$PATTERNS"
count=0
for var in "$@"; do
  val=$(printenv "$var" 2>/dev/null || true)
  if [ -z "$val" ]; then
    echo "scan variable $var is unset or empty; refusing to scan" >&2
    rm -f "$PATTERNS"
    exit 1
  fi
  printf '%s\\n' "$val" >> "$PATTERNS"
  printf '%s' "$val" | base64 | tr -d '\\n' >> "$PATTERNS"
  printf '\\n' >> "$PATTERNS"
  printf '%s' "x-access-token:$val" | base64 | tr -d '\\n' >> "$PATTERNS"
  printf '\\n' >> "$PATTERNS"
  V="$val" node -p 'encodeURIComponent(process.env.V)' >> "$PATTERNS" || { rm -f "$PATTERNS"; exit 1; }
  count=$((count + 4))
done
if [ "$count" -eq 0 ] || [ ! -s "$PATTERNS" ]; then
  echo "no scan patterns generated; refusing to snapshot" >&2
  rm -f "$PATTERNS"
  exit 1
fi
ERR=$(mktemp /dev/shm/crate-scan-err.XXXXXX) || { rm -f "$PATTERNS"; exit 1; }
chmod 600 "$ERR"
OUT=$(grep -ralsF -f "$PATTERNS" $ROOTS 2>"$ERR")
status=$?
rm -f "$PATTERNS"
if [ "$status" -gt 1 ]; then
  echo "scan failed to read the filesystem:" >&2
  cat "$ERR" >&2
  rm -f "$ERR"
  exit 1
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
  `${HELPER_PATH} ${SCAN_PATH} ` +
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
  readonly snapshotPrefix?: string;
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

/**
 * Refuse to snapshot when any of the named secret environment variables appears in the box
 * filesystem, in plain, base64, URL-encoded or base64("x-access-token:value") form. Fails
 * closed: an unset variable or an empty pattern set refuses the snapshot too.
 */
export async function scanBoxForSecrets(
  box: CrateBox,
  envNames: readonly string[],
  extraRoots: readonly string[] = [],
): Promise<void> {
  for (const name of envNames) {
    if (!ENV_NAME.test(name)) {
      throw new Error("scan variable names must be plain uppercase env names");
    }
  }
  for (const root of extraRoots) {
    if (!WORKDIR_NAME.test(root) || root.includes("..")) {
      throw new Error("scan roots must be absolute paths of safe characters");
    }
  }
  if (envNames.length === 0) return;
  const roots = ["/tmp", "/home", "/workspace", "/root", "/etc", "/var", ...extraRoots];
  await box.writeFile(SCAN_PATH, SCAN_SCRIPT);
  const result = await box.run(
    `CRATE_SCAN_ROOTS=${sh(roots.join(" "))} sh ${SCAN_PATH} ${envNames.join(" ")}`,
  );
  await box.run(`rm -f ${SCAN_PATH}`).catch(() => undefined);
  if (!result.ok) {
    throw new Error(
      `snapshot refused: ${result.stderr || "secret material found in the box filesystem"}`,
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
  const existing = await input.registry.get(key);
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
      await input.provider.deleteSnapshot(cloneSnapshotId).catch(() => undefined);
      cloneSnapshotId = undefined;
    }
  };

  try {
    // Step 1: clone Box. The GitHub token is its only secret. Git authenticates through a
    // credential helper pinned to https://github.com; the token never reaches a file, the
    // remote URL, .git/config, or process argv. GIT_TERMINAL_PROMPT=0 fails rather than asks.
    const cloneBox = await input.provider.create(
      input.gitToken ? { secrets: { GITHUB_TOKEN: input.gitToken } } : undefined,
    );
    try {
      if (input.gitToken) {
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
      await verifyKeyMatchesCheckout(cloneBox, input.keyParts);
      await cleanupBox(cloneBox, CLONE_CLEANUP_COMMAND);
      if (input.gitToken) {
        await scanBoxForSecrets(cloneBox, ["GITHUB_TOKEN"], [workdir]);
      }
      cloneSnapshotId = await cloneBox.snapshot(`${prefix}-clone`);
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
    } finally {
      await buildBox.destroy().catch(() => undefined);
    }

    try {
      await input.registry.set(key, { snapshotId, createdAt: Date.now() });
    } catch (cause) {
      // The snapshot is unreachable without its registry entry: delete it rather than leak it.
      await input.provider.deleteSnapshot(snapshotId).catch(() => undefined);
      throw cause;
    }
    return { key, snapshotId, reused: false };
  } catch (cause) {
    await deleteCloneSnapshot();
    throw cause;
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
