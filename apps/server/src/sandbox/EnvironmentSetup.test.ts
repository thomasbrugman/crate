// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import {
  MAX_DELETE_ATTEMPTS,
  computeSetupKey,
  setupEnvironment,
  sweepSnapshots,
  type EnvironmentSetupInput,
} from "./EnvironmentSetup.ts";
import { SnapshotJournal, type JournalState } from "./SnapshotJournal.ts";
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
const SHA = "0123456789abcdef0123456789abcdef01234567";

const keyParts: SnapshotKeyParts = {
  provider: "fake",
  providerAccount: "acct-1",
  hostUser: "thomas",
  repo: "acme/app",
  branch: "main",
  commitSha: SHA,
  lockfileHashes: { "pnpm-lock.yaml": "lockhash" },
  setupScriptHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  crateBuild: "0.0.0-test",
  install: ["pnpm install --frozen-lockfile", "pnpm build:server"],
  workdir: "/workspace/repo",
};

function recordingProvider(
  opts: { failScan?: boolean; failClone?: boolean; hasSnapshots?: boolean } = {},
) {
  const log: string[] = [];
  const files: Array<{ path: string; contents: string }> = [];
  const state = { destroyed: 0, created: 0 };
  const makeBox = (tag: string): CrateBox => ({
    start: async () => {
      throw new Error("the crate server must never start in a setup box");
    },
    preview: async () => ({ url: "", headers: {} }),
    run: async (command) => {
      log.push(`${tag}:run:${command}`);
      if (opts.failClone && command.includes("git ") && command.includes(" clone ")) {
        return { ok: false, stdout: "", stderr: "clone denied" };
      }
      if (opts.failScan && command.includes("sh /tmp/crate-scan.sh")) {
        return { ok: false, stdout: "", stderr: "secret material found" };
      }
      if (command.includes("sha256sum") && command.includes("pnpm-lock.yaml")) {
        return { ok: true, stdout: "lockhash  pnpm-lock.yaml\n", stderr: "" };
      }
      if (command.includes("sha256sum") && command.includes("t3.json")) {
        // When an overlay was written, the hash is of the OVERLAY content (as on disk).
        const overlay = files.find((file) => file.path === "/workspace/repo/t3.json");
        const hash = overlay
          ? createHash("sha256").update(overlay.contents, "utf8").digest("hex")
          : "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        return { ok: true, stdout: `${hash}  /workspace/repo/t3.json\n`, stderr: "" };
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
    paused: false,
    pause: async () => undefined,
    resume: async () => undefined,
    destroy: async () => {
      state.destroyed++;
      log.push(`${tag}:destroy`);
    },
  });
  const provider: CrateSandboxProvider = {
    name: "fake",
    create: async (options) => {
      state.created++;
      log.push(`create:${JSON.stringify(options ?? null)}`);
      return makeBox("clone");
    },
    fromSnapshot: async (id) => {
      log.push(`fromSnapshot:${id}`);
      return makeBox("build");
    },
    hasSnapshot: async () => {
      log.push("hasSnapshot");
      return opts.hasSnapshots ?? true;
    },
    deleteSnapshot: async (id) => {
      log.push(`deleteSnapshot:${id}`);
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
    gitToken: TOKEN,
    setupScript: "pnpm setup:project",
    ...overrides,
  };
}

const failureOf = async (run: () => unknown): Promise<Error> => {
  try {
    await run();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected the setup to fail");
};

describe("setupEnvironment", () => {
  it("builds a snapshot in two boxes and registers the final one", async () => {
    const { provider, log, files, state } = recordingProvider();
    const registry = await registryIn();
    const result = await setupEnvironment(inputFor(provider, registry));

    expect(result.reused).toBe(false);
    expect(result.snapshotId).toBe("build-snap-id");
    expect(await registry.get(result.key)).toMatchObject({ snapshotId: "build-snap-id" });

    // The clone box is created without SDK secrets: Box snapshots persist creation-time env
    // into every restore. The token reaches the box only as the /tmp token file and in the
    // scan patterns file: never in a command, never in the build box.
    expect(log[0]).toBe("create:null");
    const everything = log.join("\n") + files.map((file) => file.contents).join("\n");
    expect(everything.split(TOKEN).length - 1).toBe(2);
    expect(
      files.some((file) => file.path === "/tmp/crate-git-token" && file.contents === TOKEN),
    ).toBe(true);

    // Clone auth: credential helpers cleared, helper pinned to github.com, prompt disabled,
    // URL built from the repo name, detached checkout of the full SHA.
    const cloneRun = log.find((line) => line.includes(" clone "));
    expect(cloneRun).toContain("GIT_TERMINAL_PROMPT=0");
    expect(cloneRun).toContain("-c credential.helper=");
    expect(cloneRun).toContain(
      "credential.https://github.com.helper=!/tmp/crate-git-credential.sh",
    );
    expect(cloneRun).toContain("clone -- 'https://github.com/acme/app.git' '/workspace/repo'");
    expect(log.some((line) => line.includes(`checkout --detach '${SHA}'`))).toBe(true);

    // The key is verified against the checkout, the scan runs before the clone snapshot, the
    // build box starts from it, the clone snapshot is deleted, both boxes are destroyed.
    expect(log.some((line) => line.includes("sha256sum") && line.includes("pnpm-lock.yaml"))).toBe(
      true,
    );
    const scan = log.findIndex(
      (line) => line.startsWith("clone:run:") && line.includes("sh /tmp/crate-scan.sh"),
    );
    const cloneSnap = log.findIndex((line) => line.startsWith("clone:snapshot:"));
    expect(scan).toBeGreaterThan(-1);
    expect(scan).toBeLessThan(cloneSnap);
    expect(log).toContain("fromSnapshot:clone-snap-id");
    expect(log).toContain("deleteSnapshot:clone-snap-id");
    expect(log).toContain("build:run:cd '/workspace/repo' && pnpm install --frozen-lockfile");
    expect(log).toContain("build:run:cd '/workspace/repo' && pnpm setup:project");
    expect(state.destroyed).toBe(2);
    expect(state.created).toBe(1);
  });

  it("T25c: writes the owner-approved t3.json overlay before the key check", async () => {
    const { provider, log, files } = recordingProvider();
    const registry = await registryIn();
    const overlay =
      '{"scripts":[{"name":"Setup","command":"pnpm install","runOnWorktreeCreate":true}]}';
    const overlayHash = createHash("sha256").update(overlay, "utf8").digest("hex");
    const result = await setupEnvironment(
      inputFor(provider, registry, {
        keyParts: { ...keyParts, setupScriptHash: overlayHash },
        t3JsonOverlay: overlay,
      }),
    );
    expect(result.reused).toBe(false);
    const written = files.find((file) => file.path === "/workspace/repo/t3.json");
    expect(written?.contents).toBe(overlay);
    // Order: checkout, then the overlay write, then the t3.json hash check.
    const checkoutIdx = log.findIndex((line) => line.includes("checkout --detach"));
    const writeIdx = log.findIndex((line) => line.includes("write:/workspace/repo/t3.json"));
    const hashIdx = log.findIndex((line) => line.includes("sha256sum") && line.includes("t3.json"));
    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(writeIdx).toBeGreaterThan(checkoutIdx);
    expect(hashIdx).toBeGreaterThan(writeIdx);
  });

  it("reuses the registered snapshot when the provider still has it", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const first = await setupEnvironment(inputFor(provider, registry));
    log.length = 0;
    const second = await setupEnvironment(inputFor(provider, registry));
    expect(second.reused).toBe(true);
    expect(second.snapshotId).toBe(first.snapshotId);
    expect(log).toEqual(["hasSnapshot"]);
  });

  it("rebuilds when the provider no longer has the registered snapshot", async () => {
    const { provider, log } = recordingProvider({ hasSnapshots: false });
    const registry = await registryIn();
    await registry.set("unused", { snapshotId: "gone", createdAt: 1 });
    const key = (await import("./SnapshotRegistry.ts")).computeSnapshotKey(keyParts);
    await registry.set(key, { snapshotId: "gone", createdAt: 1 });
    const result = await setupEnvironment(inputFor(provider, registry));
    expect(result.reused).toBe(false);
    expect(log.some((line) => line.startsWith("create:"))).toBe(true);
  });

  it("shares one in-flight build between concurrent callers", async () => {
    const { provider, state } = recordingProvider();
    const registry = await registryIn();
    const [a, b] = await Promise.all([
      setupEnvironment(inputFor(provider, registry)),
      setupEnvironment(inputFor(provider, registry)),
    ]);
    expect(a.snapshotId).toBe(b.snapshotId);
    expect(state.created).toBe(1);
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

  it("clones a public repo without a token, credential helper or scan", async () => {
    const { provider, log, files } = recordingProvider();
    const registry = await registryIn();
    const { gitToken: _omit, ...rest } = inputFor(provider, registry);
    const result = await setupEnvironment(rest);
    expect(result.reused).toBe(false);
    expect(log[0]).toBe("create:null");
    expect(files.some((file) => file.path.includes("credential"))).toBe(false);
    expect(log.some((line) => line.includes("run:sh /tmp/crate-scan.sh"))).toBe(false);
    const cloneRun = log.find((line) => line.includes(" clone "));
    expect(cloneRun).toContain("-c credential.helper=");
    expect(cloneRun).not.toContain("github.com.helper");
  });

  it("rejects unsafe input without echoing it and before creating a box", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const badRepo = "acme/app; rm -rf /";
    const err1 = await failureOf(() =>
      setupEnvironment(inputFor(provider, registry, { keyParts: { ...keyParts, repo: badRepo } })),
    );
    expect(err1.message).toMatch(/owner\/name/);
    expect(err1.message).not.toContain("rm -rf");
    const err2 = await failureOf(() =>
      setupEnvironment(
        inputFor(provider, registry, { keyParts: { ...keyParts, commitSha: "abc" } }),
      ),
    );
    expect(err2.message).toMatch(/40-hex/);
    const err3 = await failureOf(() =>
      setupEnvironment(
        inputFor(provider, registry, {
          keyParts: { ...keyParts, workdir: "/workspace/$(whoami)" },
        }),
      ),
    );
    expect(err3.message).toMatch(/workdir/);
    expect(err3.message).not.toContain("whoami");
    expect(log).toEqual([]);
  });

  it("fails the build when the checkout does not match the key", async () => {
    const { provider, state } = recordingProvider();
    const registry = await registryIn();
    await expect(
      setupEnvironment(
        inputFor(provider, registry, {
          keyParts: { ...keyParts, lockfileHashes: { "pnpm-lock.yaml": "different" } },
        }),
      ),
    ).rejects.toThrow(/does not match the checked-out commit/);
    expect(state.destroyed).toBe(1);
  });

  it("covers a workdir outside the default roots in the scan", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    await setupEnvironment(
      inputFor(provider, registry, { keyParts: { ...keyParts, workdir: "/opt/repo" } }),
    );
    const scan = log.find(
      (line) => line.includes("sh /tmp/crate-scan.sh") && line.includes("CRATE_SCAN_EXTRA_ROOTS="),
    );
    expect(scan).toBeDefined();
    expect(scan).toContain("/opt/repo");
  });

  it("rejects a workdir with .. and a short setupScriptHash", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const err1 = await failureOf(() =>
      setupEnvironment(
        inputFor(provider, registry, { keyParts: { ...keyParts, workdir: "/opt/../etc" } }),
      ),
    );
    expect(err1.message).toMatch(/workdir/);
    const err2 = await failureOf(() =>
      setupEnvironment(
        inputFor(provider, registry, { keyParts: { ...keyParts, setupScriptHash: "abc123" } }),
      ),
    );
    expect(err2.message).toMatch(/64-hex/);
    expect(log).toEqual([]);
  });

  it("changes the key when the setup script string changes", async () => {
    const { provider } = recordingProvider();
    const registry = await registryIn();
    const first = await setupEnvironment(inputFor(provider, registry));
    const second = await setupEnvironment(
      inputFor(provider, registry, { setupScript: "pnpm setup:other" }),
    );
    expect(first.key).not.toBe(second.key);
    expect(second.reused).toBe(false);
    // Same script again reuses the first key's snapshot.
    const third = await setupEnvironment(inputFor(provider, registry));
    expect(third.key).toBe(first.key);
    expect(third.reused).toBe(true);
  });

  it("deletes the final snapshot when the registry write fails", async () => {
    const { provider, log } = recordingProvider();
    const registry = await registryIn();
    const original = registry.set.bind(registry);
    registry.set = (async (key: string, entry: { snapshotId: string; createdAt: number }) => {
      if (entry.snapshotId.includes("build")) {
        throw new Error("disk full");
      }
      return original(key, entry);
    }) as SnapshotRegistry["set"];
    await expect(setupEnvironment(inputFor(provider, registry))).rejects.toThrow(/disk full/);
    expect(log.some((line) => line.startsWith("deleteSnapshot:build-snap-id"))).toBe(true);
  });
});

describe("T6 journal, force, retention and sweep", () => {
  // A provider whose snapshot ids are UUIDs, like the real ones, so the journal accepts
  // them. Tracks every deleted id.
  function uuidProvider() {
    let next = 0;
    const deleted: string[] = [];
    const makeBox = (): CrateBox => ({
      start: async () => {
        throw new Error("the crate server must never start in a setup box");
      },
      preview: async () => ({ url: "", headers: {} }),
      paused: false,
      pause: async () => undefined,
      resume: async () => undefined,
      run: async (command) => {
        if (command.includes("sha256sum") && command.includes("pnpm-lock.yaml")) {
          return { ok: true, stdout: "lockhash  pnpm-lock.yaml\n", stderr: "" };
        }
        if (command.includes("sha256sum") && command.includes("t3.json")) {
          return {
            ok: true,
            stdout:
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  /workspace/repo/t3.json\n",
            stderr: "",
          };
        }
        return { ok: true, stdout: "", stderr: "" };
      },
      writeFile: async () => undefined,
      readFile: async () => "",
      snapshot: async () => {
        next++;
        return `00000000-0000-4000-8000-${String(next).padStart(12, "0")}`;
      },
      destroy: async () => undefined,
    });
    const provider: CrateSandboxProvider = {
      name: "fake",
      create: async () => makeBox(),
      fromSnapshot: async () => makeBox(),
      hasSnapshot: async () => true,
      deleteSnapshot: async (id) => {
        deleted.push(id);
      },
    };
    return { provider, deleted };
  }

  async function journalIn() {
    const dir = await mkdtemp(join(tmpdir(), "crate-journal-setup-"));
    dirs.push(dir);
    return new SnapshotJournal(join(dir, "snapshots.journal.json"));
  }

  it("journals the clone and final snapshots; the final one ends ready, the clone forgotten", async () => {
    const { provider } = uuidProvider();
    const registry = await registryIn();
    const journal = await journalIn();
    const result = await setupEnvironment(inputFor(provider, registry, { journal }));
    const records = await journal.all();
    expect(records).toEqual([
      { id: result.snapshotId, state: "ready", createdAt: expect.any(Number) },
    ]);
  });

  it("force rebuilds despite a matching ready entry, and the old id becomes delete-pending", async () => {
    const { provider } = uuidProvider();
    const registry = await registryIn();
    const journal = await journalIn();
    const first = await setupEnvironment(inputFor(provider, registry, { journal }));
    const second = await setupEnvironment(
      inputFor(provider, registry, { journal, force: true, deleteGraceMs: 60_000 }),
    );
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect((await registry.get(first.key))?.snapshotId).toBe(second.snapshotId);
    const records = await journal.all();
    const old = records.find((r) => r.id === first.snapshotId);
    expect(old?.state).toBe("delete-pending");
    expect(old?.deleteAfter).toBeGreaterThan(Date.now());
    // Without force, the ready entry is reused and nothing new is journaled.
    const third = await setupEnvironment(inputFor(provider, registry, { journal }));
    expect(third.snapshotId).toBe(second.snapshotId);
    expect(third.reused).toBe(true);
  });

  it("retention keeps only the latest N ready per group and retires the overflow", async () => {
    const { provider } = uuidProvider();
    const registry = await registryIn();
    const journal = await journalIn();
    const sha2 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const first = await setupEnvironment(inputFor(provider, registry, { journal, keepReady: 1 }));
    const second = await setupEnvironment(
      inputFor(provider, registry, {
        journal,
        keepReady: 1,
        keyParts: { ...keyParts, commitSha: sha2 },
      }),
    );
    expect(second.snapshotId).not.toBe(first.snapshotId);
    // The overflow entry left the registry and its snapshot is delete-pending.
    expect(await registry.get(first.key)).toBeUndefined();
    const old = (await journal.all()).find((r) => r.id === first.snapshotId);
    expect(old?.state).toBe("delete-pending");
    // The per-branch pointer aims at the newer build.
    expect((await registry.resolveBranch("acme/app", "main"))?.snapshotId).toBe(second.snapshotId);
  });

  it("the sweeper deletes only due journaled ids, one by one, and forgets them", async () => {
    const { provider, deleted } = uuidProvider();
    const journal = await journalIn();
    const dueId = "00000000-0000-4000-8000-0000000000aa";
    const laterId = "00000000-0000-4000-8000-0000000000bb";
    await journal.record(dueId, "delete-pending", 1, Date.now() - 1000);
    await journal.record(laterId, "delete-pending", 1, Date.now() + 3_600_000);
    await sweepSnapshots(provider, journal);
    expect(deleted).toEqual([dueId]);
    expect((await journal.all()).map((r) => r.id)).toEqual([laterId]);
    // A failing delete stays journaled for the next sweep.
    const failProvider: CrateSandboxProvider = {
      ...provider,
      deleteSnapshot: async () => {
        throw new Error("api down");
      },
    };
    await sweepSnapshots(failProvider, journal);
    expect((await journal.all()).map((r) => r.id)).toEqual([laterId]);
  });

  it("a failed clone-snapshot delete keeps the id, due now, and the same run's sweep retries it", async () => {
    const { provider, deleted } = uuidProvider();
    let failedOnce = false;
    const flaky: CrateSandboxProvider = {
      ...provider,
      deleteSnapshot: async (id) => {
        if (!failedOnce) {
          failedOnce = true;
          throw new Error("api down");
        }
        deleted.push(id);
      },
    };
    const registry = await registryIn();
    const journal = await journalIn();
    const result = await setupEnvironment(inputFor(flaky, registry, { journal }));
    // The clone snapshot (the id that is NOT the result) was retried by the post-swap
    // sweep and forgotten; only the ready final snapshot stays journaled.
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).not.toBe(result.snapshotId);
    expect((await journal.all()).map((r) => r.id)).toEqual([result.snapshotId]);
  });

  it("when journaling the final snapshot fails, the snapshot is deleted and nothing registers", async () => {
    class FailSecondRecord extends SnapshotJournal {
      private calls = 0;
      override record(
        id: string,
        state: JournalState,
        createdAt: number,
        deleteAfter?: number,
      ): Promise<void> {
        this.calls++;
        if (this.calls === 2) {
          return Promise.reject(new Error("disk full"));
        }
        return super.record(id, state, createdAt, deleteAfter);
      }
    }
    const dir = await mkdtemp(join(tmpdir(), "crate-journal-fail-"));
    dirs.push(dir);
    const journal = new FailSecondRecord(join(dir, "snapshots.journal.json"));
    const { provider, deleted } = uuidProvider();
    const registry = await registryIn();
    const failure = await failureOf(() =>
      setupEnvironment(inputFor(provider, registry, { journal })),
    );
    expect(failure.message).toBe("disk full");
    // Both snapshots were deleted (the unrecorded final one right away, the clone one by
    // the outer catch) and the journal holds nothing for them.
    expect(deleted).toHaveLength(2);
    expect(await journal.all()).toEqual([]);
    expect(await registry.get(computeSetupKey(keyParts, "pnpm setup:project"))).toBeUndefined();
  });

  it("a failing markReady is non-fatal: the swapped snapshot stays registered and usable", async () => {
    class FailMarkReady extends SnapshotJournal {
      override markReady(): Promise<void> {
        return Promise.reject(new Error("disk full"));
      }
    }
    const dir = await mkdtemp(join(tmpdir(), "crate-journal-ready-"));
    dirs.push(dir);
    const journal = new FailMarkReady(join(dir, "snapshots.journal.json"));
    const { provider } = uuidProvider();
    const registry = await registryIn();
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    let result;
    try {
      result = await setupEnvironment(inputFor(provider, registry, { journal }));
    } finally {
      console.warn = original;
    }
    expect(result.reused).toBe(false);
    expect((await registry.get(result.key))?.snapshotId).toBe(result.snapshotId);
    // The journal keeps the stale `building` state; the id is registry-referenced, so the
    // sweep never collects it, and the warning says what happened.
    expect((await journal.all()).find((r) => r.id === result.snapshotId)?.state).toBe("building");
    expect(warnings.some((line) => line.includes("mark the new snapshot ready"))).toBe(true);
  });

  it("the sweep collects crashed building records but keeps young and referenced ones", async () => {
    const { provider, deleted } = uuidProvider();
    const registry = await registryIn();
    const journal = await journalIn();
    const crashed = "00000000-0000-4000-8000-0000000000cc";
    const young = "00000000-0000-4000-8000-0000000000dd";
    const referenced = "00000000-0000-4000-8000-0000000000ee";
    await journal.record(crashed, "building", Date.now() - 2 * 60 * 60 * 1000);
    await journal.record(young, "building", Date.now());
    await journal.record(referenced, "building", Date.now() - 2 * 60 * 60 * 1000);
    await registry.set("some-key", { snapshotId: referenced, createdAt: 1 });
    await sweepSnapshots(provider, journal, { registry });
    expect(deleted).toEqual([crashed]);
    expect((await journal.all()).map((r) => r.id).sort()).toEqual([referenced, young].sort());
  });

  it("a not-found delete counts as success and is forgotten", async () => {
    const { provider } = uuidProvider();
    const journal = await journalIn();
    const id = "00000000-0000-4000-8000-0000000000ff";
    await journal.record(id, "delete-pending", 1, Date.now() - 1000);
    const gone: CrateSandboxProvider = {
      ...provider,
      deleteSnapshot: async () => {
        throw new Error("snapshot not found");
      },
    };
    await sweepSnapshots(gone, journal);
    expect(await journal.all()).toEqual([]);
  });

  it("a permanently failing delete is retried up to the cap, then warns and stops", async () => {
    const { provider } = uuidProvider();
    const journal = await journalIn();
    const id = "00000000-0000-4000-8000-000000000011";
    await journal.record(id, "delete-pending", 1, Date.now() - 1000);
    let calls = 0;
    const down: CrateSandboxProvider = {
      ...provider,
      deleteSnapshot: async () => {
        calls++;
        throw new Error("api down");
      },
    };
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      for (let i = 0; i < MAX_DELETE_ATTEMPTS + 2; i++) {
        await sweepSnapshots(down, journal);
      }
    } finally {
      console.warn = original;
    }
    expect(calls).toBe(MAX_DELETE_ATTEMPTS);
    expect(warnings.some((line) => line.includes(id))).toBe(true);
    expect((await journal.all()).find((r) => r.id === id)?.attempts).toBe(MAX_DELETE_ATTEMPTS);
  });

  it("stores the build's key hashes in the registry entry for the branch fallback", async () => {
    const { provider } = uuidProvider();
    const registry = await registryIn();
    const journal = await journalIn();
    const result = await setupEnvironment(inputFor(provider, registry, { journal }));
    expect((await registry.get(result.key))?.keyHashes).toEqual({
      lockfileHashes: keyParts.lockfileHashes,
      setupScriptHash: keyParts.setupScriptHash,
    });
  });
});
