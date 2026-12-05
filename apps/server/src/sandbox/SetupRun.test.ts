// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it } from "vite-plus/test";

import { BoxLifecycle } from "./BoxLifecycle.ts";
import { makeMemoryProvider, type CrateBox } from "./SandboxProvider.ts";
import { runSetupForProject, SETUP_PROMPT } from "./SetupRun.ts";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * T25c: the setup run against a scripted fake Box. Asserts the secrets/size at creation, the
 * helper + clone shape (token never in argv), the agent command, the read-back, and that every
 * outcome destroys the Box and drops its lifecycle record.
 */

const T3 =
  '{"$schema":"x","scripts":[{"name":"Setup","command":"npm ci","runOnWorktreeCreate":true}]}';

interface FakeSpec {
  readonly failOn?: string;
  readonly hangOn?: string;
  readonly t3Json?: string;
  readonly previousT3Json?: string | undefined;
}

const fakeBox = (spec: FakeSpec) => {
  const calls: string[] = [];
  let destroyed = false;
  const box: CrateBox = {
    id: "box-setup-1",
    start: () => Promise.reject(new Error("not used")),
    preview: () => Promise.reject(new Error("not used")),
    run: (command) => {
      calls.push(command);
      if (spec.hangOn && command.includes(spec.hangOn)) return new Promise(() => {});
      if (spec.failOn && command.includes(spec.failOn)) {
        return Promise.resolve({ ok: false, stdout: "", stderr: "boom" });
      }
      if (command.includes("show HEAD:t3.json")) {
        return spec.previousT3Json === undefined
          ? Promise.resolve({ ok: false, stdout: "", stderr: "no such file" })
          : Promise.resolve({ ok: true, stdout: spec.previousT3Json, stderr: "" });
      }
      return Promise.resolve({ ok: true, stdout: "", stderr: "" });
    },
    writeFile: () => Promise.resolve(),
    readFile: (path) =>
      spec.t3Json === undefined
        ? Promise.reject(new Error(`missing ${path}`))
        : Promise.resolve(spec.t3Json),
    snapshot: () => Promise.reject(new Error("must never snapshot the agent box")),
    pause: () => Promise.reject(new Error("not used")),
    paused: false,
    resume: () => Promise.reject(new Error("not used")),
    destroy: () => {
      destroyed = true;
      return Promise.resolve();
    },
  };
  return { box, calls, isDestroyed: () => destroyed };
};

const fakeProvider = (box: CrateBox) => {
  const created: Array<{ secrets?: Record<string, string>; size?: string }> = [];
  const provider = makeMemoryProvider();
  return {
    created,
    provider: {
      ...provider,
      create: (options?: {
        secrets?: Record<string, string>;
        size?: "small" | "medium" | "large";
      }) => {
        created.push({
          ...(options?.secrets ? { secrets: options.secrets } : {}),
          ...(options?.size ? { size: options.size } : {}),
        });
        return Promise.resolve(box);
      },
      // The lifecycle destroys through connect; the fake Box answers for its own id only.
      connect: (id: string) =>
        id === "box-setup-1"
          ? Promise.resolve(box)
          : Promise.reject(new Error(`box not found: ${id}`)),
    },
  };
};

const makeLifecycle = async (provider: ReturnType<typeof makeMemoryProvider>) =>
  new BoxLifecycle({
    provider,
    path: join(await mkdtemp(join(tmpdir(), "crate-t25c-")), "boxes.json"),
  });

const secrets = { OPENAI_API_KEY: "sk-test-key", GITHUB_TOKEN: "ghp_test-token" };
const sessionSecrets = () => Promise.resolve(secrets);

const request = { repo: "acme/app", branch: "main", harness: "codex" };

describe("runSetupForProject", () => {
  it("answers harnessUnavailable before any Box exists", async () => {
    const { box } = fakeBox({});
    const { created, provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    const result = await runSetupForProject(
      { provider, lifecycle, sessionSecrets },
      { ...request, harness: "gemini" },
    );
    expect(result).toEqual({ kind: "harnessUnavailable", harness: "gemini" });
    expect(created).toEqual([]);
  });

  it("destroys the Box by handle when lifecycle.register throws after create", async () => {
    const { box, isDestroyed } = fakeBox({});
    const { created, provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    // Force the register step to fail (a Box without an id is refused by BoxLifecycle).
    const failure = await runSetupForProject(
      {
        provider,
        lifecycle: {
          ...lifecycle,
          register: () => Promise.reject(new Error("registry full")),
        } as unknown as typeof lifecycle,
        sessionSecrets,
      },
      request,
    ).then(
      () => "resolved",
      (error: Error) => error.message,
    );
    expect(failure).toBe("registry full");
    expect(created.length).toBe(1);
    expect(isDestroyed()).toBe(true);
  });

  it("answers missingKey when the provider key is not saved", async () => {
    const { box } = fakeBox({});
    const { created, provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    const missing = Object.assign(new Error("missing"), { reason: "missing" });
    const result = await runSetupForProject(
      { provider, lifecycle, sessionSecrets: () => Promise.reject(missing) },
      request,
    );
    expect(result).toEqual({ kind: "missingKey", provider: "openai" });
    expect(created).toEqual([]);
  });

  it("runs the prompt in a large Box with the keys as SDK secrets, token never in argv", async () => {
    const { box, calls, isDestroyed } = fakeBox({ t3Json: T3, previousT3Json: undefined });
    const { created, provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    const result = await runSetupForProject({ provider, lifecycle, sessionSecrets }, request);
    expect(result.kind).toBe("setup-complete");
    if (result.kind !== "setup-complete") throw new Error("unreachable");
    expect(result.t3Json).toBe(T3);
    expect(result.changed).toBe(true);
    expect(result.previousT3Json).toBeUndefined();

    expect(created.length).toBe(1);
    expect(created[0]?.size).toBe("large");
    expect(created[0]?.secrets).toEqual(secrets);

    const clone = calls.find((command) => command.includes("git clone"));
    expect(clone).toBeDefined();
    expect(clone).toContain("credential.https://github.com.helper");
    expect(clone).toContain("GIT_TERMINAL_PROMPT='0'");
    const agent = calls.find((command) => command.includes("codex exec"));
    expect(agent).toBeDefined();
    expect(agent).toContain("--sandbox workspace-write");
    expect(agent).toContain("timeout 1200");
    for (const command of calls) {
      expect(command).not.toContain("ghp_test-token");
      expect(command).not.toContain("sk-test-key");
    }
    // Codex logs in with the key on stdin before the run.
    const login = calls.find((command) => command.includes("codex login --with-api-key"));
    expect(login).toBeDefined();
    expect(calls.indexOf(login!)).toBeLessThan(calls.indexOf(agent!));

    expect(isDestroyed()).toBe(true);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("reports unchanged when the agent kept the head's t3.json", async () => {
    const { box } = fakeBox({ t3Json: T3, previousT3Json: T3 });
    const { provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    const result = await runSetupForProject({ provider, lifecycle, sessionSecrets }, request);
    expect(result.kind).toBe("setup-complete");
    if (result.kind !== "setup-complete") throw new Error("unreachable");
    expect(result.changed).toBe(false);
    expect(result.previousT3Json).toBe(T3);
  });

  it("destroys the Box and drops the record when the agent run fails", async () => {
    const { box, isDestroyed } = fakeBox({ failOn: "codex exec", t3Json: T3 });
    const { provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    await expect(
      runSetupForProject({ provider, lifecycle, sessionSecrets }, request),
    ).rejects.toThrow("setup agent run failed");
    expect(isDestroyed()).toBe(true);
    expect(await lifecycle.list()).toEqual([]);
  });

  it("destroys the Box when the agent hangs past the wall-clock cap", async () => {
    const { box, isDestroyed } = fakeBox({ hangOn: "codex exec", t3Json: T3 });
    const { provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    await expect(
      runSetupForProject({ provider, lifecycle, sessionSecrets, runTimeoutMs: 30 }, request),
    ).rejects.toThrow("setup agent run failed");
    expect(isDestroyed()).toBe(true);
  });

  it("fails when the agent wrote no Setup script, and still destroys the Box", async () => {
    const { box, isDestroyed } = fakeBox({ t3Json: '{"scripts":[]}' });
    const { provider } = fakeProvider(box);
    const lifecycle = await makeLifecycle(provider);
    await expect(
      runSetupForProject({ provider, lifecycle, sessionSecrets }, request),
    ).rejects.toThrow("did not write a Setup script");
    expect(isDestroyed()).toBe(true);
  });

  it("the prompt is fixed and mentions t3.json and no commit", () => {
    expect(SETUP_PROMPT).toContain("t3.json");
    expect(SETUP_PROMPT).toContain("runOnWorktreeCreate");
    expect(SETUP_PROMPT).toContain("Do not commit");
  });
});
