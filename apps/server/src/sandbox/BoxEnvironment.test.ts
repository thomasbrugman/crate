import { describe, expect, it } from "vite-plus/test";

import { BOX_SERVER_PORT, startBoxEnvironment } from "./BoxEnvironment.ts";
import type { CrateBox, CrateSandboxProvider, CrateStartOptions } from "./SandboxProvider.ts";

function fakeProvider(opts: { failStart?: boolean } = {}) {
  const log = {
    started: [] as Array<{ command: string; options?: CrateStartOptions }>,
    stopped: 0,
    destroyed: 0,
  };
  const box: CrateBox = {
    async start(command, options) {
      if (opts.failStart) throw new Error("start failed");
      log.started.push({ command, ...(options ? { options } : {}) });
      return {
        name: "crate-server",
        logs: async () => "listening",
        stop: async () => void log.stopped++,
      };
    },
    async preview(port) {
      return { url: `https://box.example/${port}`, headers: { Authorization: "Bearer x" } };
    },
    run: async () => ({ ok: true, stdout: "", stderr: "" }),
    writeFile: async () => undefined,
    readFile: async () => "",
    destroy: async () => void log.destroyed++,
  };
  const provider: CrateSandboxProvider = { name: "fake", create: async () => box };
  return { provider, log };
}

describe("startBoxEnvironment", () => {
  it("starts the server with secrets as env and returns the preview", async () => {
    const { provider, log } = fakeProvider();
    const env = await startBoxEnvironment({
      provider,
      serverCommand: "crate serve",
      secrets: { ANTHROPIC_API_KEY: "k" },
    });
    expect(env.preview.url).toBe(`https://box.example/${BOX_SERVER_PORT}`);
    expect(env.preview.headers.Authorization).toBe("Bearer x");
    expect(log.started[0]?.options?.env).toEqual({
      ANTHROPIC_API_KEY: "k",
      PORT: String(BOX_SERVER_PORT),
    });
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
});
