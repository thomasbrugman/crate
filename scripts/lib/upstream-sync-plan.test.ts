import { describe, expect, it } from "vite-plus/test";

import {
  assertOriginIsCrate,
  conflictsFromMergeTree,
  mergeTreeConflicts,
  lastSyncedTag,
  newestStableTag,
  parseStableTag,
  planSync,
  syncPrBody,
  tagsFromLsRemote,
} from "./upstream-sync-plan.ts";

describe("upstream sync plan", () => {
  it("accepts stable tags only", () => {
    expect(parseStableTag("v0.1.13")).toEqual([0, 1, 13]);
    for (const tag of [
      "v0.1.14-nightly.20261201.1",
      "v0.2.0-preview.3",
      "0.1.13",
      "v1.2",
      "nightly",
      "v1.2.3.4",
    ]) {
      expect(parseStableTag(tag), tag).toBeUndefined();
    }
  });

  it("picks the newest by number, not by text, and ignores nightlies", () => {
    expect(newestStableTag(["v0.1.9", "v0.1.13", "v0.1.2", "v0.2.0-nightly.1", "v0.1.12"])).toBe(
      "v0.1.13",
    );
    expect(newestStableTag(["v0.1.99", "v0.2.0", "v0.10.0", "v0.9.9"])).toBe("v0.10.0");
    expect(newestStableTag(["nightly"])).toBeUndefined();
  });

  it("reads tags from ls-remote output once, peeled or not", () => {
    const out = [
      "aaa\trefs/tags/v0.1.13",
      "bbb\trefs/tags/v0.1.13^{}",
      "ccc\trefs/tags/v0.1.14",
      "ddd\trefs/heads/main",
    ].join("\n");
    expect(tagsFromLsRemote(out).sort()).toEqual(["v0.1.13", "v0.1.14"]);
  });

  it("reads the last synced release from upstream-vX marker tags only", () => {
    expect(lastSyncedTag(["upstream-v0.1.12", "upstream-v0.1.13", "v0.9.0", "crate-v1.0.0"])).toBe(
      "v0.1.13",
    );
    expect(lastSyncedTag(["v0.9.0"])).toBeUndefined();
  });

  it("plans a sync branch for a newer tag and nothing when crate is current or ahead", () => {
    const plan = planSync({
      upstreamTags: ["v0.1.13", "v0.1.14", "v0.1.15-nightly.1"],
      localTags: ["upstream-v0.1.13"],
    });
    expect(plan).toEqual({
      kind: "sync",
      from: "v0.1.13",
      tag: "v0.1.14",
      branch: "sync/upstream-v0.1.14",
      markerTag: "upstream-v0.1.14",
    });
    expect(planSync({ upstreamTags: ["v0.1.13"], localTags: ["upstream-v0.1.13"] }).kind).toBe(
      "up-to-date",
    );
    expect(planSync({ upstreamTags: ["v0.1.12"], localTags: ["upstream-v0.1.13"] }).kind).toBe(
      "up-to-date",
    );
    expect(planSync({ upstreamTags: [], localTags: [] }).kind).toBe("up-to-date");
    expect(planSync({ upstreamTags: ["v0.1.1"], localTags: [] }).kind).toBe("sync");
  });

  it("reads conflicted paths from merge-tree output", () => {
    const out = [
      "0123abcd",
      "apps/server/src/a.ts",
      "package.json",
      "apps/server/src/a.ts",
      "",
      "Auto-merging package.json",
      "CONFLICT (content): Merge conflict in package.json",
    ].join("\n");
    expect(conflictsFromMergeTree(out)).toEqual(["apps/server/src/a.ts", "package.json"]);
    expect(conflictsFromMergeTree("0123abcd\n")).toEqual([]);
  });

  it("writes a PR body that says what to do after merging, and lists conflicts", () => {
    const plan = planSync({ upstreamTags: ["v0.1.14"], localTags: ["upstream-v0.1.13"] });
    if (plan.kind !== "sync") throw new Error("expected a sync plan");
    expect(syncPrBody(plan, [])).toContain("applied cleanly");
    const body = syncPrBody(plan, ["package.json"]);
    expect(body).toContain("- package.json");
    expect(body).toContain("draft");
    expect(body).toContain("git tag upstream-v0.1.14");
  });

  it("only accepts the crate repo as origin", () => {
    for (const url of [
      "https://github.com/thomasbrugman/crate.git",
      "git@github.com:thomasbrugman/crate.git",
      "https://github.com/thomasbrugman/crate",
    ]) {
      expect(assertOriginIsCrate(url)).toBe("thomasbrugman/crate");
    }
    for (const url of [
      "https://github.com/pingdotgg/t3code.git",
      "https://github.com/someone/crate.git",
      "https://github.com/thomasbrugman/crate-fork.git",
      "/tmp/local",
    ]) {
      expect(() => assertOriginIsCrate(url), url).toThrow(/Refusing/);
    }
  });

  it("treats only merge-tree exit 1 as conflicts and throws on other failures", () => {
    expect(mergeTreeConflicts({ code: 0, out: "abc\n" })).toEqual([]);
    expect(mergeTreeConflicts({ code: 1, out: "abc\na.ts\n\nCONFLICT" })).toEqual(["a.ts"]);
    expect(() => mergeTreeConflicts({ code: 128, out: "" })).toThrow(/merge-tree failed/);
    expect(() => mergeTreeConflicts({ code: 129, out: "" })).toThrow(/merge-tree failed/);
  });

  it("links the release when there is no previous sync, and warns CI stays red on conflicts", () => {
    const plan = planSync({ upstreamTags: ["v0.1.14"], localTags: [] });
    if (plan.kind !== "sync") throw new Error("expected a sync plan");
    const body = syncPrBody(plan, ["a.ts"]);
    expect(body).toContain("/releases/tag/v0.1.14");
    expect(body).not.toContain("compare/...");
    expect(body).toContain("CI stays red");
  });
});
