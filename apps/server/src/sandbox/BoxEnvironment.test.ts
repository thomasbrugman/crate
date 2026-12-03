import { describe, expect, it } from "vite-plus/test";

import { BOX_SERVER_PORT, startBoxEnvironment } from "./BoxEnvironment.ts";
import type { CrateBox, CrateSandboxProvider, CrateStartOptions } from "./SandboxProvider.ts";

function fakeProvider(
  opts: { failStart?: boolean; failPreview?: boolean; failStop?: boolean; failDestroy?: boolean } = {},
) {
  const log = {
    started: [] as Array<{ command: string; options?: CrateStartOptions }>,
    stopped: 0,
    destroyed: 0,
    created: [] as Array<unknown>,
  };
  const box: CrateBox = {
    async start(command, options) {
      if (opts.failStart) throw new Error("start failed");
      log.started.push({ command, ...(options ? { options } : {}) });
      return {
        name: "crate-server",
        logs: async () => "listening",
        stop: async () => {
          log.stopped++;
          if (opts.failStop) throw new Error("stop failed");
        },
      };
    },
    async preview(port) {
      if (opts.failPreview) throw new Error("preview failed");
      return { url: `https://box.example/${port}`, headers: { Authorization: "Bearer x" } };
    },
    run: async () => ({ ok: true, stdout: "", stderr: "" }),
    writeFile: async () => undefined,
    readFile: async () => "",
    snapshot: async (name) => `snap-${name}`,
    paused: false,
    pause: async () => undefined,
    resume: async () => undefined,
    destroy: async () => {
      log.destroyed++;
      if (opts.failDestroy) throw new Error("destroy failed");
    },
  };
  const provider: CrateSandboxProvider = {
    name: "fake",
    create: async (options) => {
      log.created.push(options);
      return box;
    },
    fromSnapshot: async () => box,
    hasSnapshot: async () => true,
    deleteSnapshot: async () => undefined,
  };
  return { provider, log };
}

describe("startBoxEnvironment", () => {
  it("hands secrets to the box as SDK secrets, not as env, and returns the preview", async () => {
    const { provider, log } = fakeProvider();
    const env = await startBoxEnvironment({
      provider,
      serverCommand: "crate serve",
      secrets: { ANTHROPIC_API_KEY: "k" },
    });
    expect(env.preview.url).toBe(`https://box.example/${BOX_SERVER_PORT}`);
    expect(env.preview.headers.Authorization).toBe("Bearer x");
    expect(log.created).toEqual([{ secrets: { ANTHROPIC_API_KEY: "k" } }]);
    expect(log.started[0]?.options?.env).toEqual({ PORT: String(BOX_SERVER_PORT) });
    expect(log.started[0]?.options?.readyPort).toBe(BOX_SERVER_PORT);
    expect(await env.logs()).toBe("listening");
    await env.stop();
    expect(log.stopped).toBe(1);
    expect(log.destroyed).toBe(1);
  });

  it("destroys the box when the server fails to start", async () => {
    const { provider, log } = fakeProvider({ failStart: true });
    await expect(startBoxEnvironment({ provider, serverCommand: "crate serve" })).rejects.toThrow(
      "start failed",
    );
    expect(log.destroyed).toBe(1);
  });

  it("destroys the box and stops the server when preview fails after the server started", async () => {
    const { provider, log } = fakeProvider({ failPreview: true });
    await expect(startBoxEnvironment({ provider, serverCommand: "crate serve" })).rejects.toThrow(
      "preview failed",
    );
    expect(log.stopped).toBe(1);
    expect(log.destroyed).toBe(1);
  });

  it("keeps the original error when cleanup also fails", async () => {
    const { provider, log } = fakeProvider({ failStart: true, failDestroy: true });
    await expect(startBoxEnvironment({ provider, serverCommand: "crate serve" })).rejects.toThrow(
      "start failed",
    );
    expect(log.destroyed).toBe(1);
  });

  it("still destroys the box when stopping the server rejects", async () => {
    const { provider, log } = fakeProvider({ failStop: true });
    const env = await startBoxEnvironment({ provider, serverCommand: "crate serve" });
    await env.stop();
    expect(log.destroyed).toBe(1);
  });
});
