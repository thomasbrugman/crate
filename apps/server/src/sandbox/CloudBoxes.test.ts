// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as CloudSessions from "./CloudSessions.ts";
import * as CredentialStore from "./CredentialStore.ts";
import type { startCloudSession } from "./CloudSessionStart.ts";
import type { CrateSandboxProvider } from "./SandboxProvider.ts";
import { makeMemoryProvider } from "./SandboxProvider.ts";
import { createSandboxRuntime } from "./SandboxRuntime.ts";

const KEY = "sk-ant-test-value-0123456789";
const REQUEST = { repo: "acme/app", branch: "main", harness: "claudeAgent" } as const;
const platform = () => Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** A start that records a real Box in the lifecycle, as the real module does, without a snapshot. */
const makeFakeStart = () => {
  let n = 0;
  const calls = { count: 0 };
  const impl: typeof startCloudSession = async (deps, request) => {
    calls.count += 1;
    // A moment of work, so two starts overlap unless the service serializes them.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const box = await deps.provider.create();
    n += 1;
    const sessionId = `cs_${String(n).padStart(24, "0")}`;
    await deps.lifecycle.register(sessionId, box, { repo: request.repo, branch: request.branch });
    return { kind: "started", sessionId, boxId: box.id ?? "", startedAt: 1 };
  };
  return { impl, calls };
};

const withBoxes = <A, E, R>(
  options: Omit<CloudSessions.CloudSessionsOptions, "runtime"> & {
    provider?: CrateSandboxProvider;
  },
  body: (context: {
    service: CloudSessions.CloudSessions["Service"];
    runtime: NonNullable<ReturnType<typeof createSandboxRuntime>>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "crate-cloudboxes-")));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    const runtime = createSandboxRuntime({
      stateDir: dir,
      env: {},
      provider: options.provider ?? makeMemoryProvider(),
    });
    assert.ok(runtime);
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({ ...options, runtime, serverCommand: "crate serve" }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudboxes-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    const store = yield* CredentialStore.CredentialStore.pipe(Effect.provideContext(context));
    yield* store.setProviderKey("anthropic", KEY);
    return yield* body({ service, runtime });
  }).pipe(Effect.scoped);

it.effect("lists nothing, with the cap and warning level, when no Box is recorded", () =>
  withBoxes({}, ({ service }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.list, { boxes: [], cap: 5, warnAt: 4 });
    }),
  ),
);

it.effect("reads the cap and warning level from the options", () =>
  withBoxes({ cap: 3, warnAt: 2 }, ({ service }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.list, { boxes: [], cap: 3, warnAt: 2 });
    }),
  ),
);

it.effect("lists exactly the recorded Boxes, oldest first, with the provider's answer", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl }, ({ service, runtime }) =>
    Effect.gen(function* () {
      yield* service.start(REQUEST);
      yield* service.start({ ...REQUEST, branch: "dev" });
      const listed = yield* service.list;
      const recorded = yield* Effect.promise(() => runtime.lifecycle.list());
      assert.deepStrictEqual(
        listed.boxes.map((box) => box.sessionId).toSorted(),
        recorded.map((box) => box.sessionId).toSorted(),
      );
      assert.deepStrictEqual(
        listed.boxes.map((box) => [box.repo, box.branch, box.status]),
        [
          ["acme/app", "main", "running"],
          ["acme/app", "dev", "running"],
        ],
      );
    }),
  );
});

it.effect("says unknown when the provider cannot be reached for a recorded Box", () => {
  const fake = makeFakeStart();
  const memory = makeMemoryProvider();
  let reachable = true;
  const provider: CrateSandboxProvider = {
    ...memory,
    connect: (id, options) =>
      reachable ? memory.connect!(id, options) : Promise.reject(new Error("network down")),
  };
  return withBoxes({ startImpl: fake.impl, provider }, ({ service }) =>
    Effect.gen(function* () {
      yield* service.start(REQUEST);
      reachable = false;
      const listed = yield* service.list;
      assert.deepStrictEqual(
        listed.boxes.map((box) => box.status),
        ["unknown"],
      );
    }),
  );
});

it.effect("refuses a start at the cap and starts nothing", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl, cap: 2 }, ({ service }) =>
    Effect.gen(function* () {
      assert.strictEqual((yield* service.start(REQUEST)).kind, "started");
      assert.strictEqual((yield* service.start(REQUEST)).kind, "started");
      assert.deepStrictEqual(yield* service.start(REQUEST), {
        kind: "capReached",
        cap: 2,
        running: 2,
      });
      assert.strictEqual(fake.calls.count, 2);
    }),
  );
});

it.effect("two starts at the same time cannot both pass the cap", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl, cap: 1 }, ({ service }) =>
    Effect.gen(function* () {
      const results = yield* Effect.all([service.start(REQUEST), service.start(REQUEST)], {
        concurrency: 2,
      });
      assert.deepStrictEqual(results.map((result) => result.kind).toSorted(), [
        "capReached",
        "started",
      ]);
      assert.strictEqual(fake.calls.count, 1);
      assert.strictEqual((yield* service.list).boxes.length, 1);
    }),
  );
});

it.effect("warns at the warning level, at most once an hour", () => {
  const fake = makeFakeStart();
  const warned = (result: { kind: string; costWarning?: { running: number } | undefined }) =>
    result.kind === "started" ? result.costWarning : "not started";
  return withBoxes({ startImpl: fake.impl, cap: 9, warnAt: 2 }, ({ service }) =>
    Effect.gen(function* () {
      assert.strictEqual(warned(yield* service.start(REQUEST)), undefined);
      assert.deepStrictEqual(warned(yield* service.start(REQUEST)), { running: 2 });
      assert.strictEqual(warned(yield* service.start(REQUEST)), undefined);
      yield* TestClock.adjust("59 minutes");
      assert.strictEqual(warned(yield* service.start(REQUEST)), undefined);
      yield* TestClock.adjust("2 minutes");
      assert.deepStrictEqual(warned(yield* service.start(REQUEST)), { running: 5 });
    }),
  );
});

it.effect("does not count a paused Box towards the cap", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl, cap: 1 }, ({ service, runtime }) =>
    Effect.gen(function* () {
      const first = yield* service.start(REQUEST);
      assert.strictEqual(first.kind, "started");
      if (first.kind !== "started") return;
      yield* Effect.promise(() => runtime.lifecycle.markState(first.sessionId, "paused"));
      assert.strictEqual((yield* service.start(REQUEST)).kind, "started");
    }),
  );
});

it.effect("stop destroys the recorded Box, verifies it is gone, and drops the record", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl }, ({ service, runtime }) =>
    Effect.gen(function* () {
      const started = yield* service.start(REQUEST);
      assert.strictEqual(started.kind, "started");
      if (started.kind !== "started") return;
      assert.deepStrictEqual(yield* service.stop({ sessionId: started.sessionId }), {
        kind: "stopped",
      });
      assert.deepStrictEqual((yield* service.list).boxes, []);
      assert.strictEqual(service.resolveBox(started.sessionId), undefined);
      const gone = yield* Effect.promise(() =>
        runtime.provider.connect!(started.boxId).then(
          () => false,
          () => true,
        ),
      );
      assert.isTrue(gone);
      assert.deepStrictEqual(yield* service.stop({ sessionId: started.sessionId }), {
        kind: "notFound",
      });
    }),
  );
});

it.effect("stop leaves the record and answers an error when the Box cannot be destroyed", () => {
  const fake = makeFakeStart();
  const memory = makeMemoryProvider();
  const provider: CrateSandboxProvider = {
    ...memory,
    create: async (options) => {
      const box = await memory.create(options);
      return { ...box, destroy: () => Promise.reject(new Error("provider refused")) } as never;
    },
    connect: async (id, options) => {
      const box = await memory.connect!(id, options);
      return { ...box, destroy: () => Promise.reject(new Error("provider refused")) } as never;
    },
  };
  return withBoxes({ startImpl: fake.impl, provider }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start(REQUEST);
      assert.strictEqual(started.kind, "started");
      if (started.kind !== "started") return;
      const error = yield* Effect.flip(service.stop({ sessionId: started.sessionId }));
      assert.strictEqual(error.reason, "stop-failed");
      assert.strictEqual((yield* service.list).boxes.length, 1);
    }),
  );
});

it.effect(
  "stop keeps the Box on the books when the provider still answers after the destroy",
  () => {
    const fake = makeFakeStart();
    const memory = makeMemoryProvider();
    const provider: CrateSandboxProvider = {
      ...memory,
      connect: async (id, options) => {
        const box = await memory.connect!(id, options);
        // The destroy "succeeds" but the Box stays.
        return { ...box, destroy: () => Promise.resolve() } as never;
      },
    };
    return withBoxes({ startImpl: fake.impl, provider }, ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        const error = yield* Effect.flip(service.stop({ sessionId: started.sessionId }));
        assert.strictEqual(error.reason, "stop-failed");
        const listed = (yield* service.list).boxes;
        assert.strictEqual(listed.length, 1);
        assert.strictEqual(listed[0]?.sessionId, started.sessionId);
        // Still counted by the cap and still stoppable.
        assert.strictEqual(
          (yield* Effect.flip(service.stop({ sessionId: started.sessionId }))).reason,
          "stop-failed",
        );
      }),
    );
  },
);

it.effect("stop keeps the Box on the books when the confirming answer never comes", () => {
  const fake = makeFakeStart();
  const memory = makeMemoryProvider();
  let destroyed = false;
  const provider: CrateSandboxProvider = {
    ...memory,
    connect: async (id, options) => {
      if (destroyed) return new Promise<never>(() => {});
      const box = await memory.connect!(id, options);
      return {
        ...box,
        destroy: async () => {
          await box.destroy();
          destroyed = true;
        },
      } as never;
    },
  };
  return withBoxes({ startImpl: fake.impl, provider, statusTimeoutMs: 20 }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start(REQUEST);
      assert.strictEqual(started.kind, "started");
      if (started.kind !== "started") return;
      const error = yield* Effect.flip(service.stop({ sessionId: started.sessionId }));
      assert.strictEqual(error.reason, "stop-failed");
      assert.strictEqual((yield* service.list).boxes.length, 1);
    }),
  );
});

it.effect(
  "stop keeps the Box on the books when the provider fails with something other than not found",
  () => {
    const fake = makeFakeStart();
    const memory = makeMemoryProvider();
    let destroyed = false;
    const provider: CrateSandboxProvider = {
      ...memory,
      connect: async (id, options) => {
        if (destroyed) return Promise.reject(new Error("503 unavailable"));
        const box = await memory.connect!(id, options);
        return {
          ...box,
          destroy: async () => {
            await box.destroy();
            destroyed = true;
          },
        } as never;
      },
    };
    return withBoxes({ startImpl: fake.impl, provider }, ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        const error = yield* Effect.flip(service.stop({ sessionId: started.sessionId }));
        assert.strictEqual(error.reason, "stop-failed");
        assert.strictEqual((yield* service.list).boxes.length, 1);
      }),
    );
  },
);

it.effect("stop and list touch nothing without a Box key", () =>
  Effect.gen(function* () {
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({ runtime: undefined, serverCommand: "crate serve" }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudboxes-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    assert.deepStrictEqual(yield* service.list, { boxes: [], cap: 5, warnAt: 4 });
    assert.deepStrictEqual(yield* service.stop({ sessionId: "cs_x" }), { kind: "notFound" });
  }).pipe(Effect.scoped),
);
