// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BoxLifecycle, type BoxLifecycleOptions } from "./BoxLifecycle.ts";
import { makeMemoryProvider, type CrateBox } from "./SandboxProvider.ts";

const dirs: string[] = [];
async function tmp() {
  const dir = await mkdtemp(join(tmpdir(), "crate-lifecycle-"));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const meta = { repo: "acme/app", branch: "main" };

async function setup(extra: Partial<BoxLifecycleOptions> = {}) {
  const dir = await tmp();
  const provider = makeMemoryProvider();
  const clock = { t: 1_000_000 };
  const make = () =>
    new BoxLifecycle({ provider, path: join(dir, "boxes.json"), now: () => clock.t, ...extra });
  return { dir, provider, clock, lifecycle: make(), make };
}

describe("BoxLifecycle", () => {
  it("persists records and a second instance reconciles by recorded id", async () => {
    const { provider, lifecycle, make } = await setup();
    const a = await provider.create({ secrets: { K: "v" } });
    const b = await provider.create(undefined);
    await lifecycle.register("s1", a, meta);
    await lifecycle.register("s2", b, meta);
    await b.destroy(); // the provider lost s2's box
    const result = await make().reconcile();
    expect(result).toEqual({ kept: ["s1"], dropped: ["s2"], errors: [] });
    expect((await make().list()).map((r) => r.sessionId)).toEqual(["s1"]);
  });

  it("stop destroys the box and forgets it; unknown sessions return false", async () => {
    const { provider, lifecycle } = await setup();
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, meta);
    expect(await lifecycle.stop("s1")).toBe(true);
    await expect(provider.connect!(box.id!)).rejects.toThrow();
    expect(await lifecycle.list()).toEqual([]);
    expect(await lifecycle.stop("nope")).toBe(false);
  });

  it("idle sweep is off by default, but the hard cap still destroys", async () => {
    const { provider, lifecycle, clock } = await setup({ maxAgeMs: 10_000 });
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, meta);
    clock.t += 9_000;
    expect(await lifecycle.idleSweep()).toEqual([]);
    clock.t += 2_000;
    expect(await lifecycle.idleSweep()).toEqual(["s1"]);
  });

  it("idle destroy needs no tab, no busy signal and enough quiet time", async () => {
    let busy = true;
    const { provider, lifecycle, clock } = await setup({
      idleStopMs: 5_000,
      isBusy: async () => busy,
    });
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, meta);
    clock.t += 6_000;
    expect(await lifecycle.idleSweep()).toEqual([]); // busy
    busy = false;
    lifecycle.tabAttached("s1");
    expect(await lifecycle.idleSweep()).toEqual([]); // tab attached
    lifecycle.tabDetached("s1");
    expect(await lifecycle.idleSweep()).toEqual([]); // detach counts as activity
    clock.t += 6_000;
    expect(await lifecycle.idleSweep()).toEqual(["s1"]);
  });

  it("a failing busy probe means busy: nothing is destroyed", async () => {
    const { provider, lifecycle, clock } = await setup({
      idleStopMs: 1_000,
      isBusy: async () => {
        throw new Error("status down");
      },
    });
    await lifecycle.register("s1", await provider.create(undefined), meta);
    clock.t += 5_000;
    expect(await lifecycle.idleSweep()).toEqual([]);
  });

  it("ensureRunning restarts an unhealthy server and reports missing boxes", async () => {
    let healthy = false;
    const restarted: string[] = [];
    const { provider, lifecycle } = await setup({
      isHealthy: async () => healthy,
      restartServer: async (r: { sessionId: string }, _box: CrateBox) => {
        restarted.push(r.sessionId);
      },
    });
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, meta);
    expect(await lifecycle.ensureRunning("s1")).toBe("restarted");
    healthy = true;
    expect(await lifecycle.ensureRunning("s1")).toBe("healthy");
    expect(restarted).toEqual(["s1"]);
    await box.destroy();
    expect(await lifecycle.ensureRunning("s1")).toBe("missing");
    expect(await lifecycle.list()).toEqual([]);
  });

  it("reconcile keeps a record when connect fails for any reason but not-found", async () => {
    const { provider, lifecycle, make } = await setup();
    const box = await provider.create({ secrets: { K: "v" } });
    await lifecycle.register("s1", box, meta);
    const flaky = {
      ...provider,
      connect: async () => {
        throw new Error("network timeout");
      },
    };
    const dir = await tmp();
    const lc = new BoxLifecycle({ provider: flaky, path: join(dir, "boxes.json") });
    await lc.register("x", { ...box, id: box.id } as CrateBox, meta);
    const result = await lc.reconcile();
    expect(result.dropped).toEqual([]);
    expect(result.errors).toEqual([{ sessionId: "x", error: "network timeout" }]);
    expect((await lc.list()).map((r) => r.sessionId)).toEqual(["x"]);
    expect(await lc.ensureRunning("x")).toBe("unreachable");
    expect((await lc.list()).length).toBe(1);
    void make;
  });

  it("register destroys a box whose id cannot be tracked", async () => {
    const { lifecycle, provider } = await setup();
    const box = await provider.create(undefined);
    let destroyed = 0;
    const bad = {
      ...box,
      id: "bad id!",
      destroy: async () => {
        destroyed++;
      },
    } as CrateBox;
    await expect(lifecycle.register("s1", bad, meta)).rejects.toThrow(/destroyed/);
    expect(destroyed).toBe(1);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("a failed checkpoint keeps the box on idle, but the hard cap destroys anyway", async () => {
    const { provider, lifecycle, clock } = await setup({
      idleStopMs: 1_000,
      maxAgeMs: 100_000,
      isBusy: async () => false,
      beforeDestroy: async () => {
        throw new Error("push failed");
      },
    });
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, meta);
    clock.t += 5_000;
    expect(await lifecycle.idleSweep()).toEqual([]);
    expect((await lifecycle.list()).length).toBe(1);
    clock.t += 100_000;
    expect(await lifecycle.idleSweep()).toEqual(["s1"]);
  });

  it("runs the checkpoint hook before an idle destroy", async () => {
    const calls: string[] = [];
    const { provider, lifecycle, clock } = await setup({
      idleStopMs: 1_000,
      isBusy: async () => false,
      beforeDestroy: async (r) => {
        calls.push(r.sessionId);
      },
    });
    await lifecycle.register("s1", await provider.create(undefined), meta);
    clock.t += 5_000;
    expect(await lifecycle.idleSweep()).toEqual(["s1"]);
    expect(calls).toEqual(["s1"]);
  });

  it("T26g: the stop button destroys without checkpointing", async () => {
    let checkpointed = 0;
    const { provider, lifecycle } = await setup({
      beforeDestroy: async () => {
        checkpointed += 1;
      },
    });
    await lifecycle.register("s1", await provider.create(undefined), meta);
    expect(await lifecycle.stop("s1")).toBe(true);
    expect(checkpointed).toBe(0);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("reports unhealthy when the server is down and there is no restart hook", async () => {
    const { provider, lifecycle } = await setup({ isHealthy: async () => false });
    await lifecycle.register("s1", await provider.create(undefined), meta);
    expect(await lifecycle.ensureRunning("s1")).toBe("unhealthy");
  });

  it("requires an isBusy probe when idle stop is on", async () => {
    const dir = await tmp();
    expect(
      () =>
        new BoxLifecycle({
          provider: makeMemoryProvider(),
          path: join(dir, "b.json"),
          idleStopMs: 5_000,
        }),
    ).toThrow(/isBusy/);
  });

  it("touch is debounced in memory: no write per call, but list and idle logic see it", async () => {
    const { dir, provider, lifecycle, clock } = await setup();
    await lifecycle.register("s1", await provider.create(undefined), meta);
    const before = await readFile(join(dir, "boxes.json"), "utf8");
    clock.t += 7_000;
    await lifecycle.touch("s1");
    expect(await readFile(join(dir, "boxes.json"), "utf8")).toBe(before);
    expect((await lifecycle.list())[0]?.lastActivity).toBe(clock.t);
    await lifecycle.markState("s1", "running"); // any write flushes it
    expect(JSON.parse(await readFile(join(dir, "boxes.json"), "utf8")).boxes.s1.lastActivity).toBe(
      clock.t,
    );
  });

  it("a corrupt registry moves aside and continues empty", async () => {
    const { dir, make } = await setup();
    await writeFile(join(dir, "boxes.json"), "{not json");
    expect(await make().list()).toEqual([]);
  });

  it("T29: register keeps the holdsLogin and loginPending flags, and completeLogin clears pending", async () => {
    const { provider, lifecycle, make } = await setup();
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, {
      ...meta,
      holdsLogin: true,
      loginPending: true,
    });
    const [record] = await lifecycle.list();
    expect(record?.holdsLogin).toBe(true);
    expect(record?.loginPending).toBe(true);
    expect(record?.server).toBeUndefined();
    // A second instance reads the flags from disk.
    const [reloaded] = await make().list();
    expect(reloaded?.holdsLogin).toBe(true);
    expect(reloaded?.loginPending).toBe(true);

    const server = { command: "crate serve", cwd: "/work" };
    expect(await lifecycle.completeLogin("s1", server)).toBe(true);
    const [done] = await lifecycle.list();
    expect(done?.loginPending).toBeUndefined();
    expect(done?.holdsLogin).toBe(true);
    expect(done?.server).toEqual(server);
    expect(await lifecycle.completeLogin("nope", server)).toBe(false);
  });

  it("T29: the sweep destroys an expired loginPending Box without checkpointing it", async () => {
    let checkpointed = 0;
    const { provider, lifecycle, clock } = await setup({
      loginPendingTtlMs: 5_000,
      beforeDestroy: async () => {
        checkpointed += 1;
      },
    });
    const pending = await provider.create(undefined);
    await lifecycle.register("s1", pending, { ...meta, holdsLogin: true, loginPending: true });
    const plain = await provider.create(undefined);
    await lifecycle.register("s2", plain, { ...meta, holdsLogin: true });
    clock.t += 4_000;
    expect(await lifecycle.idleSweep()).toEqual([]);
    clock.t += 2_000;
    // The pending login expired; the completed login Box stays.
    expect(await lifecycle.idleSweep()).toEqual(["s1"]);
    expect(checkpointed).toBe(0);
    expect((await lifecycle.list()).map((r) => r.sessionId)).toEqual(["s2"]);
    await expect(provider.connect!(pending.id!)).rejects.toThrow();
  });

  it("T29: a login completed between the sweep's list and the destroy survives", async () => {
    const { provider, lifecycle, clock } = await setup({ loginPendingTtlMs: 5_000 });
    const box = await provider.create(undefined);
    await lifecycle.register("s1", box, { ...meta, holdsLogin: true, loginPending: true });
    clock.t += 10_000;
    // The sweep's snapshot still shows the login pending ...
    const stale = (await lifecycle.list())[0];
    expect(stale?.loginPending).toBe(true);
    // ... but the owner approved before the destroy: completeLogin clears the flag.
    await lifecycle.completeLogin("s1", { command: "crate serve", cwd: "/work" });
    const originalList = lifecycle.list.bind(lifecycle);
    lifecycle.list = async () => [stale!];
    try {
      expect(await lifecycle.idleSweep()).toEqual([]);
    } finally {
      lifecycle.list = originalList;
    }
    expect((await lifecycle.list()).map((r) => r.sessionId)).toEqual(["s1"]);
    await expect(provider.connect!(box.id!)).resolves.toBeDefined();
    // And a second completeLogin on the completed Box is refused.
    expect(await lifecycle.completeLogin("s1", { command: "x", cwd: "/y" })).toBe(false);
  });
});
