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

/** "5 min", "3 h" or "2 d": how long a Box has been up, for the running-Boxes list. */
export function boxAgeText(startedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}

/** Running count, and what the list says about the cap. Paused Boxes do not count. */
export function boxCapText(input: {
  readonly boxes: ReadonlyArray<{ readonly status: "running" | "paused" | "unknown" }>;
  readonly cap: number;
}): { readonly running: number; readonly cap: number; readonly atCap: boolean } {
  const running = input.boxes.filter((box) => box.status === "running").length;
  return { running, cap: input.cap, atCap: running >= input.cap };
}

/** A running-Boxes row's status: a pending sign-in or a held ChatGPT session changes the label. */
export type CloudBoxRowStatus =
  | "running"
  | "running-signed-in"
  | "paused"
  | "waiting-for-login"
  | "unknown";

export function cloudBoxRowStatus(box: {
  readonly status: "running" | "paused" | "unknown";
  readonly holdsLogin?: boolean | undefined;
  readonly loginPending?: boolean | undefined;
}): CloudBoxRowStatus {
  if (box.loginPending === true) return "waiting-for-login";
  if (box.status === "running") return box.holdsLogin === true ? "running-signed-in" : "running";
  if (box.status === "paused") return "paused";
  return "unknown";
}

/** The stop confirm gets the sign-in note only when the box holds a ChatGPT session. */
export function cloudBoxStopMentionsLogin(box: {
  readonly holdsLogin?: boolean | undefined;
}): boolean {
  return box.holdsLogin === true;
}
