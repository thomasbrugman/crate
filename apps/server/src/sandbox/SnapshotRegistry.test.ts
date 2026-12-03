// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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

  it("fails loudly on invalid JSON and keeps the file untouched", async () => {
    const { dir, registry } = await registryIn();
    const path = join(dir, "snapshots.json");
    await writeFile(path, "not json");
    await expect(registry.get("key1")).rejects.toThrow(/not valid JSON/);
    expect(await readFile(path, "utf8")).toBe("not json");
  });

  it("fails loudly on a bad entry shape", async () => {
    const { dir, registry } = await registryIn();
    await writeFile(
      join(dir, "snapshots.json"),
      JSON.stringify({ version: 1, entries: { key1: { snapshotId: 42 } } }),
    );
    await expect(registry.get("key1")).rejects.toThrow(/bad shape/);
  });
});
