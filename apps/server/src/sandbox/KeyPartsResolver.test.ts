// @effect-diagnostics nodeBuiltinImport:off
import { createHash } from "node:crypto";
import { describe, expect, it } from "vite-plus/test";

import {
  CRATE_SERVER_INSTALL_COMMAND,
  extractSetupScript,
  makeKeyPartsResolver,
} from "./KeyPartsResolver.ts";

/**
 * T25c: the key-parts resolver against a fake GitHub API. The commit, tree and contents calls
 * are scripted; assertions cover the key shape, the lockfile install table, the t3.json hash,
 * token use, and failure modes (error names only, never a body).
 */

const SHA = "a".repeat(40);
const T3 = '{"scripts":[{"name":"Setup","command":"pnpm install","runOnWorktreeCreate":true}]}';
const LOCK = "lockfile-contents";

/** A stable fake blob sha per path. */
const blobShaOf = (path: string) => Buffer.from(path).toString("hex").padEnd(40, "0").slice(0, 40);

const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64");

interface FakeGitHub {
  readonly t3Json?: string;
  readonly lockfiles?: Record<string, string>;
  readonly headMissing?: boolean;
  /** Lockfiles over GitHub's 1 MB contents limit: contents answers encoding none; the blob API serves them. */
  readonly bigLockfiles?: Record<string, string>;
  /** The blob API fails (an error status). */
  readonly blobFails?: boolean;
  readonly seenAuth: string[];
}

const fakeFetch = (gh: FakeGitHub): typeof fetch => {
  return (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    gh.seenAuth.push(
      String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ""),
    );
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.includes("/commits/")) {
      return gh.headMissing ? json({}, 404) : json({ sha: SHA });
    }
    if (url.includes("/git/trees/")) {
      const tree = [
        ...Object.keys({ ...(gh.lockfiles ?? { "pnpm-lock.yaml": 1 }), ...gh.bigLockfiles }).map(
          (path) => ({
            path,
            type: "blob",
          }),
        ),
        { path: "src/index.ts", type: "blob" },
      ];
      return json({ tree });
    }
    const blob = url.match(/\/git\/blobs\/([0-9a-f]{40})$/);
    if (blob) {
      const found = Object.entries(gh.bigLockfiles ?? {}).find(
        ([path]) => blobShaOf(path) === blob[1],
      );
      return gh.blobFails || found === undefined
        ? json({}, 500)
        : json({ content: b64(found[1]), encoding: "base64" });
    }
    const contents = url.match(/\/contents\/(.+?)\?ref=/);
    if (contents) {
      const path = decodeURIComponent(contents[1] ?? "");
      if (path === "t3.json") {
        return gh.t3Json === undefined
          ? json({}, 404)
          : json({ content: b64(gh.t3Json), encoding: "base64" });
      }
      if (gh.bigLockfiles?.[path] !== undefined) {
        return json({ encoding: "none", content: "", sha: blobShaOf(path), size: 2_050_878 });
      }
      const lock = gh.lockfiles?.[path] ?? (path === "pnpm-lock.yaml" ? LOCK : undefined);
      return lock === undefined ? json({}, 404) : json({ content: b64(lock), encoding: "base64" });
    }
    return json({}, 500);
  }) as typeof fetch;
};

const identity = {
  provider: "upstash",
  providerAccount: "account-hash",
  hostUser: "host-id",
  crateBuild: "server-0.0.1+crate-main",
};

describe("makeKeyPartsResolver", () => {
  it("resolves the head's key parts with lockfile hashes, install table and t3.json", async () => {
    const gh: FakeGitHub = { t3Json: T3, seenAuth: [] };
    const resolve = makeKeyPartsResolver({
      identity,
      fetchFn: fakeFetch(gh),
      tokenForRepo: () => Promise.resolve("ghp_token"),
    });
    const { keyParts, setupScript, t3Json } = await resolve("Acme/App", "main");
    expect(keyParts.repo).toBe("acme/app");
    expect(keyParts.branch).toBe("main");
    expect(keyParts.commitSha).toBe(SHA);
    expect(keyParts.lockfileHashes["pnpm-lock.yaml"]).toMatch(/^[0-9a-f]{64}$/);
    expect(keyParts.install).toEqual([
      "pnpm install --frozen-lockfile",
      CRATE_SERVER_INSTALL_COMMAND,
    ]);
    expect(keyParts.setupScriptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(keyParts.workdir).toBe("/workspace/home/repo");
    expect(keyParts.providerAccount).toBe("account-hash");
    expect(setupScript).toBe("pnpm install");
    expect(t3Json).toBe(T3);
    // The token reached every API call, never a URL.
    expect(gh.seenAuth.every((header) => header === "Bearer ghp_token")).toBe(true);
  });

  it("maps each known root lockfile to its install command", async () => {
    const gh: FakeGitHub = {
      seenAuth: [],
      lockfiles: {
        "package-lock.json": LOCK,
        "Cargo.lock": LOCK,
        "go.sum": LOCK,
        "nested/pnpm-lock.yaml": LOCK,
      },
    };
    const resolve = makeKeyPartsResolver({ identity, fetchFn: fakeFetch(gh) });
    const { keyParts } = await resolve("acme/app", "main");
    expect(keyParts.install).toEqual([
      "npm ci",
      "cargo fetch",
      "go mod download",
      CRATE_SERVER_INSTALL_COMMAND,
    ]);
    // The nested lockfile drives the key but not a root install command.
    expect(Object.keys(keyParts.lockfileHashes).sort()).toEqual([
      "Cargo.lock",
      "go.sum",
      "nested/pnpm-lock.yaml",
      "package-lock.json",
    ]);
  });

  it("works without a token and without a t3.json", async () => {
    const gh: FakeGitHub = { seenAuth: [] };
    const resolve = makeKeyPartsResolver({ identity, fetchFn: fakeFetch(gh) });
    const { keyParts, setupScript, t3Json } = await resolve("acme/app", "main");
    expect(keyParts.setupScriptHash).toBeUndefined();
    expect(setupScript).toBeUndefined();
    expect(t3Json).toBeUndefined();
    expect(gh.seenAuth.every((header) => header === "")).toBe(true);
  });

  it("throws an error name only when the head cannot be resolved", async () => {
    const gh: FakeGitHub = { headMissing: true, seenAuth: [] };
    const resolve = makeKeyPartsResolver({ identity, fetchFn: fakeFetch(gh) });
    await expect(resolve("acme/app", "main")).rejects.toThrow("github-read-failed");
  });
});

describe("makeKeyPartsResolver, lockfiles over 1 MB", () => {
  it("reads a lockfile the contents API will not serve through the blob API", async () => {
    const big = "x".repeat(2_050_878);
    const gh: FakeGitHub = { bigLockfiles: { "pnpm-lock.yaml": big }, seenAuth: [] };
    const resolve = makeKeyPartsResolver({ identity, fetchFn: fakeFetch(gh) });
    const parts = await resolve("Acme/App", "main");
    expect(parts.keyParts.lockfileHashes["pnpm-lock.yaml"]).toBe(
      createHash("sha256").update(big).digest("hex"),
    );
  });

  it("still fails by error name only when the blob read fails", async () => {
    const gh: FakeGitHub = {
      bigLockfiles: { "pnpm-lock.yaml": "x" },
      blobFails: true,
      seenAuth: [],
    };
    const resolve = makeKeyPartsResolver({ identity, fetchFn: fakeFetch(gh) });
    await expect(resolve("Acme/App", "main")).rejects.toThrow("github-read-failed");
  });
});

describe("extractSetupScript", () => {
  it("reads the Setup command and nothing else", () => {
    expect(extractSetupScript(T3)).toBe("pnpm install");
    expect(extractSetupScript('{"scripts":[{"name":"Dev","command":"pnpm dev"}]}')).toBeUndefined();
    expect(extractSetupScript('{"scripts":[{"name":"Setup","command":"  "}]}')).toBeUndefined();
    expect(extractSetupScript("not json")).toBeUndefined();
    expect(extractSetupScript("[]")).toBeUndefined();
  });
});
