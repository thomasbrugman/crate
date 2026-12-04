import type { CloudCredentialError, CloudTokenScope } from "@t3tools/contracts";

export type TokenScopeKind = CloudTokenScope["kind"];

export const TOKEN_SCOPE_KINDS: ReadonlyArray<TokenScopeKind> = [
  "private",
  "public",
  "all",
  "repos",
];

/** One repository per line, `owner/name`; commas and spaces also separate. Duplicates drop out. */
export function parseRepoList(text: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const repos: Array<string> = [];
  for (const part of text.split(/[\s,]+/)) {
    const repo = part.trim();
    const key = repo.toLowerCase();
    if (repo === "" || seen.has(key)) continue;
    seen.add(key);
    repos.push(repo);
  }
  return repos;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type TokenFormProblem = "label" | "value" | "repos" | "repo-format";

/** What is wrong with a token form, in the order the fields appear, or null when it can be saved. */
export function tokenFormProblem(input: {
  readonly label: string;
  readonly value: string;
  readonly scopeKind: TokenScopeKind;
  readonly repoText: string;
}): TokenFormProblem | null {
  if (input.label.trim() === "") return "label";
  if (input.value.trim() === "") return "value";
  if (input.scopeKind === "repos") {
    const repos = parseRepoList(input.repoText);
    if (repos.length === 0) return "repos";
    if (repos.some((repo) => !REPO_PATTERN.test(repo))) return "repo-format";
  }
  return null;
}

export function tokenScopeFromForm(scopeKind: TokenScopeKind, repoText: string): CloudTokenScope {
  return scopeKind === "repos"
    ? { kind: "repos", repos: parseRepoList(repoText) }
    : { kind: scopeKind };
}

/** The saved value's last four characters, or null when none were kept (short values keep none). */
export function endingText(last4: string | undefined): string | null {
  return last4 === undefined || last4 === "" ? null : last4;
}

export type CredentialFailure = "invalid" | "storage" | "unreachable";

/** Maps a server error to what the page says. The error carries a reason and a name, never a value. */
export function credentialFailure(error: Pick<CloudCredentialError, "reason">): CredentialFailure {
  return error.reason === "storage" ? "storage" : "invalid";
}
