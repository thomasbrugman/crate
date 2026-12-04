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

const fakeBox = (status: string, failOn?: string, hang?: boolean) => {
  const calls: string[] = [];
  const box: CrateBox = {
    id: "box-1",
    start: () => Promise.reject(new Error("not used")),
    preview: () => Promise.reject(new Error("not used")),
    run: (command) => {
      calls.push(command);
      if (hang) return new Promise(() => {});
      if (failOn && command.includes(failOn)) {
        return Promise.resolve({ ok: false, stdout: "", stderr: "boom" });
      }
      return Promise.resolve({
        ok: true,
        stdout: command.includes("status --porcelain") ? status : "",
        stderr: "",
      });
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

  it("skips the commit for a clean tree but still pushes earlier commits", async () => {
    const { box, calls } = fakeBox("");
    await checkpointBoxWorkingTree(record, box);
    expect(calls.length).toBe(2);
    expect(calls[0]).toContain("status --porcelain");
    expect(calls[1]).toContain("push --force origin 'HEAD:refs/heads/crate-checkpoint/box-1'");
  });

  it("commits and pushes a dirty tree, in order, to the checkpoint side branch", async () => {
    const { box, calls } = fakeBox(" M file.ts\n");
    await checkpointBoxWorkingTree(record, box);
    expect(calls.length).toBe(4);
    expect(calls[0]).toContain("status --porcelain");
    expect(calls[1]).toContain("add -A -- .");
    expect(calls[2]).toContain("commit -m");
    expect(calls[2]).toContain("user.name=crate");
    expect(calls[3]).toContain("push --force origin 'HEAD:refs/heads/crate-checkpoint/box-1'");
    for (const command of calls) {
      expect(command).toContain("GIT_TERMINAL_PROMPT='0'");
      expect(command).toContain("credential.https://github.com.helper");
      expect(command).toContain("-C '/workspace/repo'");
    }
  });

  it("never stages common secret paths, so they cannot persist in history", async () => {
    const { box, calls } = fakeBox("?? .env\n");
    await checkpointBoxWorkingTree(record, box);
    const add = calls[1];
    expect(add).toContain("add -A -- .");
    for (const excluded of [
      ":(exclude).env",
      ":(exclude).env.*",
      ":(exclude)**/.env",
      ":(exclude)**/.env.*",
      ":(exclude)*.pem",
      ":(exclude)**/*.pem",
      ":(exclude)*.key",
      ":(exclude)**/*.key",
    ]) {
      expect(add).toContain(`'${excluded}'`);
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

  it("a stalled command is a failure after the timeout, so the sweep can proceed", async () => {
    const { box, calls } = fakeBox("", undefined, true);
    await expect(checkpointBoxWorkingTree(record, box, { timeoutMs: 20 })).rejects.toThrow(
      "checkpoint status failed (timeout)",
    );
    expect(calls.length).toBe(1);
  });
});
