// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, rm } from "node:fs/promises";
import * as TestClock from "effect/testing/TestClock";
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
  options: { runtime: boolean; extra?: Partial<CloudSessions.CloudSessionsOptions> },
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
      CloudSessions.make({ runtime, serverCommand: "crate serve", ...options.extra }),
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

// T25c: the setup button (design/T25c-setup-button.md).

const T3_JSON =
  '{"scripts":[{"name":"Setup","command":"pnpm install","runOnWorktreeCreate":true}]}';

const KEY_PARTS = {
  provider: "memory",
  providerAccount: "test-account",
  hostUser: "test-host",
  repo: "acme/app",
  branch: "main",
  commitSha: "a".repeat(40),
  lockfileHashes: {},
  crateBuild: "server-0.0.0+crate-main",
  install: ["npm ci"],
  workdir: "/workspace/repo",
} as const;

it.effect("setup answers notConfigured when there is no Box key on this host", () =>
  withService({ runtime: false }, (service) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* service.setup(REQUEST), {
        kind: "notConfigured",
        reason: "box-key",
      });
    }),
  ),
);

it.effect("setup runs the agent through the seam and hands back the t3.json", () =>
  withService(
    {
      runtime: true,
      extra: {
        setupImpl: (_deps, request) =>
          Promise.resolve({
            kind: "setup-complete" as const,
            t3Json: T3_JSON,
            changed: true,
            ...(request.repo === "acme/app" ? {} : {}),
          }),
      },
    },
    (service) =>
      Effect.gen(function* () {
        const result = yield* service.setup(REQUEST);
        assert.strictEqual(result.kind, "setup-complete");
        if (result.kind === "setup-complete") {
          assert.strictEqual(result.t3Json, T3_JSON);
          assert.strictEqual(result.changed, true);
        }
      }),
  ),
);

it.effect("setup is single-flight per repo+branch", () =>
  withService({ runtime: true }, (service) =>
    Effect.gen(function* () {
      let calls = 0;
      const slow = {
        setupImpl: () => {
          calls += 1;
          return new Promise<never>(() => {}) as never;
        },
      };
      // Rebuild with the slow seam.
      void slow;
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
        CloudSessions.make({
          runtime,
          serverCommand: "crate serve",
          setupImpl: () => {
            calls += 1;
            return new Promise(() => {}) as never;
          },
        }),
      ).pipe(
        Layer.provideMerge(CredentialStore.layer),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" }),
        ),
        Layer.provideMerge(platform()),
      );
      const context = yield* Layer.build(layer);
      const single = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
      yield* Effect.forkChild(single.setup(REQUEST).pipe(Effect.ignore));
      yield* Effect.forkChild(single.setup(REQUEST).pipe(Effect.ignore));
      yield* TestClock.adjust(50);
      assert.strictEqual(calls, 1);
    }),
  ),
);

it.effect("setup counts against the cap and refuses at it", () =>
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
    if (!runtime) throw new Error("createSandboxRuntime returned no runtime");
    // Fill the lifecycle to the default cap (5) with running records.
    yield* Effect.promise(async () => {
      for (let i = 0; i < 5; i += 1) {
        const box = await runtime.provider.create(undefined);
        await runtime.lifecycle.register(`cs_fill_${i}`, box, { repo: "acme/app", branch: "main" });
      }
    });
    let setupCalls = 0;
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({
        runtime,
        serverCommand: "crate serve",
        setupImpl: () => {
          setupCalls += 1;
          return Promise.resolve({
            kind: "setup-complete" as const,
            t3Json: T3_JSON,
            changed: true,
          });
        },
      }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    const result = yield* service.setup(REQUEST);
    assert.strictEqual(result.kind, "capReached");
    if (result.kind === "capReached") {
      assert.strictEqual(result.cap, 5);
      assert.strictEqual(result.running, 5);
    }
    assert.strictEqual(setupCalls, 0);
    // And the build gate counts too.
    const built = yield* service.buildSnapshot({
      repo: "acme/app",
      branch: "main",
      t3Json: T3_JSON,
    });
    assert.strictEqual(built.kind, "capReached");
  }).pipe(Effect.scoped),
);

it.effect("buildSnapshot refuses a t3.json without a Setup script", () =>
  withService({ runtime: true }, (service) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        service.buildSnapshot({ repo: "acme/app", branch: "main", t3Json: '{"scripts":[]}' }),
      );
      assert.strictEqual(error.reason, "setup-failed");
    }),
  ),
);

it.effect(
  "buildSnapshot builds exactly the approved content, with the repo token as gitToken",
  () =>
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
      let seen: Record<string, unknown> | undefined;
      const layer = Layer.effect(
        CloudSessions.CloudSessions,
        CloudSessions.make({
          runtime,
          serverCommand: "crate serve",
          resolveKeyParts: () => Promise.resolve({ keyParts: KEY_PARTS }),
          setupEnvironmentImpl: (input) => {
            seen = input as unknown as Record<string, unknown>;
            return Promise.resolve({ key: "k", snapshotId: "snap-1", reused: false });
          },
        }),
      ).pipe(
        Layer.provideMerge(CredentialStore.layer),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" }),
        ),
        Layer.provideMerge(platform()),
      );
      const context = yield* Layer.build(layer);
      const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
      const store = yield* CredentialStore.CredentialStore.pipe(Effect.provideContext(context));
      yield* store.setRepoToken("acme/app", "ghp_readonly-token");
      const result = yield* service.buildSnapshot({
        repo: "acme/app",
        branch: "main",
        t3Json: T3_JSON,
      });
      assert.deepStrictEqual(result, { kind: "built" });
      assert.ok(seen);
      const input = seen as unknown as {
        keyParts: { setupScriptHash?: string };
        setupScript?: string;
        t3JsonOverlay?: string;
        gitToken?: string;
      };
      assert.strictEqual(input.t3JsonOverlay, T3_JSON);
      assert.strictEqual(input.setupScript, "pnpm install");
      assert.strictEqual(input.gitToken, "ghp_readonly-token");
      assert.match(input.keyParts.setupScriptHash ?? "", /^[0-9a-f]{64}$/);
    }).pipe(Effect.scoped),
);

it.effect("T29: the box list carries the holdsLogin and loginPending flags of each record", () =>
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
    if (!runtime) throw new Error("createSandboxRuntime returned no runtime");
    yield* Effect.promise(async () => {
      await runtime.lifecycle.register("cs_plain", await runtime.provider.create(undefined), {
        repo: "acme/app",
        branch: "main",
      });
      await runtime.lifecycle.register("cs_login", await runtime.provider.create(undefined), {
        repo: "acme/app",
        branch: "main",
        holdsLogin: true,
        loginPending: true,
      });
    });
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
    const list = yield* service.list;
    const plain = list.boxes.find((box) => box.sessionId === "cs_plain");
    const login = list.boxes.find((box) => box.sessionId === "cs_login");
    assert.isDefined(plain);
    assert.isDefined(login);
    assert.isUndefined(plain?.holdsLogin);
    assert.isUndefined(plain?.loginPending);
    assert.isTrue(login?.holdsLogin);
    assert.isTrue(login?.loginPending);
  }).pipe(Effect.scoped),
);
