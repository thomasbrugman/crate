// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { computeSetupKey } from "./EnvironmentSetup.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { SERVER_GIT_ENV, startSession, type SessionStartInput, type SessionStartResult } from "./SessionStart.ts";
import type { BoxEnvironment } from "./BoxEnvironment.ts";
import { SnapshotJournal } from "./SnapshotJournal.ts";
import { SnapshotRegistry, type SnapshotKeyParts } from "./SnapshotRegistry.ts";

/** startSession without deferServerStart always starts the server and returns the environment. */
const environmentOf = (result: SessionStartResult): BoxEnvironment => {
  if (result.environment === undefined) throw new Error("expected a started environment");
  return result.environment;
};

const dirs: string[] = [];
async function registryIn() {
  const dir = await mkdtemp(join(tmpdir(), "crate-sessionstart-"));
  dirs.push(dir);
  return new SnapshotRegistry(join(dir, "snapshots.json"));
}
async function journalIn() {
  const dir = await mkdtemp(join(tmpdir(), "crate-sessionstart-journal-"));
  dirs.push(dir);
  return new SnapshotJournal(join(dir, "snapshots.journal.json"));
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const TOKEN = "ghp_secret_token_value_123";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const LOCK_CONTENTS = "lockfile-contents-v1";
const T3JSON_CONTENTS = JSON.stringify({
  scripts: [
    { name: "Dev", command: "vp run dev" },
    { name: "Setup Worktree", command: "pnpm setup:project", runOnWorktreeCreate: true },
  ],
});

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

function recordingProvider(
  opts: {
    lockContents?: string;
    t3JsonContents?: string;
    extraLockfile?: boolean;
    failStart?: boolean;
    hasSnapshots?: boolean;
    failFirstRestore?: boolean;
  } = {},
) {
  const log: string[] = [];
  const files: Array<{ path: string; contents: string }> = [];
  const state = { destroyed: 0, started: 0, restores: 0 };
  const makeBox = (): CrateBox => ({
    start: async (command, options) => {
      state.started++;
      log.push(`start:${command}`);
      log.push(`startenv:${JSON.stringify(options?.env ?? {})}`);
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
    preview: async () => ({
      url: "https://preview.example",
      headers: { authorization: "Bearer x" },
    }),
    run: async (command) => {
      log.push(`run:${command}`);
      if (command.includes("ls-files")) {
        const extra = opts.extraLockfile ? "packages/new/package-lock.json\n" : "";
        return { ok: true, stdout: `pnpm-lock.yaml\nsrc/index.ts\n${extra}`, stderr: "" };
      }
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
        return opts.t3JsonContents ?? T3JSON_CONTENTS;
      }
      throw new Error(`no such file: ${path}`);
    },
    snapshot: async () => "snap-new",
    paused: false,
    pause: async () => undefined,
    resume: async () => undefined,
    destroy: async () => {
      state.destroyed++;
      log.push("destroy");
    },
  });
  const provider: CrateSandboxProvider = {
    name: "fake",
    create: async () => makeBox(),
    fromSnapshot: async (id, options) => {
      state.restores++;
      log.push(`fromSnapshot:${id}:${JSON.stringify(options ?? null)}`);
      if (opts.failFirstRestore && state.restores === 1) {
        throw new Error("snapshot not found");
      }
      return makeBox();
    },
    hasSnapshot: async () => {
      log.push("hasSnapshot");
      return opts.hasSnapshots ?? true;
    },
    deleteSnapshot: async () => undefined,
  };
  return { provider, log, files, state };
}

const SETUP_SCRIPT = "pnpm setup:project";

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

async function registered(registry: SnapshotRegistry): Promise<void> {
  await registry.set(computeSetupKey(keyParts, SETUP_SCRIPT), {
    snapshotId: "snap-1",
    createdAt: 1,
  });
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
    expect(log.some((line) => line.includes("fromSnapshot:snap-1:"))).toBe(true);
    expect(state.started).toBe(1);
    expect(environmentOf(result).preview.url).toBe("https://preview.example");
    // Fast path: no install, no setup script.
    expect(log.some((line) => line.includes("pnpm install"))).toBe(false);
    expect(result.timings.slowPathMs).toBeUndefined();
    await environmentOf(result).stop();
    expect(state.destroyed).toBe(1);
  });

  it("builds the snapshot through the caller when the registry has no entry", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const result = await startSession(inputFor(provider, registry));
    expect(result.builtSnapshot).toBe(true);
    expect(result.snapshotId).toBe("built-snap");
    expect(log.some((line) => line.includes("fromSnapshot:built-snap:"))).toBe(true);
  });

  it("drops a registry entry the provider no longer holds and rebuilds", async () => {
    const { provider, log } = recordingProvider({ hasSnapshots: false });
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
    expect(built).toBe(1);
    expect(result.builtSnapshot).toBe(true);
    expect(result.snapshotId).toBe("built-snap");
    expect(await registry.get(computeSetupKey(keyParts, SETUP_SCRIPT))).toBeUndefined();
    expect(log.some((line) => line.includes("fromSnapshot:snap-1"))).toBe(false);
  });

  it("rebuilds once and retries when the restore fails on a dead snapshot", async () => {
    const { provider, state } = recordingProvider({ failFirstRestore: true });
    const registry = await registryIn();
    await registered(registry);
    const result = await startSession(inputFor(provider, registry));
    expect(state.restores).toBe(2);
    expect(result.builtSnapshot).toBe(true);
    expect(result.snapshotId).toBe("built-snap");
    expect(environmentOf(result).preview.url).toBe("https://preview.example");
  });

  it("signs Codex in with the OpenAI key from the Box env before the server starts, never in argv", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    const secrets = { OPENAI_API_KEY: "sk-openai-test-456" };
    await startSession(inputFor(provider, registry, { secrets }));
    const login = log.findIndex((line) => line.includes("codex login --with-api-key"));
    expect(log[login]).toBe("run:printenv OPENAI_API_KEY | codex login --with-api-key");
    expect(login).toBeGreaterThan(-1);
    expect(login).toBeLessThan(log.findIndex((line) => line.startsWith("start:")));
    expect(log.filter((line) => !line.startsWith("fromSnapshot:")).join("\n")).not.toContain(
      "sk-openai-test-456",
    );
  });

  it("does not run a Codex login for an Anthropic-only session", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry));
    expect(log.some((line) => line.includes("codex login"))).toBe(false);
  });

  it("hands the session secrets to fromSnapshot as SDK secrets", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry));
    const create = log.find((line) => line.startsWith("fromSnapshot:"));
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

  it("gives the crate server's own git processes the same pinned helper through env, with no secret in it", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry));
    const line = log.find((entry) => entry.startsWith("startenv:"))!;
    const env = JSON.parse(line.slice("startenv:".length)) as Record<string, string>;
    expect(env).toMatchObject(SERVER_GIT_ENV);
    expect(env.GIT_CONFIG_VALUE_1).toBe("!/tmp/crate-git-credential.sh");
    expect(line).not.toContain(TOKEN);
    expect(line).not.toContain("sk-test-secret-value-123");
  });

  it("adds no git env to the server without a GITHUB_TOKEN secret", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registered(registry);
    await startSession(
      inputFor(provider, registry, { secrets: { ANTHROPIC_API_KEY: "sk-test-secret-value-123" } }),
    );
    expect(log.find((entry) => entry.startsWith("startenv:"))).toBe(`startenv:{"PORT":"3773"}`);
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
    const rejects = async (input: SessionStartInput, pattern: RegExp) =>
      expect(startSession(input)).rejects.toThrow(pattern);
    await rejects(inputFor(provider, registry, { branch: "main; rm -rf /" }), /branch/);
    await rejects(inputFor(provider, registry, { branch: "main..evil" }), /branch/);
    await rejects(inputFor(provider, registry, { branch: "main//evil" }), /branch/);
    await rejects(inputFor(provider, registry, { branch: "main.lock" }), /branch/);
    await rejects(inputFor(provider, registry, { branch: "feature" }), /match/);
    await rejects(inputFor(provider, registry, { commitSha: "abc123" }), /40-hex/);
    await rejects(
      inputFor(provider, registry, { keyParts: { ...keyParts, workdir: "/opt/../etc" } }),
      /workdir/,
    );
    await rejects(
      inputFor(provider, registry, { keyParts: { ...keyParts, workdir: "/tmp/$(id)" } }),
      /workdir/,
    );
    await rejects(
      inputFor(provider, registry, { secrets: { AWS_SECRET_ACCESS_KEY: "x" } }),
      /secrets/,
    );
    await rejects(inputFor(provider, registry, { secrets: { lowercase: "x" } }), /secrets/);
    expect(log).toEqual([]);
  });

  it("runs install and the checked-out t3.json setup script once when lockfiles drifted", async () => {
    const { provider, log } = recordingProvider({ lockContents: "lockfile-contents-v2" });
    const registry = await registryIn();
    await registered(registry);
    const result = await startSession(inputFor(provider, registry));
    expect(result.stale).toBe(true);
    expect(result.timings.slowPathMs).toBeDefined();
    expect(log.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(true);
    expect(log.some((line) => line.includes("pnpm setup:project"))).toBe(true);
  });

  it("runs the setup script from the branch's own t3.json, not the caller's string", async () => {
    const t3 = JSON.stringify({
      scripts: [{ name: "Setup", command: "make setup-from-branch", runOnWorktreeCreate: true }],
    });
    const { provider, log } = recordingProvider({
      lockContents: "lockfile-contents-v2",
      t3JsonContents: t3,
    });
    const registry = await registryIn();
    await registered(registry);
    await startSession(inputFor(provider, registry));
    expect(log.some((line) => line.includes("make setup-from-branch"))).toBe(true);
    expect(log.some((line) => line.includes("pnpm setup:project"))).toBe(false);
  });

  it("treats a lockfile added on the branch as stale", async () => {
    const { provider, log } = recordingProvider({ extraLockfile: true });
    const registry = await registryIn();
    await registered(registry);
    const result = await startSession(inputFor(provider, registry));
    expect(result.stale).toBe(true);
    expect(log.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(true);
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

describe("T6 per-branch fallback and stale report", () => {
  const group = {
    repo: "acme/app",
    branch: "main",
    provider: "fake",
    providerAccount: "acct-1",
  };

  it("on an exact-key miss, starts from the branch's latest ready snapshot", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    // Only a branch pointer exists: no entry under the exact key.
    await registry.set("other-key", {
      snapshotId: "branch-snap",
      createdAt: 1,
      group,
    });
    let built = 0;
    const result = await startSession(
      inputFor(provider, registry, {
        buildSnapshot: async () => {
          built++;
          return { snapshotId: "built-snap" };
        },
      }),
    );
    expect(result.snapshotId).toBe("branch-snap");
    expect(result.builtSnapshot).toBe(false);
    expect(built).toBe(0);
    expect(log.some((line) => line.includes("fromSnapshot:branch-snap:"))).toBe(true);
    // A pre-T6 entry without stored hashes cannot prove freshness: slow path + stale.
    expect(result.stale).toBe(true);
    await environmentOf(result).stop();
  });

  it("builds when neither the exact key nor the branch pointer has a usable snapshot", async () => {
    const { provider } = recordingProvider({ hasSnapshots: false });
    const registry = await registryIn();
    await registry.set("other-key", { snapshotId: "branch-snap", createdAt: 1, group });
    const result = await startSession(inputFor(provider, registry));
    expect(result.snapshotId).toBe("built-snap");
    expect(result.builtSnapshot).toBe(true);
    await environmentOf(result).stop();
  });

  it("reports stale through onStale (fire-and-forget) and never through a throw", async () => {
    const { provider } = recordingProvider({ lockContents: "changed-lockfile" });
    const registry = await registryIn();
    let staleCalls = 0;
    const result = await startSession(
      inputFor(provider, registry, {
        onStale: () => {
          staleCalls++;
          throw new Error("consumer bug");
        },
      }),
    );
    expect(result.stale).toBe(true);
    expect(staleCalls).toBe(1);
    await environmentOf(result).stop();
  });

  it("the fallback compares against the snapshot's stored hashes, so drifted deps go slow", async () => {
    // The box holds the HEAD's lockfile (matching keyParts), but the pointer's snapshot
    // was built at an older commit with a different lockfile: its installed dependencies
    // are the older commit's. Comparing against the head's key parts would wrongly pass.
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registry.set("other-key", {
      snapshotId: "branch-snap",
      createdAt: 1,
      group,
      keyHashes: {
        lockfileHashes: { "pnpm-lock.yaml": "older-commit-lockfile-hash" },
        setupScriptHash: createHash("sha256").update(T3JSON_CONTENTS).digest("hex"),
      },
    });
    let staleCalls = 0;
    const result = await startSession(
      inputFor(provider, registry, {
        onStale: () => {
          staleCalls++;
        },
      }),
    );
    expect(result.snapshotId).toBe("branch-snap");
    expect(result.stale).toBe(true);
    expect(staleCalls).toBe(1);
    expect(log.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(true);
    expect(result.timings.slowPathMs).toBeDefined();
    await environmentOf(result).stop();
  });

  it("the fallback with matching stored hashes skips the slow path", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await registry.set("other-key", {
      snapshotId: "branch-snap",
      createdAt: 1,
      group,
      keyHashes: {
        lockfileHashes: keyParts.lockfileHashes,
        setupScriptHash: createHash("sha256").update(T3JSON_CONTENTS).digest("hex"),
      },
    });
    let staleCalls = 0;
    const result = await startSession(
      inputFor(provider, registry, {
        onStale: () => {
          staleCalls++;
        },
      }),
    );
    expect(result.snapshotId).toBe("branch-snap");
    expect(result.stale).toBe(false);
    expect(staleCalls).toBe(0);
    expect(result.timings.slowPathMs).toBeUndefined();
    expect(log.some((line) => line.includes("pnpm install --frozen-lockfile"))).toBe(false);
    await environmentOf(result).stop();
  });

  it("drops and journals a dead branch pointer instead of re-probing it at every start", async () => {
    const { provider } = recordingProvider({ hasSnapshots: false });
    const registry = await registryIn();
    const journal = await journalIn();
    const deadId = "00000000-0000-4000-8000-0000000000aa";
    await registry.set("other-key", { snapshotId: deadId, createdAt: 1, group });
    const result = await startSession(inputFor(provider, registry, { journal }));
    expect(result.snapshotId).toBe("built-snap");
    expect(result.builtSnapshot).toBe(true);
    // The pointer and its entry are gone, and the dead id is journaled delete-pending
    // (with the grace period) in case the probe lied.
    expect(await registry.resolveBranch("acme/app", "main")).toBeUndefined();
    expect(await registry.get("other-key")).toBeUndefined();
    const record = (await journal.all()).find((r) => r.id === deadId);
    expect(record?.state).toBe("delete-pending");
    expect(record?.deleteAfter).toBeGreaterThan(Date.now());
    await environmentOf(result).stop();
  });

  it("does not call onStale when the checkout matches the key", async () => {
    const { provider } = recordingProvider();
    const registry = await registryIn();
    let staleCalls = 0;
    const result = await startSession(
      inputFor(provider, registry, {
        onStale: () => {
          staleCalls++;
        },
      }),
    );
    expect(result.stale).toBe(false);
    expect(staleCalls).toBe(0);
    await environmentOf(result).stop();
  });
});
