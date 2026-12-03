// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * Executes the real credential-helper and scan scripts (the exact strings EnvironmentSetup
 * writes into a Box) in a local temp dir, proving the scan detects plain, base64, URL-encoded
 * and base64("x-access-token:value") secret forms and fails closed otherwise. Scan patterns
 * are built on the host by scanPatterns, never read from the box environment: Box snapshots
 * persist creation-time env into every restore, so a box that gets snapshotted must never
 * hold a secret in its env.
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

import {
  CREDENTIAL_HELPER_SCRIPT,
  SCAN_SCRIPT,
  SESSION_CREDENTIAL_HELPER_SCRIPT,
  TOKEN_PATH,
  scanBoxForSecrets,
  scanPatterns,
} from "./EnvironmentSetup.ts";
import { makeUpstashProvider } from "./SandboxProvider.ts";
import { SERVER_GIT_ENV } from "./SessionStart.ts";

const execFileAsync = promisify(execFile);
const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "crate-scripts-"));
  dirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  await rm(TOKEN_PATH, { force: true }).catch(() => undefined);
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
  it("answers get with the token from the token file", async () => {
    const dir = await tempDir();
    const helper = await writeScript(dir, "helper.sh", CREDENTIAL_HELPER_SCRIPT);
    await writeFile(TOKEN_PATH, SECRET, { mode: 0o600 });
    const res = await runScript(helper, ["get"], {});
    await rm(TOKEN_PATH, { force: true });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(`username=x-access-token\npassword=${SECRET}\n`);
  });

  it("answers with an empty password when the token file is missing, never a literal name", async () => {
    const dir = await tempDir();
    const helper = await writeScript(dir, "helper.sh", CREDENTIAL_HELPER_SCRIPT);
    await rm(TOKEN_PATH, { force: true });
    const res = await runScript(helper, ["get"], { GITHUB_TOKEN: "not-the-source" });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("username=x-access-token\npassword=\n");
  });
});

describe("session git auth for the crate server's own git (real git)", () => {
  const SESSION_HELPER = "/tmp/crate-git-credential.sh";
  const fill = async (host: string, env: Record<string, string>) => {
    const child = execFileAsync("git", ["credential", "fill"], {
      env: { ...process.env, HOME: "/nonexistent-crate-home", ...env },
    });
    child.child.stdin?.end(`protocol=https\nhost=${host}\n\n`);
    try {
      const { stdout } = await child;
      return { code: 0, stdout };
    } catch (error) {
      return { code: (error as { code?: number }).code ?? -1, stdout: "" };
    }
  };

  it("hands github.com the token from the secret env, and no other host", async () => {
    await writeFile(SESSION_HELPER, SESSION_CREDENTIAL_HELPER_SCRIPT, { mode: 0o700 });
    try {
      const env = { ...SERVER_GIT_ENV, GITHUB_TOKEN: SECRET };
      const github = await fill("github.com", env);
      expect(github.code).toBe(0);
      expect(github.stdout).toContain(`password=${SECRET}`);
      const other = await fill("example.com", env);
      expect(other.code).not.toBe(0);
      expect(other.stdout).not.toContain(SECRET);
    } finally {
      await rm(SESSION_HELPER, { force: true });
    }
  });

  it("prints nothing without a token, so git fails instead of prompting", async () => {
    const dir = await tempDir();
    const helper = await writeScript(dir, "helper.sh", SESSION_CREDENTIAL_HELPER_SCRIPT);
    const res = await runScript(helper, ["get"], { GITHUB_TOKEN: "" });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
  });
});

describe("scanPatterns (host-side pattern builder)", () => {
  it("builds the plain, base64, basic-auth and URL-encoded forms, deduplicated", () => {
    const patterns = scanPatterns({ DUMMY_SECRET: SECRET }).split("\n");
    expect(patterns).toContain(SECRET);
    expect(patterns).toContain(Buffer.from(SECRET, "utf8").toString("base64"));
    expect(patterns).toContain(Buffer.from(`x-access-token:${SECRET}`, "utf8").toString("base64"));
    expect(patterns).toContain(encodeURIComponent(SECRET));
    expect(patterns[patterns.length - 1]).toBe("");
  });

  it("fails closed on a bad name or an empty value", () => {
    expect(() => scanPatterns({ "lower case; rm -rf /": "x" })).toThrow(/env names/);
    expect(() => scanPatterns({ GOOD_NAME: "" })).toThrow(/non-empty/);
  });
});

describe("scan script (real execution in a temp dir)", () => {
  async function scannedDir() {
    const dir = await tempDir();
    const root = join(dir, "root");
    await mkdir(root, { recursive: true });
    const script = await writeScript(dir, "scan.sh", SCAN_SCRIPT);
    const patterns = join(dir, "patterns");
    await writeFile(patterns, scanPatterns({ DUMMY_SECRET: SECRET }), { mode: 0o600 });
    return { root, script, patterns };
  }

  it("passes a clean tree", async () => {
    const { root, script, patterns } = await scannedDir();
    await writeFile(join(root, " innocent.txt"), "nothing to see\n");
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(0);
  });

  it("detects the plain value", async () => {
    const { root, script, patterns } = await scannedDir();
    await writeFile(join(root, "leak.txt"), `token is ${SECRET}\n`);
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leak.txt");
    expect(res.stderr).not.toContain(SECRET);
  });

  it("detects the base64 form", async () => {
    const { root, script, patterns } = await scannedDir();
    await writeFile(join(root, "leak64.txt"), `${Buffer.from(SECRET).toString("base64")}\n`);
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leak64.txt");
  });

  it("detects the URL-encoded form", async () => {
    const { root, script, patterns } = await scannedDir();
    await writeFile(join(root, "leakurl.txt"), `${encodeURIComponent(SECRET)}\n`);
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leakurl.txt");
  });

  it("detects the base64 git basic-auth form", async () => {
    const { root, script, patterns } = await scannedDir();
    await writeFile(
      join(root, "leakauth.txt"),
      `${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}\n`,
    );
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leakauth.txt");
  });

  it("detects the value inside a binary file (grep -a)", async () => {
    const { root, script, patterns } = await scannedDir();
    const blob = Buffer.concat([
      Buffer.from([0, 1, 2, 0]),
      Buffer.from(SECRET),
      Buffer.from([0, 255]),
    ]);
    await writeFile(join(root, "leak.bin"), blob);
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("leak.bin");
  });

  it("fails closed when the patterns file is missing", async () => {
    const { root, script } = await scannedDir();
    const res = await runScript(script, [], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no scan patterns file");
  });

  it("fails closed when the patterns file is empty", async () => {
    const { root, script } = await scannedDir();
    const empty = join(root, "..", "empty-patterns");
    await writeFile(empty, "");
    const res = await runScript(script, [empty], { CRATE_SCAN_ROOTS: root });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("no scan patterns file");
  });

  it("fails closed when a scan root does not exist", async () => {
    const { script, patterns } = await scannedDir();
    const res = await runScript(script, [patterns], {
      CRATE_SCAN_ROOTS: "/definitely/not/a/real/directory",
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("does not exist");
  });

  it("fails on an unreadable file owned by the scanning user", async () => {
    const { root, script, patterns } = await scannedDir();
    const hidden = join(root, "hidden.txt");
    await writeFile(hidden, "nothing\n");
    await chmod(hidden, 0o000);
    const res = await runScript(script, [patterns], { CRATE_SCAN_ROOTS: root });
    await chmod(hidden, 0o600);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("unreadable files owned by the box user");
  });

  it("scanBoxForSecrets rejects invalid variable names and empty values", async () => {
    const fakeBox = {
      start: async () => {
        throw new Error("unused");
      },
      preview: async () => ({ url: "", headers: {} }),
      run: async () => ({ ok: true, stdout: "", stderr: "" }),
      writeFile: async () => undefined,
      readFile: async () => "",
      snapshot: async () => "s",
      paused: false,
      pause: async () => undefined,
      resume: async () => undefined,
      destroy: async () => undefined,
    };
    await expect(scanBoxForSecrets(fakeBox, { "lower case; rm -rf /": "x" })).rejects.toThrow(
      /env names/,
    );
    // An empty record is a no-op (nothing secret was ever in the box).
    await scanBoxForSecrets(fakeBox, {});
  });

  it("scanBoxForSecrets refuses the snapshot when the patterns file cannot be removed", async () => {
    const fakeBox = {
      start: async () => {
        throw new Error("unused");
      },
      preview: async () => ({ url: "", headers: {} }),
      run: async (command: string) =>
        command.includes("rm -f")
          ? { ok: false, stdout: "", stderr: "rm: cannot remove: Device busy" }
          : { ok: true, stdout: "", stderr: "" },
      writeFile: async () => undefined,
      readFile: async () => "",
      snapshot: async () => "s",
      paused: false,
      pause: async () => undefined,
      resume: async () => undefined,
      destroy: async () => undefined,
    };
    // The scan itself passed, but the patterns file holds plain secret values: a leftover
    // must refuse the snapshot just as loudly as a leak.
    await expect(scanBoxForSecrets(fakeBox, { SCAN_ME: "x" })).rejects.toThrow(
      /could not be removed/,
    );
  });
});

describe("real Upstash Box end to end (manual, costs a small Box)", () => {
  it.runIf(process.env.CRATE_UPSTASH_E2E === "1")(
    "snapshots, restores, scans clean and deletes",
    async () => {
      const provider = makeUpstashProvider();
      const marker = "e2e-dummy-secret-9f27ab";
      // Mirror the real setup flow: the box is created WITHOUT SDK secrets, because a Box
      // snapshot carries its creation-time environment into every restore.
      const box = await provider.create(undefined);
      let snapshotId: string | undefined;
      try {
        // A file holding the value must be caught.
        await box.writeFile("/tmp/leak.txt", marker);
        await expect(scanBoxForSecrets(box, { SCAN_ME: marker })).rejects.toThrow(
          /snapshot refused/,
        );
        // Without the file the box scans clean, and a snapshot restores without the value.
        await box.run("rm -f /tmp/leak.txt");
        await scanBoxForSecrets(box, { SCAN_ME: marker });
        snapshotId = await box.snapshot("crate-e2e-scan");
      } finally {
        await box.destroy().catch(() => undefined);
      }
      expect(await provider.hasSnapshot(snapshotId)).toBe(true);
      // Restore: the marker was never in the environment and must be nowhere on disk.
      const restored = await provider.fromSnapshot(snapshotId);
      try {
        const env = await restored.run("printenv SCAN_ME");
        expect(env.stdout.trim()).toBe("");
        await scanBoxForSecrets(restored, { SCAN_ME: marker });
      } finally {
        await restored.destroy().catch(() => undefined);
        // The snapshot must go even when an assertion above fails: Upstash keeps it forever.
        await provider.deleteSnapshot(snapshotId).catch(() => undefined);
      }
      // Deletion can be eventually consistent: poll briefly.
      let gone = false;
      for (let attempt = 0; attempt < 10 && !gone; attempt++) {
        gone = !(await provider.hasSnapshot(snapshotId));
        if (!gone) await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      expect(gone).toBe(true);
    },
    300_000,
  );
});
