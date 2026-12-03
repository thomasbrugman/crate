// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off
/**
 * T8: merge the newest stable upstream release into crate through a PR.
 *
 *   node scripts/upstream-sync.ts            dry run: says which tag is next and which files conflict
 *   node scripts/upstream-sync.ts --apply    creates sync/upstream-<tag>, merges, pushes, opens the PR
 *
 * Needs a clean checkout of crate's main. `--apply` needs GITHUB_TOKEN (contents and pull requests
 * on the crate repo). Conflicts are committed as-is on the sync branch and the PR is opened as a
 * draft, so the owner resolves them there. Nothing is pushed to upstream.
 */
import { execFileSync } from "node:child_process";

import {
  UPSTREAM_URL,
  assertOriginIsCrate,
  mergeTreeConflicts,
  planSync,
  syncPrBody,
  syncPrTitle,
  tagsFromLsRemote,
} from "./lib/upstream-sync-plan.ts";

const git = (...args: string[]): string =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/** Like git(), but a non-zero exit is data (merge conflicts), not an error. */
const gitStatus = (...args: string[]): { code: number; out: string } => {
  try {
    return { code: 0, out: git(...args) };
  } catch (error) {
    const e = error as { status?: number; stdout?: string };
    return { code: e.status ?? 1, out: e.stdout ?? "" };
  }
};

// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone tooling script.
const apply = process.argv.includes("--apply");
// oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone tooling script.
const token = process.env.GITHUB_TOKEN;

const crateRepo = assertOriginIsCrate(git("remote", "get-url", "origin"));
if (git("status", "--porcelain").trim() !== "") throw new Error("The working tree is not clean.");
if (git("rev-parse", "--abbrev-ref", "HEAD").trim() !== "main")
  throw new Error("Check out main first.");
git("fetch", "--tags", "origin", "main");
if (git("rev-parse", "HEAD").trim() !== git("rev-parse", "origin/main").trim()) {
  throw new Error("Local main is not at origin/main. Update it first.");
}

const upstreamTags = tagsFromLsRemote(git("ls-remote", "--tags", UPSTREAM_URL));
const localTags = git("tag", "--list", "upstream-*").split("\n").filter(Boolean);
const plan = planSync({ upstreamTags, localTags });

if (plan.kind === "up-to-date") {
  console.log(
    `crate is up to date: last synced ${plan.synced ?? "none"}, newest upstream stable ${plan.newest ?? "none"}.`,
  );
} else {
  // A throwaway fetch into FETCH_HEAD-free refs/upstream-sync so no remote is added to the clone.
  git("fetch", "--no-tags", UPSTREAM_URL, `+refs/tags/${plan.tag}:refs/upstream-sync/${plan.tag}`);
  const ref = `refs/upstream-sync/${plan.tag}`;
  const probe = gitStatus("merge-tree", "--write-tree", "--name-only", "HEAD", ref);
  const conflicts = mergeTreeConflicts(probe);
  console.log(`Next: ${plan.tag} (last synced ${plan.from ?? "none"}). Branch ${plan.branch}.`);
  console.log(
    conflicts.length === 0
      ? "A merge applies cleanly."
      : `${conflicts.length} conflicted files:\n  ${conflicts.join("\n  ")}`,
  );

  if (!apply) {
    console.log("Dry run. Pass --apply to create the branch and the PR.");
  } else {
    if (!token) throw new Error("--apply needs GITHUB_TOKEN.");
    git("checkout", "-b", plan.branch);
    const merge = gitStatus("merge", "--no-ff", "--no-commit", ref);
    if (merge.code !== 0 && conflicts.length === 0)
      throw new Error("The merge failed in a way the probe did not predict.");
    git("add", "-A");
    git(
      "-c",
      "user.name=crate-sync",
      "-c",
      "user.email=crate-sync@users.noreply.github.com",
      "commit",
      "-m",
      `Merge upstream ${plan.tag}`,
      "--no-verify",
    );
    git("push", "origin", plan.branch);
    const response = await fetch(`https://api.github.com/repos/${crateRepo}/pulls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: syncPrTitle(plan),
        head: plan.branch,
        base: "main",
        body: syncPrBody(plan, conflicts),
        draft: conflicts.length > 0,
      }),
    });
    if (!response.ok) throw new Error(`Opening the PR failed: HTTP ${response.status}.`);
    console.log(`Opened: ${((await response.json()) as { html_url: string }).html_url}`);
  }
}
