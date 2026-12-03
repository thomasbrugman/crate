import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { startBoxEnvironment } from "./BoxEnvironment.ts";
import * as CredentialStore from "./CredentialStore.ts";
import type { CrateBox, CrateSandboxProvider, CrateStartOptions } from "./SandboxProvider.ts";

const layerTest = () =>
  CredentialStore.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "crate-credentials-test-" })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const SECRET = "sk-test-secret-value-123";

it.layer(layerTest())("CredentialStore", (it) => {
  it.effect("stores keys and tokens, lists names only, and builds session secrets", () =>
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
      const secrets = yield* store.sessionSecrets({ provider: "anthropic", repo: "acme/app" });
      assert.deepStrictEqual(secrets, { ANTHROPIC_API_KEY: SECRET, GITHUB_TOKEN: "ghp_repo_token_1" });
      const noRepoToken = yield* store.sessionSecrets({ provider: "anthropic", repo: "acme/other" });
      assert.deepStrictEqual(noRepoToken, { ANTHROPIC_API_KEY: SECRET });
    }),
  );

  it.effect("fails with `missing` when the provider key is not saved,", () =>
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      const exit = yield* Effect.exit(store.sessionSecrets({ provider: "openai" }));
      assert.isTrue(Exit.isFailure(exit));
      expect(String(exit)).toContain("No credential saved");
    }),
  );

  it.effect("rejects bad repo names and empty values", () =>
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      for (const repo of ["../x", "a/b/c", "a b/c", "owner", "./x", "x/.."]) {
        assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setRepoToken(repo, "t"))));
      }
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setProviderKey("openai", "   "))));
    }),
  );

  it.effect("removes a credential and its list entry", () =>
    Effect.gen(function* () {
      const store = yield* CredentialStore.CredentialStore;
      yield* store.setProviderKey("openai", "sk-openai-1");
      yield* store.removeProviderKey("openai");
      assert.isFalse((yield* store.list()).some((e) => e.name === "openai"));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.sessionSecrets({ provider: "openai" }))));
    }),
  );

  it.effect("session secrets reach the box as SDK secrets only, never env or the start command", () =>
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
        destroy: async () => undefined,
      };
      const provider: CrateSandboxProvider = {
        name: "fake",
        create: async (options) => {
          created.push(options);
          return box;
        },
      };
      yield* Effect.promise(() => startBoxEnvironment({ provider, serverCommand: "crate serve", secrets }));
      assert.deepStrictEqual(created, [{ secrets: { ANTHROPIC_API_KEY: SECRET } }]);
      assert.isFalse(JSON.stringify(started).includes(SECRET));
    }),
  );
});
