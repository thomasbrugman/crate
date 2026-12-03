// @effect-diagnostics nodeBuiltinImport:off
/**
 * Executes the real credential-helper and scan scripts (the exact strings EnvironmentSetup
 * writes into a Box) in a local temp dir, proving the scan detects plain, base64, URL-encoded
 * and base64("x-access-token:value") secret forms and fails closed otherwise.
 *
 * The last describe is a manual end-to-end run against a real Upstash Box. It is gated behind
 * CRATE_UPSTASH_E2E=1 and costs a small Box: run it deliberately, e.g. before a release.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vite-plus/test";

import { CREDENTIAL_HELPER_SCRIPT, SCAN_SCRIPT, scanBoxForSecrets } from "./EnvironmentSetup.ts";
import { makeUpstashProvider } from "./SandboxProvider.ts";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "crate-scripts-"));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeScript(dir: string, name: string, contents: string) {
  const path = join(dir, name);
  await writeFile(path, contents, { mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

async function runScript(path: string, args: string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await execFileAsync("sh", [path, ...args], {
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

const SECRET = "ghp_dummy+secret/value=123";

describe("git credential helper script (real execution)", () => {
  it("answers get with the token from the environment", async () => {
    const dir = await tempDir();
    const helper = await writeScript(dir, "helper.sh", CREDENTIAL_HELPER_SCRIPT);
    const res = await runScript(helper, ["get"], { GITHUB_TOKEN: SECRET });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`username=x-access-token\npassword=${SECRET}\n`);
  });

  it("answers with an empty password when the token is unset, never the literal name", async () => {
    const dir = await tempDir();
    const helper = await writeScript(dir, "helper.sh", CREDENTIAL_HELPER_SCRIPT);
    const res = await runScript(helper, ["get"], { GITHUB_TOKEN: "" });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("username=x-access-token\npassword=\n");
  });
});

describe("scan script (real execution in a temp dir)", () => {
  async function scannedDir() {
    const dir = await tempDir();
    const root = join(dir, "root");
    await mkdir(root, { recursive: true });
    const script = await writeScript(dir, "scan.sh", SCAN_SCRIPT);
    return { root, script };
  }

  it("passes a clean tree", async () => {
    const { root, script } = await scannedDir();
    await writeFile(join(root, " innocent.txt"), "nothing to see\n");
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: root,
    });
    expect(res.code).toBe(0);
  });

  it("detects the plain value", async () => {
    const { root, script } = await scannedDir();
    await writeFile(join(root, "leak.txt"), `token is ${SECRET}\n`);
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: root,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leak.txt");
    expect(res.stderr).not.toContain(SECRET);
  });

  it("detects the base64 form", async () => {
    const { root, script } = await scannedDir();
    await writeFile(join(root, "leak64.txt"), `${Buffer.from(SECRET).toString("base64")}\n`);
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: root,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leak64.txt");
  });

  it("detects the URL-encoded form", async () => {
    const { root, script } = await scannedDir();
    await writeFile(join(root, "leakurl.txt"), `${encodeURIComponent(SECRET)}\n`);
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: root,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leakurl.txt");
  });

  it("detects the base64 git basic-auth form", async () => {
    const { root, script } = await scannedDir();
    await writeFile(
      join(root, "leakauth.txt"),
      `${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}\n`,
    );
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: root,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leakauth.txt");
  });

  it("detects the value inside a binary file (grep -a)", async () => {
    const { root, script } = await scannedDir();
    const blob = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(SECRET), Buffer.from([0, 255])]);
    await writeFile(join(root, "leak.bin"), blob);
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: root,
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leak.bin");
  });

  it("fails closed when the named variable is unset", async () => {
    const { root, script } = await scannedDir();
    const env: Record<string, string> = { CRATE_SCAN_ROOTS: root };
    const res = await runScript(script, ["DEFINITELY_UNSET_VAR"], env);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("unset or empty");
  });

  it("fails closed with no variables at all", async () => {
    const { root, script } = await scannedDir();
    const res = await runScript(script, [], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no scan patterns");
  });

  it("fails closed when grep cannot read a root (exit > 1)", async () => {
    const { script } = await scannedDir();
    const res = await runScript(script, ["DUMMY_SECRET"], {
      DUMMY_SECRET: SECRET,
      CRATE_SCAN_ROOTS: "/definitely/not/a/real/directory",
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("scan failed");
  });

  it("scanBoxForSecrets rejects invalid variable names", async () => {
    const fakeBox = {
      start: async () => {
        throw new Error("unused");
      },
      preview: async () => ({ url: "", headers: {} }),
      run: async () => ({ ok: true, stdout: "", stderr: "" }),
      writeFile: async () => undefined,
      readFile: async () => "",
      snapshot: async () => "s",
      destroy: async () => undefined,
    };
    await expect(scanBoxForSecrets(fakeBox, ["lower case; rm -rf /"])).rejects.toThrow(
      /env names/,
    );
    // An empty list is a no-op (nothing secret was ever in the box).
    await scanBoxForSecrets(fakeBox, []);
  });
});

describe("real Upstash Box end to end (manual, costs a small Box)", () => {
  it.runIf(process.env.CRATE_UPSTASH_E2E === "1")(
    "snapshots, restores, scans clean and deletes",
    async () => {
      const provider = makeUpstashProvider();
      const marker = "e2e-dummy-secret-9f27ab";
      const box = await provider.create({ secrets: { SCAN_ME: marker } });
      let snapshotId: string | undefined;
      try {
        // A file holding the value must be caught.
        await box.writeFile("/tmp/leak.txt", marker);
        await box.writeFile("/tmp/crate-scan.sh", SCAN_SCRIPT);
        const hit = await box.run("sh /tmp/crate-scan.sh SCAN_ME");
        expect(hit.ok).toBe(false);
        // Without the file the box scans clean, and a snapshot restores without the value.
        await box.run("rm -f /tmp/leak.txt");
        const clean = await box.run("sh /tmp/crate-scan.sh SCAN_ME");
        expect(clean.ok).toBe(true);
        snapshotId = await box.snapshot("crate-e2e-scan");
      } finally {
        await box.destroy().catch(() => undefined);
      }
      expect(await provider.hasSnapshot(snapshotId)).toBe(true);
      const restored = await provider.fromSnapshot(snapshotId);
      try {
        await restored.writeFile("/tmp/crate-scan.sh", SCAN_SCRIPT);
        const res = await restored.run("sh /tmp/crate-scan.sh SCAN_ME");
        expect(res.ok).toBe(true);
      } finally {
        await restored.destroy().catch(() => undefined);
      }
      await provider.deleteSnapshot(snapshotId);
      expect(await provider.hasSnapshot(snapshotId)).toBe(false);
    },
    300_000,
  );
});
