// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vite-plus/test";

import { createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

import { makeMemoryProvider, makeUpstashProvider, wrapBox } from "./SandboxProvider.ts";

const deleteSnapshots = vi.fn(async (_options?: Record<string, unknown>) => ({}));
vi.mock("@upstash/box", () => ({ Box: { deleteSnapshots } }));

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

describe("CrateSandboxProvider snapshots (memory)", () => {
  it("restores files from a snapshot into a new, independent box", async () => {
    const provider = makeMemoryProvider();
    const box = await provider.create();
    await box.writeFile("repo/app.txt", "built\n");
    const id = await box.snapshot("repo-setup");
    await box.writeFile("repo/app.txt", "changed after the snapshot\n");
    const restored = await provider.fromSnapshot(id);
    try {
      expect(await restored.readFile("repo/app.txt")).toBe("built\n");
      await restored.writeFile("repo/app.txt", "edited in the restored box\n");
      const second = await provider.fromSnapshot(id);
      try {
        expect(await second.readFile("repo/app.txt")).toBe("built\n");
      } finally {
        await second.destroy();
      }
    } finally {
      await box.destroy();
      await restored.destroy();
    }
  });

  it("snapshots an empty box", async () => {
    const provider = makeMemoryProvider();
    const box = await provider.create();
    const id = await box.snapshot("empty");
    await box.destroy();
    const restored = await provider.fromSnapshot(id);
    try {
      const result = await restored.run("echo alive");
      expect(result.ok).toBe(true);
    } finally {
      await restored.destroy();
    }
  });

  it("rejects an unknown snapshot id", async () => {
    await expect(makeMemoryProvider().fromSnapshot("no-such-snapshot")).rejects.toThrow(
      /unknown snapshot/,
    );
  });

  it("hands secrets to a box created from a snapshot", async () => {
    const provider = makeMemoryProvider();
    const box = await provider.create();
    const id = await box.snapshot("with-secrets");
    await box.destroy();
    const restored = await provider.fromSnapshot(id, {
      secrets: { MY_KEY: "s3cr3t-value-123456" },
    });
    try {
      const result = await restored.run("echo key=$MY_KEY");
      expect(result.stdout).not.toContain("s3cr3t-value-123456");
      expect(result.stdout).toContain("[REDACTED]");
    } finally {
      await restored.destroy();
    }
  });
});

describe("makeUpstashProvider deleteSnapshot", () => {
  it("deletes exactly the given snapshot id, never a bulk call", async () => {
    deleteSnapshots.mockClear();
    const provider = makeUpstashProvider();
    await provider.deleteSnapshot("snap-123");
    expect(deleteSnapshots).toHaveBeenCalledTimes(1);
    const arg = deleteSnapshots.mock.calls[0]?.[0] ?? {};
    expect(arg.snapshotIds).toEqual(["snap-123"]);
    // No key may ever turn this into an all-snapshots delete.
    expect(Object.keys(arg).filter((key) => key !== "apiKey")).toEqual(["snapshotIds"]);
  });

  it("refuses an empty or blank id without calling the API", async () => {
    deleteSnapshots.mockClear();
    const provider = makeUpstashProvider();
    await expect(provider.deleteSnapshot("")).rejects.toThrow(/non-empty/);
    await expect(provider.deleteSnapshot("   ")).rejects.toThrow(/non-empty/);
    expect(deleteSnapshots).not.toHaveBeenCalled();
  });
});

describe("CrateBox.pause and resume (memory)", () => {
  it("never snapshots a box created with secrets, even with no process running", async () => {
    const box = await makeMemoryProvider().create({ secrets: { KEY: "value" } });
    try {
      await expect(box.snapshot("nope")).rejects.toThrow(/created with secrets/);
    } finally {
      await box.destroy();
    }
  });

  it("pause is idempotent and does not clear the process registry", async () => {
    const box = await makeMemoryProvider().create();
    try {
      const proc = await box.start("sleep 30", { name: "sleeper" });
      await box.pause();
      expect(box.paused).toBe(true);
      await box.pause();
      expect(box.paused).toBe(true);
      // A pause can leave a process's redact.sed on disk: a snapshot must still refuse.
      await expect(box.snapshot("after-pause")).rejects.toThrow(/refusing to snapshot/);
      await proc.stop().catch(() => undefined);
    } finally {
      await box.destroy();
    }
  });

  it("resume while running is a no-op", async () => {
    const box = await makeMemoryProvider().create();
    try {
      expect(box.paused).toBe(false);
      await box.resume();
      expect(box.paused).toBe(false);
      const out = await box.run("echo fine");
      expect(out.stdout.trim()).toBe("fine");
    } finally {
      await box.destroy();
    }
  });

  it("a command sent to a paused box wakes it first (wake-on-command)", async () => {
    const box = await makeMemoryProvider().create();
    try {
      await box.writeFile("/tmp/marker.txt", "survives");
      await box.pause();
      expect(box.paused).toBe(true);
      const out = await box.run("echo back");
      expect(out.stdout.trim()).toBe("back");
      expect(box.paused).toBe(false);
      expect(await box.readFile("/tmp/marker.txt")).toBe("survives");
    } finally {
      await box.destroy();
    }
  });

  it("restore from a snapshot works after the source box is destroyed", async () => {
    const provider = makeMemoryProvider();
    const source = await provider.create();
    await source.writeFile("/tmp/kept.txt", "from-source");
    const id = await source.snapshot("keep");
    await source.destroy();
    const restored = await provider.fromSnapshot(id);
    try {
      expect(await restored.readFile("/tmp/kept.txt")).toBe("from-source");
    } finally {
      await restored.destroy();
    }
  });

  it("rejects pause on a box whose provider has no pause capability", async () => {
    const sdkBox = await createSandbox(memory(), {});
    const box = wrapBox(sdkBox, async () => "unused");
    await expect(box.pause()).rejects.toThrow(/no pause capability/);
    // Resume on a running box is a no-op by design, so it never touches the capability.
    await box.resume();
    expect(box.paused).toBe(false);
    await box.destroy();
  });
});


describe("T6 seam: box ids, connect and snapshot listing", () => {
  it("exposes the box id and reconnects to a live box by id", async () => {
    const provider = makeMemoryProvider();
    const box = await provider.create(undefined);
    expect(typeof box.id).toBe("string");
    const again = await provider.connect!(box.id!);
    expect(again.id).toBe(box.id);
    await box.destroy();
    await expect(provider.connect!(box.id!)).rejects.toThrow(/not found/);
  });

  it("lists snapshot ids read-only", async () => {
    const provider = makeMemoryProvider();
    const box = await provider.create(undefined);
    const id = await box.snapshot("x");
    expect(await provider.listSnapshotIds!()).toEqual([id]);
    await provider.deleteSnapshot(id);
    expect(await provider.listSnapshotIds!()).toEqual([]);
  });
});
