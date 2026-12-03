// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import {
  computeSnapshotKey,
  SnapshotRegistry,
  type SnapshotKeyParts,
} from "./SnapshotRegistry.ts";

const dirs: string[] = [];
async function registryIn() {
  const dir = await mkdtemp(join(tmpdir(), "crate-snapshots-"));
  dirs.push(dir);
  return { dir, registry: new SnapshotRegistry(join(dir, "snapshots.json")) };
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const parts: SnapshotKeyParts = {
  provider: "upstash",
  boxImage: "box-2026-11",
  providerAccount: "acct-1",
  hostUser: "thomas",
  repo: "acme/app",
  branch: "main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  lockfileHashes: { "pnpm-lock.yaml": "lockhash" },
  setupScriptHash: "scripthash",
  crateBuild: "0.0.0-test",
  install: ["pnpm install --frozen-lockfile"],
  workdir: "/workspace/repo",
};

describe("computeSnapshotKey", () => {
  it("is stable regardless of lockfile order and repo/commit casing", () => {
    const shuffled = {
      ...parts,
      repo: "ACME/App",
      commitSha: parts.commitSha.toUpperCase(),
      lockfileHashes: { "b/pnpm-lock.yaml": "x", "a/package-lock.json": "y" },
    };
    const ordered = {
      ...parts,
      lockfileHashes: { "a/package-lock.json": "y", "b/pnpm-lock.yaml": "x" },
    };
    expect(computeSnapshotKey(shuffled)).toBe(computeSnapshotKey(ordered));
  });

  it("changes when any part changes", () => {
    const base = computeSnapshotKey(parts);
    const variants: Array<Partial<SnapshotKeyParts>> = [
      { provider: "other" },
      { boxImage: "box-2026-12" },
      { providerAccount: "acct-2" },
      { hostUser: "someone-else" },
      { repo: "acme/other" },
      { branch: "dev" },
      { commitSha: "ffffffffffffffffffffffffffffffffffffffff" },
      { lockfileHashes: { "pnpm-lock.yaml": "other" } },
      { setupScriptHash: "other" },
      { crateBuild: "0.0.1-test" },
      { install: ["pnpm install"] },
      { workdir: "/workspace/other" },
    ];
    for (const variant of variants) {
      expect(computeSnapshotKey({ ...parts, ...variant })).not.toBe(base);
    }
  });
});

describe("SnapshotRegistry", () => {
  it("returns nothing for a missing file, then round-trips an entry across instances", async () => {
    const { dir, registry } = await registryIn();
    expect(await registry.get("nope")).toBeUndefined();
    await registry.set("key1", { snapshotId: "snap-1", createdAt: 123 });
    const reopened = new SnapshotRegistry(join(dir, "snapshots.json"));
    expect(await reopened.get("key1")).toEqual({ snapshotId: "snap-1", createdAt: 123 });
  });

  it("swaps an entry atomically: set replaces the id only when called", async () => {
    const { registry } = await registryIn();
    await registry.set("key1", { snapshotId: "snap-old", createdAt: 1 });
    await registry.set("key1", { snapshotId: "snap-new", createdAt: 2 });
    expect((await registry.get("key1"))?.snapshotId).toBe("snap-new");
  });

  it("removes entries and keeps others", async () => {
    const { registry } = await registryIn();
    await registry.set("a", { snapshotId: "snap-a", createdAt: 1 });
    await registry.set("b", { snapshotId: "snap-b", createdAt: 2 });
    await registry.remove("a");
    expect(await registry.get("a")).toBeUndefined();
    expect((await registry.get("b"))?.snapshotId).toBe("snap-b");
    await registry.remove("a");
  });

  it("writes the registry file with mode 0600", async () => {
    const { dir, registry } = await registryIn();
    await registry.set("key1", { snapshotId: "snap-1", createdAt: 1 });
    const mode = (await stat(join(dir, "snapshots.json"))).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it("moves a corrupt file aside and continues empty (it is a cache)", async () => {
    const { dir, registry } = await registryIn();
    const path = join(dir, "snapshots.json");
    await writeFile(path, "not json");
    expect(await registry.get("key1")).toBeUndefined();
    const names = await readdir(dir);
    expect(names.some((name) => name.startsWith("snapshots.json.corrupt-"))).toBe(true);
    // The registry recovers: a new write works after the corrupt file was moved aside.
    await registry.set("key1", { snapshotId: "snap-1", createdAt: 1 });
    expect((await registry.get("key1"))?.snapshotId).toBe("snap-1");
  });

  it("moves a file with a bad entry shape aside as well", async () => {
    const { dir, registry } = await registryIn();
    await writeFile(
      join(dir, "snapshots.json"),
      JSON.stringify({ version: 1, entries: { key1: { snapshotId: 42 } } }),
    );
    expect(await registry.get("key1")).toBeUndefined();
    const names = await readdir(dir);
    expect(names.some((name) => name.startsWith("snapshots.json.corrupt-"))).toBe(true);
  });

  it("serializes concurrent writes without losing entries", async () => {
    const { registry } = await registryIn();
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        registry.set(`key-${i}`, { snapshotId: `snap-${i}`, createdAt: i }),
      ),
    );
    for (let i = 0; i < 20; i++) {
      expect((await registry.get(`key-${i}`))?.snapshotId).toBe(`snap-${i}`);
    }
  });

  it("keeps a per-branch pointer at the latest READY key and resolves it (T6)", async () => {
    const { registry } = await registryIn();
    const group = {
      repo: "owner/repo",
      branch: "main",
      provider: "upstash",
      providerAccount: "acct",
    };
    await registry.set("key-old", { snapshotId: "snap-old", createdAt: 1, group });
    await registry.set("key-new", { snapshotId: "snap-new", createdAt: 2, group });
    expect((await registry.resolveBranch("owner/repo", "main"))?.snapshotId).toBe("snap-new");
    // An entry without a group never moves the pointer.
    await registry.set("key-plain", { snapshotId: "snap-plain", createdAt: 3 });
    expect((await registry.resolveBranch("owner/repo", "main"))?.snapshotId).toBe("snap-new");
    expect(await registry.resolveBranch("owner/repo", "other")).toBeUndefined();
  });

  it("round-trips keyHashes, with and without a setupScriptHash", async () => {
    const { registry } = await registryIn();
    await registry.set("k1", {
      snapshotId: "snap-1",
      createdAt: 1,
      keyHashes: { lockfileHashes: { "pnpm-lock.yaml": "abc" }, setupScriptHash: "def" },
    });
    await registry.set("k2", {
      snapshotId: "snap-2",
      createdAt: 2,
      keyHashes: { lockfileHashes: { "pnpm-lock.yaml": "abc" } },
    });
    expect((await registry.get("k1"))?.keyHashes).toEqual({
      lockfileHashes: { "pnpm-lock.yaml": "abc" },
      setupScriptHash: "def",
    });
    expect((await registry.get("k2"))?.keyHashes).toEqual({
      lockfileHashes: { "pnpm-lock.yaml": "abc" },
    });
  });

  it("dropBranch removes the pointer and its entry, and returns the dropped entry", async () => {
    const { registry } = await registryIn();
    const group = {
      repo: "owner/repo",
      branch: "main",
      provider: "upstash",
      providerAccount: "acct",
    };
    await registry.set("k1", { snapshotId: "snap-1", createdAt: 1, group });
    await registry.set("k2", { snapshotId: "snap-2", createdAt: 2, group });
    // The pointer aims at the latest set (k2).
    const dropped = await registry.dropBranch(group.repo, group.branch);
    expect(dropped?.snapshotId).toBe("snap-2");
    expect(await registry.resolveBranch(group.repo, group.branch)).toBeUndefined();
    expect(await registry.get("k2")).toBeUndefined();
    expect((await registry.get("k1"))?.snapshotId).toBe("snap-1");
    // Dropping again is a no-op.
    expect(await registry.dropBranch(group.repo, group.branch)).toBeUndefined();
    expect(await registry.dropBranch("nobody/app", "main")).toBeUndefined();
  });

  it("list() returns every entry for the retention sweep", async () => {
    const { registry } = await registryIn();
    await registry.set("key-a", { snapshotId: "snap-a", createdAt: 1 });
    await registry.set("key-b", { snapshotId: "snap-b", createdAt: 2 });
    expect((await registry.list()).map(({ key }) => key).sort()).toEqual(["key-a", "key-b"]);
  });

  it("drops a branch pointer whose key is missing, never follows it", async () => {
    const { dir, registry } = await registryIn();
    await writeFile(
      join(dir, "snapshots.json"),
      JSON.stringify({
        version: 1,
        entries: { "key-a": { snapshotId: "snap-a", createdAt: 1 } },
        branches: { "owner/repo#main": "key-missing" },
      }),
    );
    expect(await registry.resolveBranch("owner/repo", "main")).toBeUndefined();
  });

  it("treats a __proto__ key as a plain entry, not a prototype mutation", async () => {
    const { dir, registry } = await registryIn();
    await writeFile(
      join(dir, "snapshots.json"),
      JSON.stringify({ version: 1, entries: { __proto__: { snapshotId: "x", createdAt: 1 } } }),
    );
    expect(await registry.get("key1")).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
