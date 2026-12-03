// @effect-diagnostics globalDate:off
/**
 * Ticket T5: build a cached environment snapshot for a repo (design/T5-snapshot.md).
 *
 * The build uses two Boxes so install and the project's setup script never run near a secret:
 * a clone Box that holds only the repo's GitHub token as an SDK secret, a snapshot of the clean
 * checkout, then a build Box from that snapshot with no secrets at all. The crate server is
 * installed but never started in either Box. Before every snapshot the Box is cleaned and
 * scanned for the secret values it held; a hit refuses the snapshot.
 */
import type { CrateBox, CrateRunResult, CrateSandboxProvider } from "./SandboxProvider.ts";
import { computeSnapshotKey, type SnapshotKeyParts, type SnapshotRegistry } from "./SnapshotRegistry.ts";

export const DEFAULT_WORKDIR = "/workspace/repo";

const ASKPASS_PATH = "/tmp/crate-git-askpass.sh";
const SCAN_PATH = "/tmp/crate-scan.sh";

/**
 * Git calls this for credentials. The token stays in the box's SDK secret environment; the
 * script itself holds nothing and is deleted right after the clone.
 */
const ASKPASS_SCRIPT = `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' "x-access-token" ;;
  *) printf '%s\\n' "\${GITHUB_TOKEN:-}" ;;
esac
`;

/**
 * Searches /tmp, /home and /workspace for the values of the environment variables named in
 * "$@", each in plain, base64 and URL-encoded form. Prints matching paths (never values) and
 * exits 1 on any hit. The patterns file is removed before the script exits.
 */
const SCAN_SCRIPT = `#!/bin/sh
set -u
PATTERNS=/tmp/crate-scan-patterns.txt
: > "$PATTERNS"
chmod 600 "$PATTERNS"
for var in "$@"; do
  val=$(printenv "$var" 2>/dev/null || true)
  if [ -n "$val" ]; then
    printf '%s\\n' "$val" >> "$PATTERNS"
    printf '%s' "$val" | base64 | tr -d '\\n' >> "$PATTERNS"
    printf '\\n' >> "$PATTERNS"
    V="$val" node -p 'encodeURIComponent(process.env.V)' >> "$PATTERNS"
  fi
done
OUT=$(grep -rIlF -f "$PATTERNS" /tmp /home /workspace 2>/dev/null | grep -v '^/tmp/crate-scan' || true)
rm -f "$PATTERNS"
if [ -n "$OUT" ]; then
  echo "secret material found in the box filesystem:" >&2
  echo "$OUT" >&2
  exit 1
fi
exit 0
`;

/** Best-effort removal of process records, helper scripts, shell history and package caches. */
const CLEANUP_COMMAND =
  "rm -rf /tmp/.sandbox-sdk/procs " +
  `${ASKPASS_PATH} ${SCAN_PATH} ` +
  '"$HOME/.bash_history" "$HOME/.npmrc" "$HOME/.config" "$HOME/.npm" "$HOME/.pnpm-store" "$HOME/.cache" ' +
  "2>/dev/null; true";

export interface EnvironmentSetupInput {
  readonly provider: CrateSandboxProvider;
  readonly registry: SnapshotRegistry;
  readonly keyParts: SnapshotKeyParts;
  /** https clone URL without credentials, e.g. https://github.com/owner/repo.git */
  readonly cloneUrl: string;
  /** Fine-grained GitHub token (read-only contents scope suffices). Omit for public repos. */
  readonly gitToken?: string;
  /** Install commands for the build Box: crate server build and repo dependencies. */
  readonly install: readonly string[];
  /** The project's t3.json setup script, when the repo has one. */
  readonly setupScript?: string;
  readonly workdir?: string;
  readonly snapshotPrefix?: string;
}

export interface EnvironmentSetupResult {
  readonly key: string;
  readonly snapshotId: string;
  readonly reused: boolean;
}

function assertSafeInputs(input: EnvironmentSetupInput): void {
  if (!/^https:\/\/[^\s'"]+$/.test(input.cloneUrl)) {
    throw new Error(`cloneUrl must be a plain https URL: ${input.cloneUrl}`);
  }
  if (!/^[0-9a-fA-F]{7,40}$/.test(input.keyParts.commitSha)) {
    throw new Error(`commitSha must be hex: ${input.keyParts.commitSha}`);
  }
  const workdir = input.workdir ?? DEFAULT_WORKDIR;
  if (!/^\/[^\s'"]*$/.test(workdir)) {
    throw new Error(`workdir must be an absolute path without spaces: ${workdir}`);
  }
}

async function must(result: Promise<CrateRunResult>, what: string): Promise<void> {
  const res = await result;
  if (!res.ok) {
    throw new Error(`${what} failed: ${res.stderr || res.stdout}`.slice(0, 500));
  }
}

/** Remove build residue. Best effort: cleanup never fails a build. */
async function cleanupBox(box: CrateBox): Promise<void> {
  await box.run(CLEANUP_COMMAND).catch(() => undefined);
}

/**
 * Refuse to snapshot when any of the named secret environment variables appears in the box
 * filesystem, in plain, base64 or URL-encoded form.
 */
export async function scanBoxForSecrets(box: CrateBox, envNames: readonly string[]): Promise<void> {
  if (envNames.length === 0) return;
  await box.writeFile(SCAN_PATH, SCAN_SCRIPT);
  const result = await box.run(`sh ${SCAN_PATH} ${envNames.join(" ")}`);
  await box.run(`rm -f ${SCAN_PATH}`).catch(() => undefined);
  if (!result.ok) {
    throw new Error(
      `snapshot refused: ${result.stderr || "secret material found in the box filesystem"}`,
    );
  }
}

/**
 * Build (or reuse) the environment snapshot for a Snapshot key. The registry is updated only
 * after the final snapshot is ready (atomic swap); on any failure every Box is destroyed and
 * the registry keeps its previous state.
 */
export async function setupEnvironment(input: EnvironmentSetupInput): Promise<EnvironmentSetupResult> {
  assertSafeInputs(input);
  const key = computeSnapshotKey(input.keyParts);
  const existing = await input.registry.get(key);
  if (existing) {
    return { key, snapshotId: existing.snapshotId, reused: true };
  }
  const workdir = input.workdir ?? DEFAULT_WORKDIR;
  const prefix = input.snapshotPrefix ?? "crate";

  // Step 1: clone Box. The GitHub token is its only secret and never reaches a file, the
  // remote URL, or process argv: git authenticates through GIT_ASKPASS.
  const cloneBox = await input.provider.create(
    input.gitToken ? { secrets: { GITHUB_TOKEN: input.gitToken } } : undefined,
  );
  let cloneSnapshotId: string;
  try {
    if (input.gitToken) {
      await cloneBox.writeFile(ASKPASS_PATH, ASKPASS_SCRIPT);
      await must(cloneBox.run(`chmod 700 ${ASKPASS_PATH}`), "askpass setup");
      await must(
        cloneBox.run(`GIT_ASKPASS=${ASKPASS_PATH} git clone -- ${input.cloneUrl} ${workdir}`),
        "git clone",
      );
    } else {
      await must(cloneBox.run(`git clone -- ${input.cloneUrl} ${workdir}`), "git clone");
    }
    await must(
      cloneBox.run(`git -C ${workdir} checkout ${input.keyParts.commitSha}`),
      "git checkout",
    );
    await cleanupBox(cloneBox);
    if (input.gitToken) {
      await scanBoxForSecrets(cloneBox, ["GITHUB_TOKEN"]);
    }
    cloneSnapshotId = await cloneBox.snapshot(`${prefix}-clone`);
  } finally {
    await cloneBox.destroy().catch(() => undefined);
  }

  // Step 2: build Box from the checkout snapshot, with no secrets at all. The crate server is
  // installed here but never started, so the snapshot holds no database, logs or pairing state.
  const buildBox = await input.provider.fromSnapshot(cloneSnapshotId);
  let snapshotId: string;
  try {
    for (const command of input.install) {
      await must(buildBox.run(`cd ${workdir} && ${command}`), `install (${command})`);
    }
    if (input.setupScript) {
      await must(buildBox.run(`cd ${workdir} && ${input.setupScript}`), "setup script");
    }
    await cleanupBox(buildBox);
    snapshotId = await buildBox.snapshot(`${prefix}-${key.slice(0, 12)}`);
  } finally {
    await buildBox.destroy().catch(() => undefined);
  }

  await input.registry.set(key, { snapshotId, createdAt: Date.now() });
  return { key, snapshotId, reused: false };
}
