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
