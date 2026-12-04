// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as CloudSessions from "./CloudSessions.ts";
import * as CredentialStore from "./CredentialStore.ts";
import { makeMemoryProvider } from "./SandboxProvider.ts";
import { createSandboxRuntime, sharedSandboxRuntime } from "./SandboxRuntime.ts";

const KEY = "sk-ant-test-value-0123456789";
const REQUEST = { repo: "acme/app", branch: "main", harness: "claudeAgent" } as const;

const platform = () => Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** The real credential store and a runtime on the in-memory provider, both in temp directories. */
const withService = <A, E, R>(
  options: { runtime: boolean },
  body: (service: CloudSessions.CloudSessions["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "crate-cloudsessions-")));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    const runtime = options.runtime
      ? createSandboxRuntime({ stateDir: dir, env: {}, provider: makeMemoryProvider() })
      : undefined;
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({ runtime, serverCommand: "crate serve" }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    const store = yield* CredentialStore.CredentialStore.pipe(Effect.provideContext(context));
    return yield* body({ ...service, ...{ _store: store } } as never);
  }).pipe(Effect.scoped);

it.effect("answers notConfigured when there is no Box key on this host", () =>
  withService({ runtime: false }, (service) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.start(REQUEST), {
        kind: "notConfigured",
        reason: "box-key",
      });
    }),
  ),
);

it.effect("answers missingKey, not an error, when the real store has no provider key", () =>
  withService({ runtime: true }, (service) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.start(REQUEST), {
        kind: "missingKey",
        provider: "anthropic",
      });
      assert.deepStrictEqual(yield* service.start({ ...REQUEST, harness: "codex" }), {
        kind: "missingKey",
        provider: "openai",
      });
    }),
  ),
);

it.effect("answers noSnapshot once the key is saved and the repo has no snapshot", () =>
  withService({ runtime: true }, (service) =>
    Effect.gen(function* () {
      const store = (service as unknown as { _store: CredentialStore.CredentialStore["Service"] })
        ._store;
      yield* store.setProviderKey("anthropic", KEY);
      const result = yield* service.start({ ...REQUEST, repoVisibility: "private" });
      assert.deepStrictEqual(result, { kind: "noSnapshot" });
    }),
  ),
);

it.effect("answers notConfigured for the server command when none is set", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "crate-cloudsessions-")));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    const runtime = createSandboxRuntime({
      stateDir: dir,
      env: {},
      provider: makeMemoryProvider(),
    });
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({ runtime, serverCommand: "" }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const store = yield* CredentialStore.CredentialStore.pipe(Effect.provideContext(context));
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    yield* store.setProviderKey("anthropic", KEY);
    assert.deepStrictEqual(yield* service.start(REQUEST), {
      kind: "notConfigured",
      reason: "server-command",
    });
  }).pipe(Effect.scoped),
);

it.effect("refuses an unsupported harness with an answer", () =>
  withService({ runtime: true }, (service) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.start({ ...REQUEST, harness: "pi" }), {
        kind: "harnessUnavailable",
        harness: "pi",
      });
    }),
  ),
);

it.effect("rejects a repo or branch that is not valid before any lookup", () =>
  withService({ runtime: true }, (service) =>
    Effect.gen(function* () {
      const badRepo = yield* service.start({ ...REQUEST, repo: "../etc" }).pipe(Effect.flip);
      const badBranch = yield* service.start({ ...REQUEST, branch: "a;rm -rf" }).pipe(Effect.flip);
      assert.deepStrictEqual(
        [badRepo.reason, badBranch.reason],
        ["invalid-request", "invalid-request"],
      );
    }),
  ),
);

it.effect("resolveBox knows no Box that this server did not start", () =>
  withService({ runtime: true }, (service) =>
    Effect.sync(() => {
      assert.isUndefined(service.resolveBox("cs_unknown"));
    }),
  ),
);

it.effect("start-failed is the answer when the start itself throws, with no Box left", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "crate-cloudsessions-")));
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => rm(dir, { recursive: true, force: true })),
    );
    const provider = { ...makeMemoryProvider(), hasSnapshot: async () => true };
    const runtime = createSandboxRuntime({ stateDir: dir, env: {}, provider });
    assert.ok(runtime);
    yield* Effect.promise(() =>
      runtime.registry.set("snapshot-key", {
        snapshotId: "snap-1",
        createdAt: 1,
        group: { repo: "acme/app", branch: "main", provider: "memory", providerAccount: "a" },
      }),
    );
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({ runtime, serverCommand: "crate serve" }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const store = yield* CredentialStore.CredentialStore.pipe(Effect.provideContext(context));
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    yield* store.setProviderKey("anthropic", KEY);
    const error = yield* Effect.flip(service.start(REQUEST));
    assert.strictEqual(error.reason, "start-failed");
    assert.strictEqual((yield* Effect.promise(() => runtime.lifecycle.list())).length, 0);
  }).pipe(Effect.scoped),
);

it.effect("the start-up cleanup and the cloud session service share one runtime", () =>
  Effect.sync(() => {
    const options = {
      stateDir: "/tmp/crate-shared-runtime-test",
      env: { UPSTASH_BOX_API_KEY: "k" },
    };
    const first = sharedSandboxRuntime(options);
    const second = sharedSandboxRuntime(options);
    assert.ok(first);
    assert.strictEqual(second?.lifecycle, first.lifecycle);
    assert.strictEqual(second?.registry, first.registry);
    assert.strictEqual(second?.journal, first.journal);
    assert.strictEqual(
      sharedSandboxRuntime({ stateDir: "/tmp/crate-shared-none", env: {} }),
      undefined,
    );
  }),
);
