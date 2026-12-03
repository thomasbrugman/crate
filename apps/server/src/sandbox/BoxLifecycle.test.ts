// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { BoxLifecycle, type BoxLifecycleOptions } from "./BoxLifecycle.ts";
import { makeMemoryProvider, type CrateBox } from "./SandboxProvider.ts";
import { SnapshotJournal } from "./SnapshotJournal.ts";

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
  const journal = new SnapshotJournal(join(dir, "journal.json"));
  const make = () =>
    new BoxLifecycle({ provider, path: join(dir, "boxes.json"), journal, now: () => clock.t, ...extra });
  return { dir, provider, clock, journal, lifecycle: make(), make };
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
    expect(result).toEqual({ kept: ["s1"], dropped: ["s2"] });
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

  it("journals only new auto-snapshots, only while a box is paused, never baseline ones", async () => {
    const { provider, lifecycle, journal } = await setup();
    const userBox = await provider.create(undefined);
    const userSnap = await userBox.snapshot("user-own");
    await lifecycle.captureBaseline();
    const box = await provider.create({ secrets: { K: "v" } });
    await lifecycle.register("s1", box, meta);
    const strayBox = await provider.create(undefined);
    const stray = await strayBox.snapshot("auto");
    // Nothing paused yet: no listing, nothing journaled.
    expect(await lifecycle.sweepAutoSnapshots()).toEqual([]);
    await lifecycle.markState("s1", "paused");
    // memory ids are not UUIDs, so the sweep (UUID-only) must ignore them entirely.
    expect(await lifecycle.sweepAutoSnapshots()).toEqual([]);
    expect(await journal.all()).toEqual([]);
    expect(userSnap).not.toBe(stray);
  });

  it("journals a UUID auto-snapshot after pause and leaves the baseline alone", async () => {
    const base = "00000000-0000-4000-8000-0000000000b1";
    const fresh = "00000000-0000-4000-8000-0000000000f1";
    let ids = [base];
    const { provider, lifecycle, journal } = await setup();
    const listing = { ...provider, listSnapshotIds: async () => ids };
    const dir = await tmp();
    const lc = new BoxLifecycle({
      provider: listing,
      path: join(dir, "boxes.json"),
      journal,
      now: () => 5_000_000,
    });
    await lc.captureBaseline();
    const box = await provider.create(undefined);
    await lc.register("s1", box, meta);
    await lc.markState("s1", "paused");
    ids = [base, fresh];
    expect(await lc.sweepAutoSnapshots()).toEqual([fresh]);
    const record = (await journal.all())[0];
    expect(record).toMatchObject({ id: fresh, state: "delete-pending" });
    expect(record?.deleteAfter).toBe(5_000_000 + 3_600_000);
    // Second sweep does not re-journal.
    expect(await lc.sweepAutoSnapshots()).toEqual([]);
    void lifecycle;
  });

  it("a corrupt registry moves aside and continues empty", async () => {
    const { dir, make } = await setup();
    await writeFile(join(dir, "boxes.json"), "{not json");
    expect(await make().list()).toEqual([]);
  });

  it("refuses to track a box without a usable id", async () => {
    const { lifecycle, provider } = await setup();
    const box = await provider.create(undefined);
    expect(() => lifecycle.register("s1", { ...box, id: "bad id!" } as CrateBox, meta)).toThrow();
  });
});
