/**
 * Pure planning for the upstream sync (T8): which upstream tag is next and what the sync PR says.
 * No I/O here; scripts/upstream-sync.ts runs git and the GitHub API.
 */

export const UPSTREAM_REPOSITORY = "pingdotgg/t3code";
export const UPSTREAM_URL = `https://github.com/${UPSTREAM_REPOSITORY}.git`;
/** Local marker tags in the crate repo: `upstream-v0.1.13` means crate already holds that release. */
export const SYNCED_TAG_PREFIX = "upstream-";

const STABLE_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

export type Version = readonly [number, number, number];

/** A stable release tag only: no nightly, preview, or any other pre-release suffix. */
export function parseStableTag(tag: string): Version | undefined {
  const match = STABLE_TAG.exec(tag);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

/** Tag names out of `git ls-remote --tags` output. Peeled `^{}` entries are the same tag. */
export function tagsFromLsRemote(output: string): string[] {
  const tags = new Set<string>();
  for (const line of output.split("\n")) {
    const ref = line.trim().split(/\s+/)[1];
    if (ref?.startsWith("refs/tags/"))
      tags.add(ref.slice("refs/tags/".length).replace(/\^\{\}$/, ""));
  }
  return [...tags];
}

export function newestStableTag(tags: ReadonlyArray<string>): string | undefined {
  let best: { tag: string; version: Version } | undefined;
  for (const tag of tags) {
    const version = parseStableTag(tag);
    if (version && (!best || compareVersions(version, best.version) > 0)) best = { tag, version };
  }
  return best?.tag;
}

/** The newest release crate already merged, from its local `upstream-vX.Y.Z` marker tags. */
export function lastSyncedTag(localTags: ReadonlyArray<string>): string | undefined {
  return newestStableTag(
    localTags
      .filter((tag) => tag.startsWith(SYNCED_TAG_PREFIX))
      .map((tag) => tag.slice(SYNCED_TAG_PREFIX.length)),
  );
}

export type SyncPlan =
  | {
      readonly kind: "up-to-date";
      readonly synced: string | undefined;
      readonly newest: string | undefined;
    }
  | {
      readonly kind: "sync";
      readonly from: string | undefined;
      readonly tag: string;
      readonly branch: string;
      readonly markerTag: string;
    };

export function planSync(input: {
  readonly upstreamTags: ReadonlyArray<string>;
  readonly localTags: ReadonlyArray<string>;
}): SyncPlan {
  const newest = newestStableTag(input.upstreamTags);
  const synced = lastSyncedTag(input.localTags);
  if (newest === undefined) return { kind: "up-to-date", synced, newest };
  if (
    synced !== undefined &&
    compareVersions(parseStableTag(newest)!, parseStableTag(synced)!) <= 0
  ) {
    return { kind: "up-to-date", synced, newest };
  }
  return {
    kind: "sync",
    from: synced,
    tag: newest,
    branch: `sync/upstream-${newest}`,
    markerTag: `${SYNCED_TAG_PREFIX}${newest}`,
  };
}

/** Conflicted paths out of `git merge-tree --write-tree --name-only` output (after the tree line). */
export function conflictsFromMergeTree(output: string): string[] {
  const lines = output.split("\n");
  const blank = lines.findIndex((line, index) => index > 0 && line.trim() === "");
  const names = blank === -1 ? lines.slice(1) : lines.slice(1, blank);
  return [...new Set(names.map((line) => line.trim()).filter(Boolean))];
}

/** The only repository this script may push to or open a PR on. */
export const CRATE_REPOSITORY = "thomasbrugman/crate";

/** `owner/repo` out of a github.com remote URL, or undefined. */
export function repoFromRemoteUrl(url: string): string | undefined {
  return /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim())?.[1];
}

/** Throws unless origin is exactly the crate repo (and so never the upstream repo). */
export function assertOriginIsCrate(url: string): string {
  const repo = repoFromRemoteUrl(url);
  if (repo?.toLowerCase() !== CRATE_REPOSITORY) {
    throw new Error(`Refusing to run: origin is ${repo ?? url}, not ${CRATE_REPOSITORY}.`);
  }
  return CRATE_REPOSITORY;
}

/** `git merge-tree` exits 0 for clean, 1 for conflicts. Anything else is a failure, not "clean". */
export function mergeTreeConflicts(result: {
  readonly code: number;
  readonly out: string;
}): string[] {
  if (result.code === 0) return [];
  if (result.code === 1) return conflictsFromMergeTree(result.out);
  throw new Error(
    `git merge-tree failed (exit ${result.code}); cannot tell whether the merge is clean.`,
  );
}

export function syncPrTitle(plan: Extract<SyncPlan, { kind: "sync" }>): string {
  return `Sync upstream ${plan.tag}`;
}

export function syncPrBody(
  plan: Extract<SyncPlan, { kind: "sync" }>,
  conflicts: ReadonlyArray<string>,
): string {
  const lines = [
    `Merges upstream ${UPSTREAM_REPOSITORY} ${plan.tag} into crate${plan.from ? ` (last synced: ${plan.from})` : ""}.`,
    "",
    plan.from
      ? `Compare: https://github.com/${UPSTREAM_REPOSITORY}/compare/${plan.from}...${plan.tag}`
      : `Release: https://github.com/${UPSTREAM_REPOSITORY}/releases/tag/${plan.tag}`,
    "",
  ];
  if (conflicts.length === 0) {
    lines.push("The merge applied cleanly.");
  } else {
    lines.push(
      `The merge has ${conflicts.length} conflicted file${conflicts.length === 1 ? "" : "s"}. The conflict markers are committed on this branch; resolve them here, then merge. This PR is a draft until then, and CI stays red until the conflict markers are resolved.`,
      "",
      ...conflicts.map((path) => `- ${path}`),
    );
  }
  lines.push(
    "",
    `After merging, tag the merge: \`git tag ${plan.markerTag} <merge-sha> && git push origin ${plan.markerTag}\`. The next sync reads that tag to know where it left off.`,
    "",
    "Upstream-only rules still apply: no update, install or release path may point back at upstream (see TICKETS T11), and renamed crate strings from T12/T23 must survive the merge.",
  );
  return lines.join("\n");
}
