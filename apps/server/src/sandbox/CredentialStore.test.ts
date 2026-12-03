import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { startBoxEnvironment } from "./BoxEnvironment.ts";
import * as CredentialStore from "./CredentialStore.ts";
import type { ProviderKeyName } from "./CredentialStore.ts";
import type { CrateBox, CrateSandboxProvider, CrateStartOptions } from "./SandboxProvider.ts";

const platform = () => Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

/** A fresh store in its own temp directory, so tests never share state. */
const layerFresh = (prefix = "crate-credentials-test-") =>
  CredentialStore.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(platform()),
  );

const fresh = <A, E, R>(effect: Effect.Effect<A, E, R>, prefix?: string) =>
  effect.pipe(Effect.provide(layerFresh(prefix)));

const SECRET = "sk-test-secret-value-123";
const failureText = (exit: Exit.Exit<unknown, unknown>) => String(exit) + JSON.stringify(exit);

it.effect("stores keys and tokens, lists names only, and builds session secrets", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("anthropic", SECRET);
      yield* store.setRepoToken("acme/app", "ghp_repo_token_1");
      const names = yield* store.list();
      assert.deepStrictEqual(names, [
        { kind: "provider", name: "anthropic" },
        { kind: "repo", name: "acme/app" },
      ]);
      assert.isFalse(JSON.stringify(names).includes(SECRET));
      assert.deepStrictEqual(yield* store.sessionSecrets({ provider: "anthropic", repo: "acme/app" }), {
        ANTHROPIC_API_KEY: SECRET,
        GITHUB_TOKEN: "ghp_repo_token_1",
      });
      assert.deepStrictEqual(yield* store.sessionSecrets({ provider: "anthropic", repo: "acme/other" }), { ANTHROPIC_API_KEY: SECRET });
    }),
  ),
);

it.effect("a session gets only its own provider key, never another provider's", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("anthropic", "anthropic-key-1");
      yield* store.setProviderKey("openai", "openai-key-1");
      const secrets = yield* store.sessionSecrets({ provider: "anthropic" });
      assert.deepStrictEqual(secrets, { ANTHROPIC_API_KEY: "anthropic-key-1" });
      assert.isFalse(JSON.stringify(secrets).includes("openai-key-1"));
    }),
  ),
);

it.effect("fails with `missing` when the provider key is not saved", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      const exit = yield* Effect.exit(store.sessionSecrets({ provider: "openai" }));
      assert.isTrue(Exit.isFailure(exit));
      expect(String(exit)).toContain("No credential saved");
    }),
  ),
);

it.effect("rejects bad repo names, unknown providers and empty values", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      for (const repo of ["../x", "a/b/c", "a b/c", "owner", "./x", "x/..", "a~b/c"]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setRepoToken(repo, "t"))));
      }
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setProviderKey("openai", "   "))));
      for (const bad of ["__proto__", "constructor", "gemini", ""]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setProviderKey(bad as ProviderKeyName, "k"))));
        assert.isTrue(Exit.isFailure(yield* Effect.exit(store.sessionSecrets({ provider: bad as ProviderKeyName }))));
      }
    }),
  ),
);

it.effect("repo names that look alike never collide, and case does not split a repo", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setRepoToken("a__b/c", "token-one");
      yield* store.setRepoToken("a/b__c", "token-two");
      yield* store.setProviderKey("anthropic", "k1");
      assert.strictEqual((yield* store.sessionSecrets({ provider: "anthropic", repo: "a__b/c" })).GITHUB_TOKEN, "token-one");
      assert.strictEqual((yield* store.sessionSecrets({ provider: "anthropic", repo: "a/b__c" })).GITHUB_TOKEN, "token-two");
      yield* store.setRepoToken("Acme/App", "token-mixed");
      assert.strictEqual((yield* store.sessionSecrets({ provider: "anthropic", repo: "acme/app" })).GITHUB_TOKEN, "token-mixed");
      yield* store.setRepoToken("ACME/APP", "token-upper");
      assert.strictEqual((yield* store.sessionSecrets({ provider: "anthropic", repo: "Acme/App" })).GITHUB_TOKEN, "token-upper");
      const repos = (yield* store.list()).filter((e) => e.kind === "repo").map((e) => e.name);
      assert.deepStrictEqual(repos, ["a__b/c", "a/b__c", "acme/app"]);
    }),
  ),
);

it.effect("trims stored values and rejects control characters", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("anthropic", `  ${SECRET}\n`);
      assert.strictEqual((yield* store.sessionSecrets({ provider: "anthropic" })).ANTHROPIC_API_KEY, SECRET);
      for (const bad of ["abc\ndef", "abc\u0000def", "abc\tdef", "abc\u007fdef"]) {
        const exit = yield* Effect.exit(store.setProviderKey("openai", bad));
        assert.isTrue(Exit.isFailure(exit));
        assert.isFalse(failureText(exit).includes("abc"));
      }
    }),
  ),
);

it.effect("errors never contain the value", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      const exits = [
        yield* Effect.exit(store.setRepoToken("bad name", SECRET)),
        yield* Effect.exit(store.setProviderKey("gemini" as ProviderKeyName, SECRET)),
        yield* Effect.exit(store.setProviderKey("openai", `${SECRET}\n${SECRET}`)),
      ];
      for (const exit of exits) {
        assert.isTrue(Exit.isFailure(exit));
        assert.isFalse(failureText(exit).includes(SECRET));
      }
    }),
  ),
);

it.effect("removes a credential and its list entry", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("openai", "sk-openai-1");
      yield* store.removeProviderKey("openai");
      assert.isFalse((yield* store.list()).some((e) => e.name === "openai"));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.sessionSecrets({ provider: "openai" }))));
    }),
  ),
);

it.effect("an unreadable index fails loudly and is not overwritten", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      const raw = yield* ServerSecretStore.ServerSecretStore;
      yield* store.setProviderKey("anthropic", "k1");
      const garbage = new TextEncoder().encode("{not json");
      yield* raw.set("crate-credential-index", garbage);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.list())));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setProviderKey("openai", "k2"))));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.removeProviderKey("anthropic"))));
      const after = yield* raw.get("crate-credential-index");
      assert.deepStrictEqual(Option.getOrNull(after), garbage);
      // Nothing was written or removed behind the failure.
      assert.strictEqual((yield* store.sessionSecrets({ provider: "anthropic" })).ANTHROPIC_API_KEY, "k1");
      assert.isTrue(Option.isNone(yield* raw.get("crate-provider-openai")));
      // A wrongly shaped but valid JSON index is also refused.
      yield* raw.set("crate-credential-index", new TextEncoder().encode(JSON.stringify([{ kind: "repo", name: "../evil" }])));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.list())));
    }),
  ),
);

it.effect("a stale index entry whose secret is gone is not listed", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      const raw = yield* ServerSecretStore.ServerSecretStore;
      yield* store.setProviderKey("anthropic", "k1");
      yield* raw.remove("crate-provider-anthropic");
      assert.deepStrictEqual(yield* store.list(), []);
    }),
  ),
);

it.effect("secrets directory is 0700 and files are 0600, also when the directory pre-existed as 0755", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.makeDirectory(config.secretsDir, { recursive: true });
    yield* fs.chmod(config.secretsDir, 0o755);
    yield* Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("anthropic", SECRET);
      yield* store.setRepoToken("acme/app", "tok");
    }).pipe(Effect.provide(CredentialStore.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))));
    const dirMode = (yield* fs.stat(config.secretsDir)).mode & 0o777;
    assert.strictEqual(dirMode, 0o700);
    const files = yield* fs.readDirectory(config.secretsDir);
    assert.isTrue(files.length >= 3);
    for (const file of files) {
      const mode = (yield* fs.stat(`${config.secretsDir}/${file}`)).mode & 0o777;
      assert.strictEqual(mode, 0o600, file);
    }
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "crate-credentials-perm-" }).pipe(
        Layer.provideMerge(platform()),
      ),
    ),
  ),
);

it.effect("session secrets reach the box as SDK secrets only, never env or the start command", () =>
  fresh(
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("anthropic", SECRET);
      const secrets = yield* store.sessionSecrets({ provider: "anthropic" });
      const started: Array<{ command: string; options?: CrateStartOptions }> = [];
      const created: unknown[] = [];
      const box: CrateBox = {
        async start(command, options) {
          started.push({ command, ...(options ? { options } : {}) });
          return { name: "crate-server", logs: async () => "", stop: async () => undefined };
        },
        preview: async (port) => ({ url: `https://box.example/${port}`, headers: {} }),
        run: async () => ({ ok: true, stdout: "", stderr: "" }),
        writeFile: async () => undefined,
        readFile: async () => "",
        snapshot: async (name) => `snap-${name}`,
        paused: false,
        pause: async () => undefined,
        resume: async () => undefined,
        destroy: async () => undefined,
      };
      const provider: CrateSandboxProvider = {
        name: "fake",
        create: async (options) => {
          created.push(options);
          return box;
        },
        fromSnapshot: async () => box,
        hasSnapshot: async () => true,
        deleteSnapshot: async () => undefined,
      };
      yield* Effect.promise(() => startBoxEnvironment({ provider, serverCommand: "crate serve", secrets }));
      assert.deepStrictEqual(created, [{ secrets: { ANTHROPIC_API_KEY: SECRET } }]);
      assert.isFalse(JSON.stringify(started).includes(SECRET));
    }),
  ),
);
