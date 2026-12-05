// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
/**
 * Ticket T25c (design/T25c-setup-button.md): resolve the Snapshot key parts of a branch's
 * current head, on the host, through the GitHub API. Shared by session starts (which verify the
 * checkout against the snapshot's key) and by the snapshot build (which builds AT the head).
 * The repo token, when one matches (T24 scope rules), authenticates the reads; public repos
 * need none. Rejected or failed reads throw with an error name only - a message can echo a URL.
 *
 * The crate server install (option 1 of design/T25-cloud-thread.md: build crate from its public
 * repo inside the build Box) is part of every install list; the exact command is proven on a
 * real Box with the smoke test (SPEC addendum 13), not before.
 */
import { createHash } from "node:crypto";

import type { SnapshotKeyParts } from "./SnapshotRegistry.ts";

/** Lockfiles that drive install, same name list SessionStart checks in a checkout. */
const LOCKFILE_NAME =
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock|go\.sum)$/;

/** Root lockfile -> the install command the build Box runs for it, in detection order. */
const ROOT_INSTALL_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["package-lock.json", "npm ci"],
  ["npm-shrinkwrap.json", "npm ci"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["bun.lock", "bun install --frozen-lockfile"],
  ["bun.lockb", "bun install"],
  ["Cargo.lock", "cargo fetch"],
  ["Gemfile.lock", "bundle install"],
  ["poetry.lock", "poetry install"],
  ["composer.lock", "composer install"],
  ["go.sum", "go mod download"],
];

/** A lockfile over this size is not a lockfile this builder supports; the read fails closed. */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;

/** Under the Box's working directory: a snapshot is documented to keep /workspace/home, and the first smoke run found /workspace/repo missing after a restore. */
export const DEFAULT_WORKDIR = "/workspace/home/repo";

/**
 * SMOKE-TEST PENDING: the crate source the build Box installs the crate server from (option 1).
 * Two open problems to settle in the smoke test, not before: "main" is a moving branch, not a
 * pinned ref, and the clone is plain https with no credential helper, so it works only while
 * the repo is public. Both must be fixed (pin a sha/tag, wire the helper) before this can
 * serve a private or released install.
 */
export const CRATE_SOURCE_REF = "main";
export const CRATE_SERVER_INSTALL_COMMAND =
  `git clone --depth 1 --branch ${CRATE_SOURCE_REF} https://github.com/thomasbrugman/crate.git /opt/crate-src` +
  " && cd /opt/crate-src && npm install && npm run build";

export interface KeyPartsIdentity {
  readonly provider: string;
  readonly providerAccount: string;
  readonly hostUser: string;
  /** Identifies the crate build installed into the snapshot, e.g. the server's version + ref. */
  readonly crateBuild: string;
  readonly boxImage?: string;
}

export interface KeyPartsResolverDeps {
  readonly identity: KeyPartsIdentity;
  /** Read-only GitHub token for this repo when one is saved; undefined for public repos. */
  readonly tokenForRepo?: (repo: string) => Promise<string | undefined>;
  /** Tests inject a fake. */
  readonly fetchFn?: typeof fetch;
}

export interface ResolvedKeyParts {
  readonly keyParts: SnapshotKeyParts;
  /** The Setup script command from the head's t3.json, when it declares one. */
  readonly setupScript?: string;
  /** The head's full t3.json content, when the file exists. */
  readonly t3Json?: string;
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Extract the Setup script command from t3.json content, when it declares one. */
export const extractSetupScript = (t3Json: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(t3Json);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const scripts = (parsed as { scripts?: unknown }).scripts;
    if (!Array.isArray(scripts)) return undefined;
    for (const entry of scripts) {
      if (typeof entry !== "object" || entry === null) continue;
      const { name, command } = entry as { name?: unknown; command?: unknown };
      if (name === "Setup" && typeof command === "string" && command.trim() !== "") {
        return command;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const makeKeyPartsResolver = (deps: KeyPartsResolverDeps) => {
  const fetchImpl = deps.fetchFn ?? fetch;

  const api = async (repo: string, path: string): Promise<unknown> => {
    const token = deps.tokenForRepo ? await deps.tokenForRepo(repo) : undefined;
    let response: Response;
    try {
      response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new Error("github-read-failed");
    }
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error("github-read-failed");
    return response.json();
  };

  /** Raw bytes of a repo file at a ref, or undefined when absent. */
  const fileBytes = async (
    repo: string,
    path: string,
    ref: string,
  ): Promise<Uint8Array | undefined> => {
    const data = (await api(repo, `/contents/${path}?ref=${encodeURIComponent(ref)}`)) as
      | { content?: unknown; encoding?: unknown; sha?: unknown }
      | undefined;
    if (data === undefined) return undefined;
    let encoded = data;
    if (
      data.encoding === "none" &&
      typeof data.sha === "string" &&
      /^[0-9a-f]{40}$/.test(data.sha)
    ) {
      // The contents API serves no body for files over 1 MB (encoding "none"); the git blob
      // API serves up to 100 MB, by the blob sha the contents answer already carries.
      const blob = (await api(repo, `/git/blobs/${data.sha}`)) as typeof data | undefined;
      if (blob === undefined) throw new Error("github-read-failed");
      encoded = blob;
    }
    if (typeof encoded.content !== "string" || encoded.encoding !== "base64") {
      throw new Error("github-read-failed");
    }
    const bytes = new Uint8Array(Buffer.from(encoded.content.replaceAll("\n", ""), "base64"));
    if (bytes.byteLength > MAX_FILE_BYTES) throw new Error("github-read-failed");
    return bytes;
  };

  return async (repo: string, branch: string): Promise<ResolvedKeyParts> => {
    const lowered = repo.toLowerCase();
    const head = (await api(lowered, `/commits/${encodeURIComponent(branch)}`)) as
      | { sha?: unknown }
      | undefined;
    if (!head || typeof head.sha !== "string" || !/^[0-9a-f]{40}$/.test(head.sha)) {
      throw new Error("github-read-failed");
    }
    const commitSha = head.sha;

    // Every lockfile in the tree drives the key; the root ones drive the install commands.
    const tree = (await api(lowered, `/git/trees/${commitSha}?recursive=1`)) as
      | { tree?: Array<{ path?: unknown; type?: unknown }> }
      | undefined;
    const paths = (tree?.tree ?? [])
      .filter((entry) => entry.type === "blob" && typeof entry.path === "string")
      .map((entry) => entry.path as string);
    const lockfilePaths = paths.filter((path) => LOCKFILE_NAME.test(path)).sort();

    const lockfileHashes: Record<string, string> = {};
    for (const path of lockfilePaths) {
      const bytes = await fileBytes(lowered, path, commitSha);
      if (bytes === undefined) throw new Error("github-read-failed");
      lockfileHashes[path] = sha256(bytes);
    }

    const t3Bytes = await fileBytes(lowered, "t3.json", commitSha);
    const t3Json = t3Bytes === undefined ? undefined : new TextDecoder().decode(t3Bytes);
    const setupScript = t3Json === undefined ? undefined : extractSetupScript(t3Json);

    const install: string[] = [];
    for (const [lockfile, command] of ROOT_INSTALL_COMMANDS) {
      if (lockfilePaths.includes(lockfile)) install.push(command);
    }
    install.push(CRATE_SERVER_INSTALL_COMMAND);

    return {
      keyParts: {
        provider: deps.identity.provider,
        ...(deps.identity.boxImage ? { boxImage: deps.identity.boxImage } : {}),
        providerAccount: deps.identity.providerAccount,
        hostUser: deps.identity.hostUser,
        repo: lowered,
        branch,
        commitSha,
        lockfileHashes,
        ...(t3Bytes ? { setupScriptHash: sha256(t3Bytes) } : {}),
        crateBuild: deps.identity.crateBuild,
        install,
        workdir: DEFAULT_WORKDIR,
      },
      ...(setupScript ? { setupScript } : {}),
      ...(t3Json !== undefined ? { t3Json } : {}),
    };
  };
};
