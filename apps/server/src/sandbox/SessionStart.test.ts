// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { startSession, type SessionStartInput } from "./SessionStart.ts";
import { computeSetupKey } from "./EnvironmentSetup.ts";
import { SnapshotRegistry, type SnapshotKeyParts } from "./SnapshotRegistry.ts";

const dirs: string[] = [];
async function registryIn() {
  const dir = await mkdtemp(join(tmpdir(), "crate-sessionstart-"));
  dirs.push(dir);
  return new SnapshotRegistry(join(dir, "snapshots.json"));
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const TOKEN = "ghp_secret_token_value_123";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const LOCK_CONTENTS = "lockfile-contents-v1";
const T3JSON_CONTENTS = '{"setup":"pnpm setup:project"}';

const keyParts: SnapshotKeyParts = {
  provider: "fake",
  providerAccount: "acct-1",
  hostUser: "thomas",
  repo: "acme/app",
  branch: "main",
  commitSha: SHA,
  lockfileHashes: { "pnpm-lock.yaml": createHash("sha256").update(LOCK_CONTENTS).digest("hex") },
  setupScriptHash: createHash("sha256").update(T3JSON_CONTENTS).digest("hex"),
  crateBuild: "0.0.0-test",
  install: ["pnpm install --frozen-lockfile"],
  workdir: "/workspace/repo",
};

function recordingProvider(opts: { lockContents?: string; failStart?: boolean } = {}) {
  const log: string[] = [];
  const files: Array<{ path: string; contents: string }> = [];
  const state = { destroyed: 0, started: 0 };
  const makeBox = (): CrateBox => ({
    start: async (command, _options) => {
      state.started++;
      log.push(`start:${command}`);
      if (opts.failStart) {
        throw new Error("server did not become ready");
      }
      return {
        name: "crate-server",
        stop: async () => {
          log.push("proc:stop");
        },
        logs: async () => "server logs",
      };
    },
    preview: async () => ({ url: "https://preview.example", headers: { authorization: "Bearer x" } }),
    run: async (command) => {
      log.push(`run:${command}`);
      return { ok: true, stdout: "", stderr: "" };
    },
    writeFile: async (path, contents) => {
      files.push({ path, contents });
      log.push(`write:${path}`);
    },
    readFile: async (path) => {
      if (path.endsWith("pnpm-lock.yaml")) {
        return opts.lockContents ?? LOCK_CONTENTS;
      }
      if (path.endsWith("t3.json")) {
        return T3JSON_CONTENTS;
      }
      throw new Error(`no such file: ${path}`);
    },
    snapshot: async () => "snap-new",
    destroy: async () => {
      state.destroyed++;
      log.push("destroy");
    },
  });
  const provider: CrateSandboxProvider = {
    name: "fake",
    create: async () => makeBox(),
    fromSnapshot: async (id, options) => {
      log.push(`fromSnapshot:${id}:${JSON.stringify(options ?? null)}`);
      return makeBox();
    },
    hasSnapshot: async () => true,
    deleteSnapshot: async () => undefined,
  };
  return { provider, log, files, state };
}

function inputFor(
  provider: CrateSandboxProvider,
  registry: SnapshotRegistry,
  overrides: Partial<SessionStartInput> = {},
): SessionStartInput {
  return {
    provider,
    registry,
    keyParts,
    buildSnapshot: async () => ({ snapshotId: "built-snap" }),
    secrets: { ANTHROPIC_API_KEY: "sk-test-secret-value-123", GITHUB_TOKEN: TOKEN },
    branch: "main",
    serverCommand: "crate serve",
    setupScript: SETUP_SCRIPT,
    ...overrides,
  };
}

const SETUP_SCRIPT = "pnpm setup:project";

async function registered(registry: SnapshotRegistry): Promise<void> {
  await registry.set(computeSetupKey(keyParts, SETUP_SCRIPT), { snapshotId: "snap-1", createdAt: 1 });
}

describe("startSession", () => {
  it("starts from the registered snapshot without building", async () => {
    const { provider, log, state } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    let built = 0;
    const result = await startSession(
      inputFor(provider, registry, {
        buildSnapshot: async () => {
          built++;
          return { snapshotId: "built-snap" };
        },
      }),
    );
    expect(built).toBe(0);
    expect(result.snapshotId).toBe("snap-1");
    expect(result.builtSnapshot).toBe(false);
    expect(result.stale).toBe(false);
    expect(log[0]).toContain("fromSnapshot:snap-1:");
    expect(state.started).toBe(1);
    expect(result.environment.preview.url).toBe("https://preview.example");
    // Fast path: no install, no setup script.
    expect(log.some((line) => line.includes("pnpm install"))).toBe(false);
    expect(result.timings.slowPathMs).toBeUndefined();
    await result.environment.stop();
    expect(state.destroyed).toBe(1);
  });

  it("builds the snapshot through the caller when the registry has no entry", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const result = await startSession(inputFor(provider, registry));
    expect(result.builtSnapshot).toBe(true);
    expect(result.snapshotId).toBe("built-snap");
    expect(log[0]).toContain("fromSnapshot:built-snap:");
  });

  it("hands the session secrets to fromSnapshot as SDK secrets", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry));
    const create = log[0];
    expect(create).toContain(TOKEN);
    expect(create).toContain("sk-test-secret-value-123");
  });

  it("authenticates fetch and checkout through a github.com-pinned credential helper", async () => {
    const { provider, log, files } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry));
    const helper = files.find((file) => file.path === "/tmp/crate-git-credential.sh");
    expect(helper).toBeDefined();
    const fetch = log.find((line) => line.includes(" fetch origin"));
    expect(fetch).toContain("-c credential.helper= ");
    expect(fetch).toContain("credential.https://github.com.helper=!/tmp/crate-git-credential.sh");
    expect(fetch).toContain("GIT_TERMINAL_PROMPT=0");
    // The token never appears in any git command.
    for (const line of log.filter((entry) => entry.startsWith("run:"))) {
      expect(line).not.toContain(TOKEN);
    }
    const checkout = log.find((line) => line.includes(" checkout "));
    expect(checkout).toContain("checkout -B 'main' 'origin/main'");
  });

  it("uses no credential helper and no token flags without a GITHUB_TOKEN secret", async () => {
    const { provider, log, files } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(
      inputFor(provider, registry, { secrets: { ANTHROPIC_API_KEY: "sk-test-secret-value-123" } }),
    );
    expect(files.some((file) => file.path.includes("credential"))).toBe(false);
    const fetch = log.find((line) => line.includes(" fetch origin"));
    expect(fetch).toContain("-c credential.helper= ");
    expect(fetch).not.toContain("github.com.helper");
  });

  it("pins a 40-hex commit with a detached checkout", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry, { commitSha: SHA }));
    const checkout = log.find((line) => line.includes(" checkout "));
    expect(checkout).toContain(`checkout --detach '${SHA}'`);
  });

  it("rejects unsafe input before any box is created, without echoing it", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await expect(
      startSession(inputFor(provider, registry, { branch: "main; rm -rf /" })),
    ).rejects.toThrow(/branch/);
    await expect(
      startSession(inputFor(provider, registry, { commitSha: "abc123" })),
    ).rejects.toThrow(/40-hex/);
    await expect(
      startSession(
        inputFor(provider, registry, { keyParts: { ...keyParts, workdir: "/tmp/$(id)" } }),
      ),
    ).rejects.toThrow(/workdir/);
    expect(log).toEqual([]);
  });

  it("runs install and the setup script once when lockfiles drifted, and reports stale", async () => {
    const { provider, log } = recordingProvider({ lockContents: "lockfile-contents-v2" });
    const registry = await registryIn();
    await registered(registry);
    const result = await startSession(inputFor(provider, registry));
    expect(result.stale).toBe(true);
    expect(result.timings.slowPathMs).toBeDefined();
    expect(log.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(true);
    expect(log.some((line) => line.includes("pnpm setup:project"))).toBe(true);
  });

  it("treats a changed t3.json as stale too", async () => {
    const { provider } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    const result = await startSession(
      inputFor(provider, registry, {
        keyParts: { ...keyParts, setupScriptHash: "0".repeat(64) },
      }),
    );
    expect(result.stale).toBe(true);
  });

  it("destroys the box when the server never becomes ready", async () => {
    const { provider, state } = recordingProvider({ failStart: true });
    const registry = await registryIn();
    await registered(registry);
    await expect(startSession(inputFor(provider, registry))).rejects.toThrow(/ready/);
    expect(state.destroyed).toBe(1);
  });
});
