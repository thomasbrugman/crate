// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import { createSandboxRuntime, isSandboxConfigured } from "./SandboxRuntime.ts";
import { makeMemoryProvider } from "./SandboxProvider.ts";

const dirs: string[] = [];
const tmp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "crate-runtime-"));
  dirs.push(dir);
  return dir;
};
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("sandbox runtime", () => {
  it("is off without an Upstash key and writes nothing", async () => {
    const stateDir = await tmp();
    expect(isSandboxConfigured({})).toBe(false);
    expect(isSandboxConfigured({ UPSTASH_BOX_API_KEY: "  " })).toBe(false);
    expect(createSandboxRuntime({ stateDir, env: {} })).toBeUndefined();
    expect(await readdir(stateDir)).toEqual([]);
  });

  it("is on with a key (provider is built lazily, no network at construction)", async () => {
    const runtime = createSandboxRuntime({
      stateDir: await tmp(),
      env: { UPSTASH_BOX_API_KEY: "k" },
    });
    expect(runtime?.provider.name).toBe("upstash");
  });

  it("starts cleanly with empty state and calls the provider for nothing", async () => {
    const provider = makeMemoryProvider();
    const calls: string[] = [];
    const spied = {
      ...provider,
      deleteSnapshot: async (id: string) => (
        calls.push(`delete:${id}`),
        provider.deleteSnapshot(id)
      ),
      hasSnapshot: async (id: string) => (calls.push(`has:${id}`), provider.hasSnapshot(id)),
    };
    const runtime = createSandboxRuntime({ stateDir: await tmp(), env: {}, provider: spied })!;
    expect(await runtime.startup()).toEqual({
      sweep: "ok",
      boxes: { kept: 0, dropped: 0, errors: 0 },
    });
    expect(calls).toEqual([]);
    expect(await runtime.listBoxes()).toEqual([]);
  });

  it("start deletes only a journaled due snapshot, by id, and drops a Box the provider lost", async () => {
    const provider = makeMemoryProvider();
    const deleted: string[] = [];
    const spied = { ...provider, deleteSnapshot: async (id: string) => void deleted.push(id) };
    const runtime = createSandboxRuntime({ stateDir: await tmp(), env: {}, provider: spied })!;
    const id = "123e4567-e89b-42d3-a456-426614174000";
    await runtime.journal.record(id, "delete-pending", 1, 1);
    const box = await provider.create();
    await runtime.lifecycle.register("session-1", box, { repo: "acme/app", branch: "main" });
    await box.destroy();
    const report = await runtime.startup();
    expect(deleted).toEqual([id]);
    expect(report.sweep).toBe("ok");
    expect(report.boxes).toEqual({ kept: 0, dropped: 1, errors: 0 });
    expect(await runtime.listBoxes()).toEqual([]);
  });

  it("lists names and times only, and stops a Box by session id", async () => {
    const provider = makeMemoryProvider();
    const runtime = createSandboxRuntime({ stateDir: await tmp(), env: {}, provider })!;
    const box = await provider.create({ secrets: { ANTHROPIC_API_KEY: "sk-secret" } });
    await runtime.lifecycle.register("s1", box, { repo: "acme/app", branch: "main" });
    const [summary] = await runtime.listBoxes();
    expect(Object.keys(summary!).sort()).toEqual([
      "branch",
      "createdAt",
      "lastActivity",
      "repo",
      "sessionId",
      "state",
    ]);
    expect(JSON.stringify(summary)).not.toContain("sk-secret");
    expect(await runtime.stopBox("nope")).toBe(false);
    expect(await runtime.stopBox("s1")).toBe(true);
    expect(await runtime.listBoxes()).toEqual([]);
  });

  it("keeps idle destroy off without a busy probe, even when asked for, and says so", async () => {
    const env = { CRATE_IDLE_STOP_MINUTES: "30" };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(() =>
        createSandboxRuntime({ stateDir: "/tmp/x", env, provider: makeMemoryProvider() }),
      ).not.toThrow();
      // T26f: the option is inert without a busy probe (SPEC addendum 9) - one warning, not silence.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]![0]).toContain("CRATE_IDLE_STOP_MINUTES");

      warn.mockClear();
      expect(() =>
        createSandboxRuntime({
          stateDir: "/tmp/x",
          env,
          provider: makeMemoryProvider(),
          isBusy: async () => false,
        }),
      ).not.toThrow();
      expect(warn).not.toHaveBeenCalled();

      warn.mockClear();
      expect(() =>
        createSandboxRuntime({ stateDir: "/tmp/x", env: {}, provider: makeMemoryProvider() }),
      ).not.toThrow();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
