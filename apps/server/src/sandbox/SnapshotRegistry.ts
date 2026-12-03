// @effect-diagnostics nodeBuiltinImport:off
/**
 * Ticket T5: the host-side snapshot registry (design/T5-snapshot.md). Maps a Snapshot key to the
 * provider's snapshot id. The key covers everything that makes a snapshot reusable: provider,
 * Box image, provider account, host user, repo, branch, commit, every lockfile, the setup
 * script and the crate build. Snapshots are never shared across keys or crate users.
 *
 * Atomic swap: a rebuild writes the new snapshot first and only then updates the registry, so a
 * session never sees a half-built snapshot. Writes are atomic (temp file + rename), like
 * ServerSecretStore. An unreadable registry fails loudly; nothing is overwritten.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface SnapshotKeyParts {
  /** Sandbox provider name (CrateSandboxProvider.name). */
  readonly provider: string;
  /** Box image or template, when the provider has one. */
  readonly boxImage?: string;
  /** Provider account, so two Upstash accounts never share a snapshot. */
  readonly providerAccount?: string;
  /** Host user, so two crate users on one host never share a snapshot. */
  readonly hostUser: string;
  /** owner/name, lowercased on entry. */
  readonly repo: string;
  readonly branch: string;
  /** Full or short commit SHA the snapshot was built at. */
  readonly commitSha: string;
  /** Every lockfile that drives install, path -> content hash. */
  readonly lockfileHashes: Record<string, string>;
  /** Hash of the t3.json setup script, when the repo has one. */
  readonly setupScriptHash?: string;
  /** Crate build version installed into the snapshot. */
  readonly crateBuild: string;
}

export function computeSnapshotKey(parts: SnapshotKeyParts): string {
  const stable = {
    provider: parts.provider,
    boxImage: parts.boxImage ?? "",
    providerAccount: parts.providerAccount ?? "",
    hostUser: parts.hostUser,
    repo: parts.repo.toLowerCase(),
    branch: parts.branch,
    commitSha: parts.commitSha.toLowerCase(),
    lockfiles: Object.fromEntries(
      Object.entries(parts.lockfileHashes).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    setupScriptHash: parts.setupScriptHash ?? "",
    crateBuild: parts.crateBuild,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

export interface SnapshotEntry {
  readonly snapshotId: string;
  readonly createdAt: number;
}

interface RegistryData {
  version: 1;
  entries: Record<string, SnapshotEntry>;
}

function validate(raw: unknown, path: string): RegistryData {
  const fail = (why: string): never => {
    throw new Error(`snapshot registry at ${path} is invalid: ${why}`);
  };
  if (typeof raw !== "object" || raw === null) fail("not an object");
  const data = raw as RegistryData;
  if (data.version !== 1) fail("unknown version");
  if (typeof data.entries !== "object" || data.entries === null) fail("entries missing");
  for (const [key, entry] of Object.entries(data.entries)) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.snapshotId !== "string" ||
      typeof entry.createdAt !== "number"
    ) {
      fail(`entry ${key} has a bad shape`);
    }
  }
  return data;
}

export class SnapshotRegistry {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async get(key: string): Promise<SnapshotEntry | undefined> {
    return (await this.load()).entries[key];
  }

  /** Insert or replace atomically: the new snapshot must already be ready when this is called. */
  async set(key: string, entry: SnapshotEntry): Promise<void> {
    const data = await this.load();
    data.entries[key] = entry;
    await this.save(data);
  }

  async remove(key: string): Promise<void> {
    const data = await this.load();
    if (key in data.entries) {
      delete data.entries[key];
      await this.save(data);
    }
  }

  private async load(): Promise<RegistryData> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, entries: {} };
      }
      throw new Error(`snapshot registry at ${this.path} is unreadable`, { cause });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new Error(`snapshot registry at ${this.path} is not valid JSON`, { cause });
    }
    return validate(parsed, this.path);
  }

  private async save(data: RegistryData): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await rename(tmp, this.path);
  }
}
