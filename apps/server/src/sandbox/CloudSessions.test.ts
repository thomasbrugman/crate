// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { mkdtemp, rm } from "node:fs/promises";
import * as TestClock from "effect/testing/TestClock";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const layer = Layer.effect(
        CloudSessions.CloudSessions,
        CloudSessions.make({
          runtime,
          serverCommand: "crate serve",
          setupImpl: () => {
            calls += 1;
            entered.resolve();
            return gate.promise.then(() => ({
              kind: "setup-complete" as const,
              t3Json: T3_JSON,
              changed: true,
            }));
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
      // No TestClock timing games: wait until the first setup is inside setupImpl (its
      // single-flight entry is registered before that point), then start the second and
      // check it joins the in-flight run instead of starting another one.
      const first = yield* Effect.forkChild(Effect.result(single.setup(REQUEST)));
      yield* Effect.promise(() => entered.promise);
      const second = yield* Effect.forkChild(Effect.result(single.setup(REQUEST)));
      yield* TestClock.adjust(50);
      assert.strictEqual(calls, 1);
      gate.resolve();
      const firstResult = yield* Fiber.join(first);
      const secondResult = yield* Fiber.join(second);
      assert.strictEqual(firstResult._tag, "Success");
      assert.strictEqual(secondResult._tag, "Success");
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

// ---- T29: the device login two-step start ----

const LOGIN_BOX_ID = "box-login-1";

const makeLoginStartImpl = (tracking: { destroyed: string[] }) =>
  (async (
    deps: import("./CloudSessionStart.ts").CloudSessionStartDeps,
    _request: import("./CloudSessionStart.ts").CloudStartRequest,
  ) => {
    const box: import("./SandboxProvider.ts").CrateBox = {
      id: LOGIN_BOX_ID,
      start: async () => ({ name: "p", logs: async () => "", stop: async () => undefined }),
      preview: async () => ({ url: "https://preview.example", headers: {} }),
      run: async () => ({ ok: true, stdout: "", stderr: "" }),
      writeFile: async () => undefined,
      readFile: async () => {
        throw new Error("no reads");
      },
      snapshot: async () => {
        throw new Error("never snapshot");
      },
      paused: false,
      pause: async () => undefined,
      resume: async () => undefined,
      destroy: async () => {
        tracking.destroyed.push(LOGIN_BOX_ID);
      },
    };
    const sessionId = "cs_login1";
    await deps.lifecycle.register(sessionId, box, {
      repo: "acme/app",
      branch: "main",
      holdsLogin: true,
      loginPending: true,
    });
    return {
      kind: "deviceLogin" as const,
      sessionId,
      boxId: LOGIN_BOX_ID,
      workdir: "/workspace/repo",
      startedAt: 1_000,
      server: { command: "crate serve", cwd: "/workspace/repo" },
      box,
      login: {
        process: { name: "codex-login", logs: async () => "", stop: async () => undefined },
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
        expiresAt: Date.now() + 60_000,
      },
    };
  }) as typeof import("./CloudSessionStart.ts").startCloudSession;

it.effect("T29: start answers loginRequired and completeLogin starts the session", () =>
  withService(
    {
      runtime: true,
      extra: {
        startImpl: makeLoginStartImpl({ destroyed: [] }),
        codexLoginOk: async () => true,
        restartServerInBox: (async () => ({
          preview: { url: "https://preview.example", headers: {} },
          logs: async () => "",
          stop: async () => undefined,
        })) as never,
      },
    },
    (service) =>
      Effect.gen(function* () {
        const result = yield* service.start({ ...REQUEST, harness: "codex" });
        assert.strictEqual(result.kind, "loginRequired");
        if (result.kind !== "loginRequired") return;
        assert.strictEqual(result.sessionId, "cs_login1");
        assert.strictEqual(result.userCode, "ABCD-1234");
        // The waiting Box is listed with its flags.
        const listed = yield* service.list;
        const waiting = listed.boxes.find((box) => box.sessionId === "cs_login1");
        assert.isTrue(waiting?.holdsLogin);
        assert.isTrue(waiting?.loginPending);
        // The owner approves: the session starts and the record is complete.
        const done = yield* service.completeLogin({ loginId: result.loginId });
        assert.strictEqual(done.kind, "started");
        const after = yield* service.list;
        const finished = after.boxes.find((box) => box.sessionId === "cs_login1");
        assert.isTrue(finished?.holdsLogin);
        assert.isUndefined(finished?.loginPending);
        assert.isDefined(service.resolveBox("cs_login1"));
        // A second completion finds nothing.
        assert.strictEqual((yield* service.completeLogin({ loginId: result.loginId })).kind, "notFound");
      }),
  ),
);

/** T29: a service over a pending-login start, with test seams wired by closure. */
const withLoginService = <A, E, R>(
  seams: {
    loginOk: () => Promise<boolean>;
    failure?: () => Promise<"denied" | "expired" | "failed" | undefined>;
    destroyed: string[];
    restarts?: string[];
  },
  body: (service: CloudSessions.CloudSessions["Service"]) => Effect.Effect<A, E, R>,
) =>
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
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({
        runtime,
        serverCommand: "crate serve",
        startImpl: makeLoginStartImpl({ destroyed: seams.destroyed }),
        codexLoginOk: seams.loginOk,
        ...(seams.failure ? { deviceLoginFailure: seams.failure } : {}),
        restartServerInBox: (async () => {
          seams.restarts?.push(LOGIN_BOX_ID);
          return {
            preview: { url: "https://preview.example", headers: {} },
            logs: async () => "",
            stop: async () => undefined,
          };
        }) as never,
      }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    return yield* body(service);
  }).pipe(Effect.scoped);

it.effect("T29: completeLogin waits while the owner decides, then a denial destroys the Box", () => {
  let denied = false;
  const destroyed: string[] = [];
  return withLoginService(
    {
      destroyed,
      loginOk: async () => false,
      failure: async () => (denied ? "denied" : undefined),
    },
    (service) =>
      Effect.gen(function* () {
        const result = yield* service.start({ ...REQUEST, harness: "codex" });
        if (result.kind !== "loginRequired") throw new Error("expected loginRequired");
        assert.strictEqual(
          (yield* service.completeLogin({ loginId: result.loginId })).kind,
          "loginPending",
        );
        assert.strictEqual((yield* service.list).boxes.length, 1);
        denied = true;
        const failed = yield* service.completeLogin({ loginId: result.loginId });
        assert.deepStrictEqual(failed, { kind: "loginFailed", reason: "denied" });
        assert.deepStrictEqual(destroyed, [LOGIN_BOX_ID]);
        assert.strictEqual((yield* service.list).boxes.length, 0);
        assert.strictEqual(
          (yield* service.completeLogin({ loginId: result.loginId })).kind,
          "notFound",
        );
      }),
  );
});

it.effect("T29: two overlapping completeLogin calls share one completion", () => {
  const destroyed: string[] = [];
  const restarts: string[] = [];
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  return withLoginService(
    {
      destroyed,
      restarts,
      loginOk: () => {
        entered.resolve();
        return gate.promise.then(() => true);
      },
    },
    (service) =>
      Effect.gen(function* () {
        const result = yield* service.start({ ...REQUEST, harness: "codex" });
        if (result.kind !== "loginRequired") throw new Error("expected loginRequired");
        const first = yield* Effect.forkChild(
          Effect.result(service.completeLogin({ loginId: result.loginId })),
        );
        // Wait until the first call is inside the login check: its single-flight entry is
        // registered before that point, so the second call must join it.
        yield* Effect.promise(() => entered.promise);
        const second = yield* Effect.forkChild(
          Effect.result(service.completeLogin({ loginId: result.loginId })),
        );
        yield* TestClock.adjust(50);
        gate.resolve();
        const firstResult = yield* Fiber.join(first);
        const secondResult = yield* Fiber.join(second);
        assert.strictEqual(firstResult._tag, "Success");
        assert.strictEqual(secondResult._tag, "Success");
        // One completion: one server restart, and nothing destroyed.
        assert.deepStrictEqual(restarts, [LOGIN_BOX_ID]);
        assert.deepStrictEqual(destroyed, []);
      }),
  );
});

it.effect("T29: an owner stop while the login waits answers stopped and destroys nothing twice", () => {
  const destroyed: string[] = [];
  return withLoginService({ destroyed, loginOk: async () => true }, (service) =>
    Effect.gen(function* () {
      const result = yield* service.start({ ...REQUEST, harness: "codex" });
      if (result.kind !== "loginRequired") throw new Error("expected loginRequired");
      const stopped = yield* service.stop({ sessionId: result.sessionId });
      assert.strictEqual(stopped.kind, "stopped");
      const failed = yield* service.completeLogin({ loginId: result.loginId });
      assert.deepStrictEqual(failed, { kind: "loginFailed", reason: "stopped" });
      // The stop destroyed the Box through the lifecycle; the failed completion cleans up
      // bookkeeping only and never touches the login Box's handle again.
      assert.deepStrictEqual(destroyed, []);
    }),
  );
});

it.effect("T29: an expired code destroys the Box", () =>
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
    const destroyed: string[] = [];
    const expiredStart = (async (deps: never, request: never) => {
      const base = await makeLoginStartImpl({ destroyed })(deps, request);
      if (base.kind !== "deviceLogin") return base;
      return { ...base, login: { ...base.login, expiresAt: Date.now() - 1_000 } };
    }) as typeof import("./CloudSessionStart.ts").startCloudSession;
    const layer = Layer.effect(
      CloudSessions.CloudSessions,
      CloudSessions.make({
        runtime,
        serverCommand: "crate serve",
        startImpl: expiredStart,
        codexLoginOk: async () => true,
        restartServerInBox: (async () => ({
          preview: { url: "https://preview.example", headers: {} },
          logs: async () => "",
          stop: async () => undefined,
        })) as never,
      }),
    ).pipe(
      Layer.provideMerge(CredentialStore.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "crate-cloudsessions-" })),
      Layer.provideMerge(platform()),
    );
    const context = yield* Layer.build(layer);
    const service = yield* CloudSessions.CloudSessions.pipe(Effect.provideContext(context));
    const result = yield* service.start({ ...REQUEST, harness: "codex" });
    if (result.kind !== "loginRequired") throw new Error("expected loginRequired");
    assert.deepStrictEqual(yield* service.completeLogin({ loginId: result.loginId }), {
      kind: "loginFailed",
      reason: "expired",
    });
    assert.deepStrictEqual(destroyed, [LOGIN_BOX_ID]);
    assert.strictEqual((yield* service.list).boxes.length, 0);
  }).pipe(Effect.scoped),
);
