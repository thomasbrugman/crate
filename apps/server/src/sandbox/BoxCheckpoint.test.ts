// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it } from "vite-plus/test";

import { checkpointBoxWorkingTree } from "./BoxCheckpoint.ts";
import type { BoxRecord } from "./BoxLifecycle.ts";
import type { CrateBox } from "./SandboxProvider.ts";

/**
 * T26g: the checkpoint commands against a fake Box that records them. The token must never
 * appear in a command; git reads it from the Box's secret environment through the pinned helper.
 */
const record: BoxRecord = {
  sessionId: "cs_test",
  boxId: "box-1",
  repo: "acme/app",
  branch: "t25b-cloud-start",
  createdAt: 1,
  lastActivity: 1,
  state: "running",
  server: { command: "crate serve", cwd: "/workspace/repo", env: {} },
};

const fakeBox = (status: string, failOn?: string) => {
  const calls: string[] = [];
  const box: CrateBox = {
    id: "box-1",
    start: () => Promise.reject(new Error("not used")),
    preview: () => Promise.reject(new Error("not used")),
    run: async (command) => {
      calls.push(command);
      if (failOn && command.includes(failOn)) {
        return { ok: false, stdout: "", stderr: "boom" };
      }
      return { ok: true, stdout: command.includes("status --porcelain") ? status : "", stderr: "" };
    },
    writeFile: () => Promise.reject(new Error("not used")),
    readFile: () => Promise.reject(new Error("not used")),
    snapshot: () => Promise.reject(new Error("not used")),
    pause: () => Promise.reject(new Error("not used")),
    paused: false,
    resume: () => Promise.reject(new Error("not used")),
    destroy: () => Promise.reject(new Error("not used")),
  };
  return { box, calls };
};

describe("checkpointBoxWorkingTree", () => {
  it("does nothing for a record with no workdir (pre-T26c)", async () => {
    const { box, calls } = fakeBox(" M file.ts\n");
    const { server: _server, ...noServer } = record;
    await checkpointBoxWorkingTree(noServer, box);
    expect(calls).toEqual([]);
  });

  it("does nothing for a clean tree", async () => {
    const { box, calls } = fakeBox("");
    await checkpointBoxWorkingTree(record, box);
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("status --porcelain");
  });

  it("commits and pushes a dirty tree, in order, through the pinned helper", async () => {
    const { box, calls } = fakeBox(" M file.ts\n");
    await checkpointBoxWorkingTree(record, box);
    expect(calls.length).toBe(4);
    expect(calls[0]).toContain("status --porcelain");
    expect(calls[1]).toContain("add -A");
    expect(calls[2]).toContain("commit -m");
    expect(calls[2]).toContain("user.name=crate");
    expect(calls[3]).toContain("push origin 'HEAD:t25b-cloud-start'");
    for (const command of calls) {
      expect(command).toContain("GIT_TERMINAL_PROMPT='0'");
      expect(command).toContain("credential.https://github.com.helper");
      expect(command).toContain("-C '/workspace/repo'");
    }
  });

  it("fails closed: a failed push throws after the commit and names the step", async () => {
    const { box, calls } = fakeBox(" M file.ts\n", "push");
    await expect(checkpointBoxWorkingTree(record, box)).rejects.toThrow("checkpoint push failed");
    expect(calls.length).toBe(4);
  });

  it("a failed status throws and never commits", async () => {
    const { box, calls } = fakeBox("", "status");
    await expect(checkpointBoxWorkingTree(record, box)).rejects.toThrow("checkpoint status failed");
    expect(calls.length).toBe(1);
  });
});
