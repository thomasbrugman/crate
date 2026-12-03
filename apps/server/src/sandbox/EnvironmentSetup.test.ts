// @effect-diagnostics nodeBuiltinImport:off
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { setupEnvironment, type EnvironmentSetupInput } from "./EnvironmentSetup.ts";
import type { CrateBox, CrateSandboxProvider } from "./SandboxProvider.ts";
import { SnapshotRegistry, type SnapshotKeyParts } from "./SnapshotRegistry.ts";

const dirs: string[] = [];
async function registryIn() {
  const dir = await mkdtemp(join(tmpdir(), "crate-envsetup-"));
  dirs.push(dir);
  return new SnapshotRegistry(join(dir, "snapshots.json"));
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const TOKEN = "ghp_secret_token_value_123";

const keyParts: SnapshotKeyParts = {
  provider: "fake",
  hostUser: "thomas",
  repo: "acme/app",
  branch: "main",
  commitSha: "0123456789abcdef0123456789abcdef01234567",
  lockfileHashes: { "pnpm-lock.yaml": "lockhash" },
  setupScriptHash: "scripthash",
  crateBuild: "0.0.0-test",
};

function recordingProvider(opts: { failScan?: boolean; failClone?: boolean } = {}) {
  const log: string[] = [];
  const files: Array<{ path: string; contents: string }> = [];
  const state = { destroyed: 0 };
  const makeBox = (tag: string): CrateBox => ({
    start: async () => {
      throw new Error("the crate server must never start in a setup box");
    },
    preview: async () => ({ url: "", headers: {} }),
    run: async (command) => {
      log.push(`${tag}:run:${command}`);
      if (opts.failClone && command.includes("git clone")) {
        return { ok: false, stdout: "", stderr: "clone denied" };
      }
      if (opts.failScan && command.includes("crate-scan.sh")) {
        return { ok: false, stdout: "", stderr: "secret material found" };
      }
      return { ok: true, stdout: "", stderr: "" };
    },
    writeFile: async (path, contents) => {
      files.push({ path, contents });
      log.push(`${tag}:write:${path}`);
    },
    readFile: async () => "",
    snapshot: async (name) => {
      log.push(`${tag}:snapshot:${name}`);
      return `${tag}-snap-id`;
    },
    destroy: async () => {
      state.destroyed++;
      log.push(`${tag}:destroy`);
    },
  });
  const provider: CrateSandboxProvider = {
    name: "fake",
    create: async (options) => {
      log.push(`create:${JSON.stringify(options ?? null)}`);
      return makeBox("clone");
    },
    fromSnapshot: async (id) => {
      log.push(`fromSnapshot:${id}`);
      return makeBox("build");
    },
  };
  return { provider, log, files, state };
}

function inputFor(
  provider: CrateSandboxProvider,
  registry: SnapshotRegistry,
  overrides: Partial<EnvironmentSetupInput> = {},
): EnvironmentSetupInput {
  return {
    provider,
    registry,
    keyParts,
    cloneUrl: "https://github.com/acme/app.git",
    gitToken: TOKEN,
    install: ["pnpm install --frozen-lockfile", "pnpm build:server"],
    setupScript: "pnpm setup:project",
    ...overrides,
  };
}

describe("setupEnvironment", () => {
  it("builds a snapshot in two boxes and registers the final one", async () => {
    const { provider, log, files, state } = recordingProvider();
    const registry = await registryIn();
    const result = await setupEnvironment(inputFor(provider, registry));

    expect(result.reused).toBe(false);
    expect(result.snapshotId).toBe("build-snap-id");
    expect(await registry.get(result.key)).toMatchObject({ snapshotId: "build-snap-id" });

    // The token is the clone box's only secret and appears nowhere else: not in a command,
    // not in a written file, not in the build box at all.
    expect(log[0]).toBe(`create:${JSON.stringify({ secrets: { GITHUB_TOKEN: TOKEN } })}`);
    const everything = log.join("\n") + files.map((file) => file.contents).join("\n");
    const tokenOccurrences = everything.split(TOKEN).length - 1;
    expect(tokenOccurrences).toBe(1); // only the create line above

    // Order: askpass before clone, checkout in the clone box, scan before its snapshot,
    // build box from the clone snapshot, install and setup script there, never a server start.
    const cloneRun = log.findIndex((line) => line.includes("git clone"));
    expect(log[cloneRun - 2]).toBe("clone:write:/tmp/crate-git-askpass.sh");
    expect(log[cloneRun - 1]).toBe("clone:run:chmod 700 /tmp/crate-git-askpass.sh");
    expect(log[cloneRun]).toContain("GIT_ASKPASS=/tmp/crate-git-askpass.sh");
    expect(log.some((line) => line === `clone:run:git -C /workspace/repo checkout ${keyParts.commitSha}`)).toBe(true);
    const scan = log.findIndex((line) => line.includes("crate-scan.sh") && line.startsWith("clone:run:sh"));
    const cloneSnap = log.findIndex((line) => line.startsWith("clone:snapshot:"));
    expect(scan).toBeGreaterThan(-1);
    expect(scan).toBeLessThan(cloneSnap);
    expect(log).toContain("fromSnapshot:clone-snap-id");
    expect(log).toContain("build:run:cd /workspace/repo && pnpm install --frozen-lockfile");
    expect(log).toContain("build:run:cd /workspace/repo && pnpm setup:project");
    expect(log.some((line) => line.startsWith("build:snapshot:"))).toBe(true);
    expect(state.destroyed).toBe(2);
  });

  it("reuses the registered snapshot for a known key without creating a box", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const first = await setupEnvironment(inputFor(provider, registry));
    log.length = 0;
    const second = await setupEnvironment(inputFor(provider, registry));
    expect(second.reused).toBe(true);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(log).toEqual([]);
  });

  it("refuses the snapshot when the scan finds secret material", async () => {
    const { provider, log, state } = recordingProvider({ failScan: true });
    const registry = await registryIn();
    await expect(setupEnvironment(inputFor(provider, registry))).rejects.toThrow(
      /snapshot refused/,
    );
    expect(log.some((line) => line.startsWith("clone:snapshot:"))).toBe(false);
    expect(log.some((line) => line.startsWith("fromSnapshot:"))).toBe(false);
    expect(state.destroyed).toBe(1);
  });

  it("destroys the clone box and touches no registry entry when the clone fails", async () => {
    const { provider, log, state } = recordingProvider({ failClone: true });
    const registry = await registryIn();
    await expect(setupEnvironment(inputFor(provider, registry))).rejects.toThrow(/git clone/);
    expect(state.destroyed).toBe(1);
    expect(log.some((line) => line.includes(":snapshot:"))).toBe(false);
  });

  it("clones a public repo without a token, askpass or scan", async () => {
    const { provider, log, files } = recordingProvider();
    const registry = await registryIn();
    const { gitToken: _omit, ...rest } = inputFor(provider, registry);
    const result = await setupEnvironment(rest);
    expect(result.reused).toBe(false);
    expect(log[0]).toBe("create:null");
    expect(files.some((file) => file.path.includes("askpass"))).toBe(false);
    expect(log.some((line) => line.includes("run:sh /tmp/crate-scan.sh"))).toBe(false);
    expect(log.some((line) => line.includes("GIT_ASKPASS="))).toBe(false);
  });

  it("rejects unsafe clone URLs and commit SHAs before creating a box", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await expect(
      setupEnvironment(inputFor(provider, registry, { cloneUrl: "https://github.com/x/y.git; rm -rf /" })),
    ).rejects.toThrow(/cloneUrl/);
    await expect(
      setupEnvironment(
        inputFor(provider, registry, { keyParts: { ...keyParts, commitSha: "main; echo pwn" } }),
      ),
    ).rejects.toThrow(/commitSha/);
    expect(log).toEqual([]);
  });
});
