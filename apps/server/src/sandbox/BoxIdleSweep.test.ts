// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { BoxLifecycle } from "./BoxLifecycle.ts";
import { boxIdleSweepLoop } from "./SandboxRuntime.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { makeMemoryProvider } from "./SandboxProvider.ts";

/**
 * T26d: the scheduled sweep (ticket T26d in TICKETS.md). The loop runs on the test clock; the
 * lifecycle's own clock is injected so a Box's age is exact. The clock is advanced in
 * interval-sized steps until an outcome lands (the schedule's exact fire points are Effect's
 * own), with a short real-time wait after each step so the forked sweep's promise settles.
 */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));

const adjustUntil = (done: () => boolean | Promise<boolean>) =>
  Effect.gen(function* () {
    for (let step = 0; step < 6; step += 1) {
      yield* TestClock.adjust("6 minutes");
      yield* settle;
      if (yield* Effect.promise(async () => done())) return;
    }
  });

const withSweep = <A, E, R>(
  options: {
    provider?: CrateSandboxProvider;
    maxAgeMs?: number;
    /** T26e: collected gateway-drop reports, one per Box the sweep destroyed. */
    destroyedIds?: string[];
  },
  body: (context: {
    lifecycle: BoxLifecycle;
    provider: CrateSandboxProvider;
    setNow: (ms: number) => void;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "crate-sweep-")));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    let now = 1_000_000;
    const provider = options.provider ?? makeMemoryProvider();
    const lifecycle = new BoxLifecycle({
      provider,
      path: join(dir, "boxes.json"),
      ...(options.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
      now: () => now,
    });
    yield* boxIdleSweepLoop(lifecycle, {
      ...(options.destroyedIds
        ? { onDestroyed: (id: string) => void options.destroyedIds?.push(id) }
        : {}),
    }).pipe(Effect.forkScoped);
    return yield* body({ lifecycle, provider, setNow: (ms) => (now = ms) });
  }).pipe(Effect.scoped);

const registerBox = (lifecycle: BoxLifecycle, provider: CrateSandboxProvider, id: string) =>
  Effect.promise(async () => {
    const box = await provider.create();
    await lifecycle.register(id, box, { repo: "acme/app", branch: "main" });
    return box;
  });

const providerHas = (provider: CrateSandboxProvider, boxId: string) =>
  Effect.promise(() =>
    provider.connect!(boxId).then(
      () => true,
      () => false,
    ),
  );

it.effect("destroys and unrecords a Box older than the hard cap, untouched before it", () =>
  withSweep({ maxAgeMs: 60_000 }, ({ lifecycle, provider, setNow }) =>
    Effect.gen(function* () {
      const box = yield* registerBox(lifecycle, provider, "cs_old");
      const boxId = box.id ?? "";
      // Sweeps pass while the Box is inside the cap: it stays.
      yield* adjustUntil(() => false);
      assert.strictEqual((yield* Effect.promise(() => lifecycle.list())).length, 1);
      // Age past the cap: a sweep destroys it and drops the record.
      setNow(1_000_000 + 61_000);
      yield* adjustUntil(async () => (await lifecycle.list()).length === 0);
      assert.deepStrictEqual(yield* Effect.promise(() => lifecycle.list()), []);
      assert.isFalse(yield* providerHas(provider, boxId));
    }),
  ),
);

it.effect("retries a refused destroy on the next run and keeps the Box listed meanwhile", () =>
  Effect.gen(function* () {
    const memory = makeMemoryProvider();
    let destroys = 0;
    const provider: CrateSandboxProvider = {
      ...memory,
      connect: async (id, options) => {
        const box = await memory.connect!(id, options);
        const wrapped: CrateBox = {
          ...box,
          destroy: async () => {
            destroys += 1;
            if (destroys === 1) throw new Error("provider refused");
            await box.destroy();
          },
        };
        return wrapped;
      },
    };
    return yield* withSweep({ provider, maxAgeMs: 60_000 }, ({ lifecycle, setNow }) =>
      Effect.gen(function* () {
        const box = yield* registerBox(lifecycle, provider, "cs_old");
        const boxId = box.id ?? "";
        setNow(1_000_000 + 61_000);
        yield* adjustUntil(() => destroys === 1);
        assert.strictEqual(destroys, 1);
        // The refusal kept the record, so the Box stays listed and alive.
        assert.strictEqual((yield* Effect.promise(() => lifecycle.list())).length, 1);
        assert.isTrue(yield* providerHas(provider, boxId));
        yield* adjustUntil(() => destroys === 2);
        assert.strictEqual(destroys, 2);
        assert.deepStrictEqual(yield* Effect.promise(() => lifecycle.list()), []);
        assert.isFalse(yield* providerHas(provider, boxId));
      }),
    );
  }),
);

it.effect("never touches a Box inside the cap", () =>
  withSweep({ maxAgeMs: 60_000 }, ({ lifecycle, provider }) =>
    Effect.gen(function* () {
      const box = yield* registerBox(lifecycle, provider, "cs_young");
      yield* adjustUntil(() => false);
      assert.strictEqual((yield* Effect.promise(() => lifecycle.list())).length, 1);
      assert.isTrue(yield* providerHas(provider, box.id ?? ""));
    }),
  ),
);

it.effect("T26e: reports exactly the destroyed id to onDestroyed", () => {
  const destroyedIds: string[] = [];
  return withSweep({ maxAgeMs: 60_000, destroyedIds }, ({ lifecycle, provider, setNow }) =>
    Effect.gen(function* () {
      yield* registerBox(lifecycle, provider, "cs_old");
      setNow(1_000_000 + 5_000);
      yield* registerBox(lifecycle, provider, "cs_young");
      setNow(1_000_000 + 61_000);
      yield* adjustUntil(() => destroyedIds.length > 0);
      assert.deepStrictEqual(destroyedIds, ["cs_old"]);
      // Later sweeps destroy nothing more and report nothing more.
      yield* adjustUntil(() => false);
      assert.deepStrictEqual(destroyedIds, ["cs_old"]);
    }),
  );
});

it.effect("T26e: a refused destroy reports nothing and keeps the gateway entry", () => {
  const memory = makeMemoryProvider();
  const destroyedIds: string[] = [];
  let destroys = 0;
  const provider: CrateSandboxProvider = {
    ...memory,
    connect: async (id, options) => {
      const box = await memory.connect!(id, options);
      return {
        ...box,
        destroy: async () => {
          destroys += 1;
          if (destroys === 1) throw new Error("provider refused");
          await box.destroy();
        },
      };
    },
  };
  return withSweep({ provider, maxAgeMs: 60_000, destroyedIds }, ({ lifecycle, setNow }) =>
    Effect.gen(function* () {
      yield* registerBox(lifecycle, provider, "cs_old");
      setNow(1_000_000 + 61_000);
      yield* adjustUntil(() => destroys === 1);
      assert.deepStrictEqual(destroyedIds, []);
      // The counter moves before the destroy resolves; wait for the callback itself.
      yield* adjustUntil(() => destroyedIds.length === 1);
      assert.deepStrictEqual(destroyedIds, ["cs_old"]);
    }),
  );
});

it.effect("T26f: a throwing onDestroyed callback does not kill the sweep loop", () =>
  Effect.gen(function* () {
    let calls = 0;
    const memory = makeMemoryProvider();
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "crate-sweep-")));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    let now = 1_000_000;
    const lifecycle = new BoxLifecycle({
      provider: memory,
      path: join(dir, "boxes.json"),
      maxAgeMs: 60_000,
      now: () => now,
    });
    yield* boxIdleSweepLoop(lifecycle, {
      onDestroyed: () => {
        calls += 1;
        throw new Error("gateway registry exploded");
      },
    }).pipe(Effect.forkScoped);
    yield* registerBox(lifecycle, memory, "cs_old");
    now = 1_000_000 + 61_000;
    yield* adjustUntil(() => calls > 0);
    assert.strictEqual((yield* Effect.promise(() => lifecycle.list())).length, 0);
    // The loop survived the throw: a newly aged Box is swept on a later round.
    now = 1_000_000 + 62_000;
    yield* registerBox(lifecycle, memory, "cs_old_too");
    now = 1_000_000 + 122_000;
    yield* adjustUntil(() => calls > 1);
    assert.strictEqual(calls, 2);
    assert.strictEqual((yield* Effect.promise(() => lifecycle.list())).length, 0);
  }).pipe(Effect.scoped),
);
