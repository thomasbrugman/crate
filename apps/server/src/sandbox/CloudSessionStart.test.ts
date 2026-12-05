// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";

import type { GatewayBox } from "./BoxGateway.ts";
import { BoxLifecycle } from "./BoxLifecycle.ts";
import {
  BOX_CREDENTIAL_HEADER,
  deriveBoxCredential,
  startCloudSession,
  type CloudSessionStartDeps,
} from "./CloudSessionStart.ts";
import { DeviceLoginError } from "./BoxDeviceLogin.ts";
import { CredentialError } from "./CredentialStore.ts";
import { computeSetupKey } from "./EnvironmentSetup.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { BOX_CREDENTIAL_ENV, SERVER_GIT_ENV } from "./SessionStart.ts";
import { SnapshotRegistry, type SnapshotKeyParts } from "./SnapshotRegistry.ts";

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "crate-cloudstart-"));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const LOCK = "lockfile-contents-v1";
const T3JSON = JSON.stringify({ scripts: [] });
const SETUP_SCRIPT = "pnpm setup:project";
const KEY = "sk-ant-test-value-0123456789";
/** Fixed host key for the derived credential: the start must use exactly what the host derives. */
const HOST_KEY = new Uint8Array(32).fill(7);

const keyParts: SnapshotKeyParts = {
  provider: "fake",
  providerAccount: "acct-1",
  hostUser: "thomas",
  repo: "acme/app",
  branch: "main",
  commitSha: SHA,
  lockfileHashes: { "pnpm-lock.yaml": createHash("sha256").update(LOCK).digest("hex") },
  setupScriptHash: createHash("sha256").update(T3JSON).digest("hex"),
  crateBuild: "0.0.0-test",
  install: ["pnpm install --frozen-lockfile"],
  workdir: "/workspace/repo",
};

function fakeProvider(
  opts: {
    hasSnapshot?: boolean;
    boxId?: string | undefined;
    failRestore?: boolean;
    startLogs?: string;
  } = {},
) {
  const state = { created: [] as Array<Record<string, string> | undefined>, destroyed: 0 };
  const makeBox = (): CrateBox => ({
    ...(opts.boxId === undefined && "boxId" in opts ? {} : { id: opts.boxId ?? "box-1" }),
    start: async () => ({
      name: "crate-server",
      stop: async () => undefined,
      logs: async () => opts.startLogs ?? "",
    }),
    preview: async () => ({
      url: "https://preview.example",
      headers: { authorization: "Bearer p" },
    }),
    run: async (command) => {
      if (command.includes("ls-files")) return { ok: true, stdout: "pnpm-lock.yaml\n", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    },
    writeFile: async () => undefined,
    readFile: async (path) => {
      if (path.endsWith("pnpm-lock.yaml")) return LOCK;
      if (path.endsWith("t3.json")) return T3JSON;
      throw new Error("no such file");
    },
    snapshot: async () => "snap-new",
    paused: false,
    pause: async () => undefined,
    resume: async () => undefined,
    destroy: async () => {
      state.destroyed++;
    },
  });
  const provider: CrateSandboxProvider = {
    name: "fake",
    create: async () => makeBox(),
    fromSnapshot: async (_id, options) => {
      if (opts.failRestore) throw new Error("snapshot not found");
      state.created.push(options?.secrets);
      return makeBox();
    },
    hasSnapshot: async () => opts.hasSnapshot ?? true,
    deleteSnapshot: async () => undefined,
  };
  return { provider, state };
}

async function setup(
  opts: {
    withSnapshot?: boolean;
    hasSnapshot?: boolean;
    boxId?: string | undefined;
    failRestore?: boolean;
    startLogs?: string;
    overrides?: Partial<CloudSessionStartDeps>;
  } = {},
) {
  const dir = await tmp();
  const registry = new SnapshotRegistry(join(dir, "snapshots.json"));
  if (opts.withSnapshot ?? true) {
    await registry.set(computeSetupKey(keyParts, SETUP_SCRIPT), {
      snapshotId: "snap-1",
      createdAt: 1,
      group: { repo: "acme/app", branch: "main", provider: "fake", providerAccount: "acct-1" },
    });
  }
  const { provider, state } = fakeProvider({
    ...(opts.hasSnapshot !== undefined ? { hasSnapshot: opts.hasSnapshot } : {}),
    ...(opts.failRestore ? { failRestore: true } : {}),
    ...("boxId" in opts ? { boxId: opts.boxId } : {}),
    ...(opts.startLogs !== undefined ? { startLogs: opts.startLogs } : {}),
  });
  const lifecycle = new BoxLifecycle({ provider, path: join(dir, "boxes.json") });
  const gateway = new Map<string, GatewayBox>();
  const asked: Array<{ provider: string; repo: string }> = [];
  const deps: CloudSessionStartDeps = {
    provider,
    registry,
    lifecycle,
    gateway: {
      add: (id, box) => void gateway.set(id, box),
      remove: (id) => void gateway.delete(id),
    },
    sessionSecrets: async ({ provider: name, repo }) => {
      asked.push({ provider: name, repo });
      return { ANTHROPIC_API_KEY: KEY, GITHUB_TOKEN: "ghp_token_value_0123456789" };
    },
    resolveKeyParts: async () => ({ keyParts, setupScript: SETUP_SCRIPT }),
    serverCommand: "crate serve",
    credentialFor: async (sessionId) => deriveBoxCredential(HOST_KEY, sessionId),
    newId: () => "abc123",
    now: () => 1_000,
    ...opts.overrides,
  };
  return { deps, state, lifecycle, gateway, asked };
}

const REQUEST = { repo: "acme/app", branch: "main", harness: "claudeAgent" };

describe("deriveBoxCredential", () => {
  it("is stable per session, differs across sessions and across host keys", () => {
    const otherKey = new Uint8Array(32).fill(8);
    const first = deriveBoxCredential(HOST_KEY, "cs_a");
    expect(deriveBoxCredential(HOST_KEY, "cs_a")).toBe(first);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(deriveBoxCredential(HOST_KEY, "cs_b")).not.toBe(first);
    expect(deriveBoxCredential(otherKey, "cs_a")).not.toBe(first);
  });
});

describe("startCloudSession", () => {
  it("starts a Box from the snapshot, records its id and registers it with the gateway", async () => {
    const { deps, state, lifecycle, gateway, asked } = await setup();
    const result = await startCloudSession(deps, REQUEST);
    expect(result).toEqual({
      kind: "started",
      sessionId: "cs_abc123",
      boxId: "box-1",
      startedAt: 1_000,
      workdir: "/workspace/repo",
    });
    expect(asked).toEqual([{ provider: "anthropic", repo: "acme/app" }]);
    const secrets = state.created[0] ?? {};
    expect(Object.keys(secrets).sort()).toEqual(
      ["ANTHROPIC_API_KEY", BOX_CREDENTIAL_ENV, "GITHUB_TOKEN"].sort(),
    );
    // T26c: the derived credential goes to both the Box environment and the gateway header.
    const credential = deriveBoxCredential(HOST_KEY, "cs_abc123");
    expect(secrets[BOX_CREDENTIAL_ENV]).toBe(credential);
    expect(secrets[BOX_CREDENTIAL_ENV]).toMatch(/^[0-9a-f]{64}$/);
    expect((await lifecycle.list()).map((r) => [r.sessionId, r.boxId, r.repo, r.branch])).toEqual([
      ["cs_abc123", "box-1", "acme/app", "main"],
    ]);
    // T26c: the record carries the restart spec the server was started with.
    expect((await lifecycle.list())[0]?.server).toEqual({
      command: "crate serve",
      cwd: "/workspace/repo",
      env: SERVER_GIT_ENV,
    });
    const entry = gateway.get("cs_abc123");
    expect(entry?.headers).toEqual({ [BOX_CREDENTIAL_HEADER]: credential });
    expect((await entry?.preview())?.url).toBe("https://preview.example");
    expect(state.destroyed).toBe(0);
  });

  it("uses the OpenAI key for Codex", async () => {
    const { deps, asked } = await setup();
    await startCloudSession(deps, { ...REQUEST, harness: "codex" });
    expect(asked[0]?.provider).toBe("openai");
  });

  it("T29: the chatgpt choice with no key starts the device login in a pending Box", async () => {
    const { deps, state, lifecycle, gateway, asked } = await setup({
      startLogs: "open https://auth.openai.com/codex/device and enter code ABCD-1234",
      overrides: {
        loginMethod: async () => "chatgpt",
        sessionSecrets: async (input) => {
          asked.push({ provider: input.provider, repo: input.repo });
          expect(input.providerOptional).toBe(true);
          return { GITHUB_TOKEN: "ghp_token_value_0123456789" };
        },
      },
    });
    const result = await startCloudSession(deps, { ...REQUEST, harness: "codex" });
    expect(result.kind).toBe("deviceLogin");
    if (result.kind !== "deviceLogin") throw new Error("unreachable");
    expect(result.sessionId).toBe("cs_abc123");
    expect(result.login.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(result.login.userCode).toBe("ABCD-1234");
    // The Box is recorded with the login flags; the server and the gateway wait.
    const [record] = await lifecycle.list();
    expect(record?.holdsLogin).toBe(true);
    expect(record?.loginPending).toBe(true);
    expect(record?.server).toBeUndefined();
    expect(gateway.size).toBe(0);
    expect(state.destroyed).toBe(0);
    // No API key reached the Box: the repo token and the Box credential only.
    const secrets = state.created[0] ?? {};
    expect(Object.keys(secrets).sort()).toEqual([BOX_CREDENTIAL_ENV, "GITHUB_TOKEN"].sort());
    expect(result.server.command).toBe("crate serve");
  });

  it("T29: a saved API key wins over the chatgpt choice", async () => {
    const { deps, lifecycle } = await setup({
      overrides: {
        loginMethod: async () => "chatgpt",
        sessionSecrets: async () => ({
          OPENAI_API_KEY: "sk-openai-test-value-0123456789",
          GITHUB_TOKEN: "ghp_token_value_0123456789",
        }),
      },
    });
    const result = await startCloudSession(deps, { ...REQUEST, harness: "codex" });
    expect(result.kind).toBe("started");
    const [record] = await lifecycle.list();
    expect(record?.holdsLogin).toBeUndefined();
    expect(record?.loginPending).toBeUndefined();
  });

  it("T29: the chatgpt choice changes nothing for Claude", async () => {
    const { deps, asked, lifecycle } = await setup({
      overrides: { loginMethod: async () => "chatgpt" },
    });
    const result = await startCloudSession(deps, REQUEST);
    expect(result.kind).toBe("started");
    expect(asked[0]?.provider).toBe("anthropic");
    const [record] = await lifecycle.list();
    expect(record?.holdsLogin).toBeUndefined();
  });

  it("T29: a disabled device code destroys the Box and answers loginUnavailable", async () => {
    const { deps, state, lifecycle } = await setup({
      startLogs: "Error: device code sign-in is disabled for this account",
      overrides: {
        loginMethod: async () => "chatgpt",
        sessionSecrets: async () => ({ GITHUB_TOKEN: "ghp_token_value_0123456789" }),
      },
    });
    const result = await startCloudSession(deps, { ...REQUEST, harness: "codex" });
    expect(result).toEqual({ kind: "loginUnavailable", reason: "device-code-disabled" });
    expect(state.destroyed).toBe(1);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("T29: a begin failure destroys the Box and answers loginUnavailable failed", async () => {
    const { deps, state, lifecycle } = await setup({
      startLogs: "not a login prompt at all",
      overrides: {
        loginMethod: async () => "chatgpt",
        sessionSecrets: async () => ({ GITHUB_TOKEN: "ghp_token_value_0123456789" }),
        beginLogin: async () => {
          throw new DeviceLoginError("failed");
        },
      },
    });
    const result = await startCloudSession(deps, { ...REQUEST, harness: "codex" });
    expect(result).toEqual({ kind: "loginUnavailable", reason: "failed" });
    expect(state.destroyed).toBe(1);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("refuses a harness that cannot run in a Box before touching anything", async () => {
    const { deps, asked, state } = await setup();
    expect(await startCloudSession(deps, { ...REQUEST, harness: "pi" })).toEqual({
      kind: "harnessUnavailable",
      harness: "pi",
    });
    expect(asked).toEqual([]);
    expect(state.created).toEqual([]);
  });

  it("answers missingKey when the provider key is not saved, with no Box created", async () => {
    const { deps, state } = await setup({
      overrides: {
        sessionSecrets: async () => {
          throw new CredentialError({ reason: "missing", resource: "provider anthropic" });
        },
      },
    });
    expect(await startCloudSession(deps, REQUEST)).toEqual({
      kind: "missingKey",
      provider: "anthropic",
    });
    expect(state.created).toEqual([]);
  });

  it("passes other secret-store failures through", async () => {
    const { deps } = await setup({
      overrides: {
        sessionSecrets: async () => {
          throw new CredentialError({ reason: "storage", resource: "provider anthropic" });
        },
      },
    });
    await expect(startCloudSession(deps, REQUEST)).rejects.toMatchObject({ reason: "storage" });
  });

  it("answers noSnapshot when the repo has none, and never builds one", async () => {
    const { deps, state } = await setup({ withSnapshot: false });
    expect(await startCloudSession(deps, REQUEST)).toEqual({ kind: "noSnapshot" });
    expect(state.created).toEqual([]);
  });

  it("answers noSnapshot when the provider no longer holds the snapshot", async () => {
    const { deps, state } = await setup({ hasSnapshot: false });
    expect(await startCloudSession(deps, REQUEST)).toEqual({ kind: "noSnapshot" });
    expect(state.created).toEqual([]);
  });

  it("answers noSnapshot when the snapshot disappears during the start, and never builds one", async () => {
    const { deps, state, gateway } = await setup({ failRestore: true });
    expect(await startCloudSession(deps, REQUEST)).toEqual({ kind: "noSnapshot" });
    expect(state.created).toEqual([]);
    expect(gateway.size).toBe(0);
  });

  it("answers notConfigured when there is no server command", async () => {
    const { deps, state } = await setup({ overrides: { serverCommand: undefined } });
    expect(await startCloudSession(deps, REQUEST)).toEqual({
      kind: "notConfigured",
      reason: "server-command",
    });
    expect(state.created).toEqual([]);
  });

  it("rejects a repo that is not owner/name before any lookup", async () => {
    const { deps, asked } = await setup();
    await expect(startCloudSession(deps, { ...REQUEST, repo: "../etc" })).rejects.toThrow(
      "owner/name",
    );
    expect(asked).toEqual([]);
  });

  it("destroys the Box and registers nothing when the Box cannot be tracked", async () => {
    const { deps, state, gateway, lifecycle } = await setup({ boxId: undefined });
    await expect(startCloudSession(deps, REQUEST)).rejects.toThrow();
    expect(state.destroyed).toBeGreaterThanOrEqual(1);
    expect(gateway.size).toBe(0);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("destroys the Box and leaves no record when registering it fails", async () => {
    const { deps, state, gateway, lifecycle } = await setup();
    const failing = Object.create(lifecycle) as BoxLifecycle;
    failing.register = async () => {
      throw new Error("disk full");
    };
    await expect(startCloudSession({ ...deps, lifecycle: failing }, REQUEST)).rejects.toThrow(
      "disk full",
    );
    expect(state.destroyed).toBe(1);
    expect(gateway.size).toBe(0);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("destroys the Box and removes its record when the gateway entry cannot be added", async () => {
    const { deps, state, gateway, lifecycle } = await setup();
    const failing: CloudSessionStartDeps["gateway"] = {
      add: () => {
        throw new Error("registry broken");
      },
      remove: (id) => void gateway.delete(id),
    };
    await expect(startCloudSession({ ...deps, gateway: failing }, REQUEST)).rejects.toThrow(
      "registry broken",
    );
    expect(state.destroyed).toBeGreaterThanOrEqual(1);
    expect(await lifecycle.list()).toEqual([]);
    expect(gateway.size).toBe(0);
  });

  it("warns with the Box id, no secret, when the cleanup itself fails, and still rethrows the original error", async () => {
    const { deps, lifecycle } = await setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const failingLifecycle = Object.create(lifecycle) as BoxLifecycle;
      failingLifecycle.register = async () => {
        throw new Error("register failed");
      };
      const base = deps.provider;
      const provider: CrateSandboxProvider = {
        ...base,
        fromSnapshot: async (id, options) => {
          const box = await base.fromSnapshot(id, options);
          return {
            ...box,
            destroy: async () => {
              throw new Error(`provider said no, key ${KEY}`);
            },
          };
        },
      };
      await expect(
        startCloudSession({ ...deps, provider, lifecycle: failingLifecycle }, REQUEST),
      ).rejects.toThrow("register failed");
      const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toContain("box-1");
      expect(logged).not.toContain(KEY);
      expect(logged).not.toContain("provider said no");
    } finally {
      warn.mockRestore();
    }
  });
});
