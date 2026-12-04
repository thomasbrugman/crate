// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { BOX_SERVER_PORT, startServerInBox } from "./BoxEnvironment.ts";
import * as CloudSessions from "./CloudSessions.ts";
import { BOX_CREDENTIAL_HEADER, type startCloudSession } from "./CloudSessionStart.ts";
import * as CredentialStore from "./CredentialStore.ts";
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
    const credential = await deps.credentialFor(sessionId);
    await deps.lifecycle.register(sessionId, box, {
      repo: request.repo,
      branch: request.branch,
      server: {
        command: "crate serve",
        cwd: "/workspace/repo",
        env: { GIT_TERMINAL_PROMPT: "0" },
      },
    });
    deps.gateway.add(sessionId, {
      preview: () => box.preview(BOX_SERVER_PORT),
      headers: { [BOX_CREDENTIAL_HEADER]: credential },
    });
    return {
      kind: "started",
      sessionId,
      workdir: "/workspace/repo",
      boxId: box.id ?? "",
      startedAt: 1,
    };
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
    /**
     * A fresh service over the SAME state and secret store, with an empty gateway registry:
     * what a Host restart looks like to the reopen path (T26c).
     */
    restartService: (
      extra?: Partial<CloudSessions.CloudSessionsOptions>,
    ) => Effect.Effect<CloudSessions.CloudSessions["Service"], never, Scope.Scope>;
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
    // One config for every build in this test, so the host key in the secret store is shared.
    const configLayer = ServerConfig.layerTest(process.cwd(), join(dir, "config"));
    const buildService = (extra?: Partial<CloudSessions.CloudSessionsOptions>) =>
      Layer.build(
        Layer.effect(
          CloudSessions.CloudSessions,
          CloudSessions.make({ ...options, ...extra, runtime, serverCommand: "crate serve" }),
        ).pipe(
          Layer.provideMerge(CredentialStore.layer),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provideMerge(configLayer),
          Layer.provideMerge(platform()),
        ),
      );
    const context = yield* buildService();
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    const store = yield* CredentialStore.CredentialStore.pipe(Effect.provideContext(context));
    yield* store.setProviderKey("anthropic", KEY);
    const restartService = (extra?: Partial<CloudSessions.CloudSessionsOptions>) =>
      Effect.gen(function* () {
        // A rebuild failure is a broken test setup, not a service answer: die, don't fail.
        const rebuilt = yield* buildService(extra).pipe(Effect.orDie);
        return yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(rebuilt));
      });
    return yield* body({ service, runtime, restartService });
  }).pipe(Effect.scoped);

it.effect("T26e: dropGatewayEntry drops only the gateway entry; the record stays stoppable", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl }, ({ service }) =>
    Effect.gen(function* () {
      const started = yield* service.start(REQUEST);
      assert.ok(started.kind === "started");
      const sessionId = started.sessionId;
      assert.ok(service.resolveBox(sessionId) !== undefined);
      service.dropGatewayEntry(sessionId);
      assert.strictEqual(service.resolveBox(sessionId), undefined);
      // The Box is still recorded and listed: the sweep already destroyed it in the real flow,
      // and any other caller can still see and stop it.
      const listed = yield* service.list;
      assert.deepStrictEqual(
        listed.boxes.map((box) => box.sessionId),
        [sessionId],
      );
      const stopped = yield* service.stop({ sessionId });
      assert.strictEqual(stopped.kind, "stopped");
    }),
  );
});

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
    assert.deepStrictEqual(yield* service.reopen({ sessionId: "cs_x" }), { kind: "notFound" });
  }).pipe(Effect.scoped),
);

it.effect("reopen answers notFound for an unknown session and touches nothing", () =>
  withBoxes({}, ({ service }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.reopen({ sessionId: "cs_nope" }), {
        kind: "notFound",
      });
    }),
  ),
);

it.effect("reopen re-registers a healthy Box on the gateway and starts nothing", () => {
  const fake = makeFakeStart();
  let restarts = 0;
  const restartServerInBox: typeof startServerInBox = async () => {
    restarts += 1;
    throw new Error("must not restart a healthy box");
  };
  return withBoxes(
    { startImpl: fake.impl, probeBox: async () => true, restartServerInBox },
    ({ service, restartService }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        // A Host restart: a fresh service over the same state has an empty gateway registry.
        const reopened = yield* restartService();
        assert.strictEqual(reopened.resolveBox(started.sessionId), undefined);
        assert.deepStrictEqual(yield* reopened.reopen({ sessionId: started.sessionId }), {
          kind: "ready",
          restarted: false,
        });
        assert.strictEqual(restarts, 0);
        const entry = reopened.resolveBox(started.sessionId);
        assert.ok(entry);
        assert.ok((yield* Effect.promise(() => entry.preview())).url.length > 0);
      }),
  );
});

it.effect("derives the same credential after a restart, from the persisted host key", () => {
  const fake = makeFakeStart();
  const probed: string[] = [];
  return withBoxes(
    {
      startImpl: fake.impl,
      probeBox: async (_box, credential) => {
        probed.push(credential);
        return true;
      },
    },
    ({ service, restartService }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        const atStart = service.resolveBox(started.sessionId)?.headers?.[BOX_CREDENTIAL_HEADER];
        assert.ok(atStart);
        const reopened = yield* restartService();
        assert.deepStrictEqual(yield* reopened.reopen({ sessionId: started.sessionId }), {
          kind: "ready",
          restarted: false,
        });
        assert.deepStrictEqual(probed, [atStart]);
      }),
  );
});

it.effect("reopen restarts a dead server in place, once, with the recorded spec", () => {
  const fake = makeFakeStart();
  let healthy = false;
  const restarts: Array<{
    serverCommand: string;
    cwd?: string | undefined;
    env?: Record<string, string> | undefined;
  }> = [];
  const restartServerInBox: typeof startServerInBox = async (_box, options) => {
    restarts.push(options);
    healthy = true;
    return {
      preview: { url: "https://preview.example", headers: {} },
      logs: async () => "",
      stop: async () => undefined,
    };
  };
  return withBoxes(
    { startImpl: fake.impl, probeBox: async () => healthy, restartServerInBox },
    ({ service, restartService }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        const reopened = yield* restartService();
        assert.deepStrictEqual(yield* reopened.reopen({ sessionId: started.sessionId }), {
          kind: "ready",
          restarted: true,
        });
        // The recorded spec, not a fresh lookup: same command, same cwd, same non-secret env.
        assert.deepStrictEqual(restarts, [
          {
            serverCommand: "crate serve",
            cwd: "/workspace/repo",
            env: { GIT_TERMINAL_PROMPT: "0" },
          },
        ]);
        assert.ok(reopened.resolveBox(started.sessionId));
      }),
  );
});

it.effect("two concurrent reopens of a dead Box start the server once", () => {
  const fake = makeFakeStart();
  let healthy = false;
  let restarts = 0;
  const restartServerInBox: typeof startServerInBox = async () => {
    restarts += 1;
    // Slow enough that the second reopen arrives while this one is still running.
    await new Promise((resolve) => setTimeout(resolve, 25));
    healthy = true;
    return {
      preview: { url: "https://preview.example", headers: {} },
      logs: async () => "",
      stop: async () => undefined,
    };
  };
  return withBoxes(
    { startImpl: fake.impl, probeBox: async () => healthy, restartServerInBox },
    ({ service, restartService }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        const reopened = yield* restartService();
        const results = yield* Effect.all(
          [
            reopened.reopen({ sessionId: started.sessionId }),
            reopened.reopen({ sessionId: started.sessionId }),
          ],
          { concurrency: 2 },
        );
        assert.deepStrictEqual(results, [
          { kind: "ready", restarted: true },
          { kind: "ready", restarted: true },
        ]);
        assert.strictEqual(restarts, 1);
      }),
  );
});

it.effect("reopen drops the record of a Box the provider no longer has", () => {
  const fake = makeFakeStart();
  return withBoxes({ startImpl: fake.impl }, ({ service, runtime }) =>
    Effect.gen(function* () {
      const started = yield* service.start(REQUEST);
      assert.strictEqual(started.kind, "started");
      if (started.kind !== "started") return;
      const box = yield* Effect.promise(() => runtime.provider.connect!(started.boxId));
      yield* Effect.promise(() => box.destroy());
      assert.deepStrictEqual(yield* service.reopen({ sessionId: started.sessionId }), {
        kind: "gone",
      });
      assert.deepStrictEqual((yield* service.list).boxes, []);
      assert.strictEqual(service.resolveBox(started.sessionId), undefined);
    }),
  );
});

it.effect("reopen keeps the record when the provider cannot be reached", () => {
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
      const started = yield* service.start(REQUEST);
      assert.strictEqual(started.kind, "started");
      if (started.kind !== "started") return;
      reachable = false;
      assert.deepStrictEqual(yield* service.reopen({ sessionId: started.sessionId }), {
        kind: "unreachable",
      });
      assert.strictEqual((yield* service.list).boxes.length, 1);
    }),
  );
});

it.effect("reopen keeps the record and the Box when the server stays unhealthy", () => {
  const fake = makeFakeStart();
  let restarts = 0;
  const restartServerInBox: typeof startServerInBox = async () => {
    restarts += 1;
    return {
      preview: { url: "https://preview.example", headers: {} },
      logs: async () => "",
      stop: async () => undefined,
    };
  };
  return withBoxes(
    { startImpl: fake.impl, probeBox: async () => false, restartServerInBox },
    ({ service, runtime }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        assert.deepStrictEqual(yield* service.reopen({ sessionId: started.sessionId }), {
          kind: "unhealthy",
        });
        assert.strictEqual(restarts, 1);
        assert.strictEqual((yield* service.list).boxes.length, 1);
        // The Box is left running: stopping it is the owner's call.
        const alive = yield* Effect.promise(() =>
          runtime.provider.connect!(started.boxId).then(
            () => true,
            () => false,
          ),
        );
        assert.isTrue(alive);
      }),
  );
});

it.effect("a reopen failure carries no credential in the answer or the log", () => {
  const fake = makeFakeStart();
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let presented = "";
  return withBoxes(
    {
      startImpl: fake.impl,
      probeBox: async (_box, credential) => {
        presented = credential;
        throw new Error(`probe broke over ${credential}`);
      },
    },
    ({ service }) =>
      Effect.gen(function* () {
        const started = yield* service.start(REQUEST);
        assert.strictEqual(started.kind, "started");
        if (started.kind !== "started") return;
        const failure = yield* Effect.flip(service.reopen({ sessionId: started.sessionId }));
        assert.strictEqual(failure.reason, "reopen-failed");
        assert.ok(presented.length > 0);
        const logged = [...log.mock.calls, ...warn.mock.calls, ...error.mock.calls]
          .flat()
          .join(" ");
        assert.isFalse(logged.includes(presented));
        assert.isFalse(failure.message.includes(presented));
      }),
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        log.mockRestore();
        warn.mockRestore();
        error.mockRestore();
      }),
    ),
  );
});
