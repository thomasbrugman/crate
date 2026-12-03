// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalConsole:off
/**
 * Ticket T5: the host-side snapshot registry (design/T5-snapshot.md). Maps a Snapshot key to the
 * provider's snapshot id. The key covers everything that makes a snapshot reusable: provider,
 * Box image, provider account, host user, repo, branch, commit, every lockfile, the t3.json
 * setup script, the crate build, the install commands and the workdir. Snapshots are never
 * shared across keys or crate users.
 *
 * Atomic swap: a rebuild writes the new snapshot first and only then updates the registry, so a
 * session never sees a half-built snapshot. Writes are atomic (unique temp file, fsync,
 * rename) and serialized per registry path. The registry is a cache: a corrupt file is moved
 * aside (<path>.corrupt-<timestamp>) and the registry continues empty, so a bad write can never
 * wedge every build.
 */
import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

export interface SnapshotKeyParts {
  /** Sandbox provider name (CrateSandboxProvider.name). */
  readonly provider: string;
  /** Box image or template, when the provider has one. */
  readonly boxImage?: string;
  /** Provider account, so two Upstash accounts never share a snapshot. */
  readonly providerAccount: string;
  /** Host user, so two crate users on one host never share a snapshot. */
  readonly hostUser: string;
  /** owner/name, lowercased on entry. */
  readonly repo: string;
  readonly branch: string;
  /** Full 40-hex commit SHA the snapshot was built at. */
  readonly commitSha: string;
  /** Every lockfile that drives install, repo-relative path -> sha256 of its contents. */
  readonly lockfileHashes: Record<string, string>;
  /** sha256 of the repo's t3.json (covers the setup script), when the repo has one. */
  readonly setupScriptHash?: string;
  /** Crate build version installed into the snapshot. */
  readonly crateBuild: string;
  /** The exact install commands the build Box runs. */
  readonly install: readonly string[];
  /** Working directory of the checkout inside the Box. */
  readonly workdir: string;
}

export function computeSnapshotKey(parts: SnapshotKeyParts): string {
  const stable = {
    provider: parts.provider,
    boxImage: parts.boxImage ?? "",
    providerAccount: parts.providerAccount,
    hostUser: parts.hostUser,
    repo: parts.repo.toLowerCase(),
    branch: parts.branch,
    commitSha: parts.commitSha.toLowerCase(),
    lockfiles: Object.fromEntries(
      Object.entries(parts.lockfileHashes).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    setupScriptHash: parts.setupScriptHash ?? "",
    crateBuild: parts.crateBuild,
    install: [...parts.install],
    workdir: parts.workdir,
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

/** Grouping facts for retention: keep the latest N READY snapshots per group. */
export interface SnapshotGroup {
  readonly repo: string;
  readonly branch: string;
  readonly provider: string;
  readonly providerAccount: string;
}

/**
 * The lockfile and t3.json hashes of the commit the snapshot was BUILT at (T6). The per-branch
 * fallback compares the checked-out head against THESE, never against the head's own key parts:
 * a snapshot from an older commit has that commit's node_modules, so matching the head's
 * lockfiles proves nothing.
 */
export interface SnapshotKeyHashes {
  readonly lockfileHashes: Record<string, string>;
  readonly setupScriptHash?: string;
}

export interface SnapshotEntry {
  readonly snapshotId: string;
  readonly createdAt: number;
  readonly group?: SnapshotGroup;
  readonly keyHashes?: SnapshotKeyHashes;
}

interface RegistryData {
  version: 1;
  entries: Record<string, SnapshotEntry>;
  /** Per-branch pointer (T6): `repo#branch` -> the latest READY snapshot key for it. */
  branches: Record<string, string>;
}

function emptyData(): RegistryData {
  return {
    version: 1,
    entries: Object.create(null) as Record<string, SnapshotEntry>,
    branches: Object.create(null) as Record<string, string>,
  };
}

function parse(raw: string): RegistryData {
  const data = JSON.parse(raw) as RegistryData;
  if (typeof data !== "object" || data === null || data.version !== 1) {
    throw new Error("unknown registry shape");
  }
  if (typeof data.entries !== "object" || data.entries === null) {
    throw new Error("entries missing");
  }
  const entries = Object.create(null) as Record<string, SnapshotEntry>;
  for (const [key, entry] of Object.entries(data.entries)) {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.snapshotId !== "string" ||
      typeof entry.createdAt !== "number"
    ) {
      throw new Error("bad entry shape");
    }
    const group = (entry as { group?: unknown }).group;
    const keyHashes = (entry as { keyHashes?: unknown }).keyHashes;
    entries[key] = {
      snapshotId: entry.snapshotId,
      createdAt: entry.createdAt,
      ...(isGroup(group) ? { group } : {}),
      ...(isKeyHashes(keyHashes) ? { keyHashes } : {}),
    };
  }
  const branches = Object.create(null) as Record<string, string>;
  const rawBranches = (data as { branches?: unknown }).branches;
  if (rawBranches !== undefined) {
    if (typeof rawBranches !== "object" || rawBranches === null) {
      throw new Error("branches shape");
    }
    for (const [pointer, key] of Object.entries(rawBranches)) {
      if (typeof key !== "string" || !(key in entries)) {
        continue; // A dangling pointer is dropped, never followed.
      }
      branches[pointer] = key;
    }
  }
  return { version: 1, entries, branches };
}

function isKeyHashes(value: unknown): value is SnapshotKeyHashes {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const hashes = value as Record<string, unknown>;
  if (typeof hashes.lockfileHashes !== "object" || hashes.lockfileHashes === null) {
    return false;
  }
  for (const [path, hash] of Object.entries(hashes.lockfileHashes)) {
    if (typeof path !== "string" || typeof hash !== "string") {
      return false;
    }
  }
  return hashes.setupScriptHash === undefined || typeof hashes.setupScriptHash === "string";
}

function isGroup(value: unknown): value is SnapshotGroup {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const group = value as Record<string, unknown>;
  return (
    typeof group.repo === "string" &&
    typeof group.branch === "string" &&
    typeof group.provider === "string" &&
    typeof group.providerAccount === "string"
  );
}

/** In-process serialization per registry path. */
const locks = new Map<string, Promise<void>>();
let tempCounter = 0;

export class SnapshotRegistry {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  get(key: string): Promise<SnapshotEntry | undefined> {
    return this.withLock(async () => (await this.load()).entries[key]);
  }

  /** Insert or replace atomically: the new snapshot must already be ready when this is called. */
  set(key: string, entry: SnapshotEntry): Promise<void> {
    return this.withLock(async () => {
      const data = await this.load();
      data.entries[key] = entry;
      if (entry.group) {
        // The per-branch pointer always aims at the latest READY key (T6).
        data.branches[`${entry.group.repo}#${entry.group.branch}`] = key;
      }
      await this.save(data);
    });
  }

  /** The latest READY entry for a branch, when any build for it ever succeeded (T6). */
  resolveBranch(repo: string, branch: string): Promise<SnapshotEntry | undefined> {
    return this.withLock(async () => {
      const data = await this.load();
      const key = data.branches[`${repo}#${branch}`];
      return key ? data.entries[key] : undefined;
    });
  }

  /**
   * Drop a branch pointer and the entry it aims at (T6): the provider no longer holds the
   * snapshot, so keeping them would re-probe a dead id at every session start. Returns the
   * dropped entry so the caller can journal the id.
   */
  dropBranch(repo: string, branch: string): Promise<SnapshotEntry | undefined> {
    return this.withLock(async () => {
      const data = await this.load();
      const pointer = `${repo}#${branch}`;
      const key = data.branches[pointer];
      if (key === undefined) {
        return undefined;
      }
      const entry = data.entries[key];
      delete data.branches[pointer];
      if (entry !== undefined) {
        delete data.entries[key];
      }
      await this.save(data);
      return entry;
    });
  }

  /** Every entry, for the retention sweep (T6). */
  list(): Promise<Array<{ key: string; entry: SnapshotEntry }>> {
    return this.withLock(async () =>
      Object.entries((await this.load()).entries).map(([key, entry]) => ({ key, entry })),
    );
  }

  remove(key: string): Promise<void> {
    return this.withLock(async () => {
      const data = await this.load();
      if (key in data.entries) {
        delete data.entries[key];
        await this.save(data);
      }
    });
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(this.path) ?? Promise.resolve();
    const result = prev.then(fn, fn);
    locks.set(
      this.path,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  }

  private async load(): Promise<RegistryData> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") {
        return emptyData();
      }
      throw new Error(`snapshot registry at ${this.path} is unreadable`, { cause });
    }
    try {
      return parse(raw);
    } catch {
      // It is a cache: move the corrupt file aside and continue empty.
      const aside = `${this.path}.corrupt-${Date.now()}`;
      await rename(this.path, aside).catch(() => undefined);
      console.warn(`crate: snapshot registry at ${this.path} was corrupt; moved aside to ${aside}`);
      return emptyData();
    }
  }

  private async save(data: RegistryData): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}-${tempCounter++}`;
    const handle = await open(tmp, "w", 0o600);
    try {
      await handle.writeFile(JSON.stringify(data));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, this.path);
  }
}
