import { describe, expect, it } from "vite-plus/test";

import { makeMemoryProvider } from "./SandboxProvider.ts";

describe("CrateSandboxProvider (memory)", () => {
  it("runs a command, writes and reads a file through the seam", async () => {
    const provider = makeMemoryProvider();
    const box = await provider.create();
    try {
      await box.writeFile("hello.txt", "hello from the sandbox\n");
      expect(await box.readFile("hello.txt")).toBe("hello from the sandbox\n");
      const result = await box.run("cat hello.txt");
      expect(result.ok).toBe(true);
      expect(result.stdout).toBe("hello from the sandbox\n");
    } finally {
      await box.destroy();
    }
  });

  it("reports a failing command as ok: false instead of throwing", async () => {
    const box = await makeMemoryProvider().create();
    try {
      const result = await box.run("cat missing-file.txt");
      expect(result.ok).toBe(false);
    } finally {
      await box.destroy();
    }
  });
});

describe("CrateBox.start and preview (memory)", () => {
  it("starts a process and returns a preview", async () => {
    const box = await makeMemoryProvider().create();
    try {
      const proc = await box.start("sleep 30", { name: "sleeper" });
      expect(proc.name).toBe("sleeper");
      const preview = await box.preview(3773);
      expect(preview.url).toContain("3773");
      await proc.stop();
    } finally {
      await box.destroy();
    }
  });
});

describe("CrateSandboxProvider secrets (memory)", () => {
  it("redacts a secret's value from run output", async () => {
    const box = await makeMemoryProvider().create({ secrets: { MY_KEY: "s3cr3t-value-123456" } });
    try {
      const result = await box.run("echo key=$MY_KEY");
      expect(result.stdout).not.toContain("s3cr3t-value-123456");
      expect(result.stdout).toContain("[REDACTED]");
    } finally {
      await box.destroy();
    }
  });
});
