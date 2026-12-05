// @effect-diagnostics effectFnOpportunity:off
/**
 * Ticket T4: host-side credential store (docs/crate/design/T4-credentials.md).
 *
 * API keys per harness provider and GitHub tokens per repo, kept on the host in the existing
 * ServerSecretStore (0700 directory, 0600 files). Values leave this module only through
 * `sessionSecrets`, whose result goes to the Box as SDK `secrets`, never as env.
 */
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export type ProviderKeyName = "anthropic" | "openai";

/**
 * T29 (design/T29-subscription-login.md): how Codex in a Box authenticates. `apiKey` is the
 * shipped path; `chatgpt` runs the official CLI's device login in the Box when no OpenAI key
 * is saved. Claude has no such choice yet and stays on API keys.
 */
export type OpenaiLoginMethod = "apiKey" | "chatgpt";
export const isOpenaiLoginMethod = (value: string): value is OpenaiLoginMethod =>
  value === "apiKey" || value === "chatgpt";

/** Env var name inside the Box for each provider key. */
export const PROVIDER_ENV: Record<ProviderKeyName, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
};
export const REPO_TOKEN_ENV = "GITHUB_TOKEN";

export class CredentialError extends Schema.TaggedError<CredentialError>()("CredentialError", {
  reason: Schema.Literals(["invalid-name", "empty-value", "invalid-value", "missing", "storage"]),
  /** Credential kind and name only. Never a value. */
  resource: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-name":
        return `${this.resource} is not a valid credential name.`;
      case "empty-value":
        return `${this.resource} cannot be empty.`;
      case "invalid-value":
        return `The value for ${this.resource} contains characters that are not allowed.`;
      case "missing":
        return `No credential saved for ${this.resource}.`;
      case "storage":
        return `Could not read or write the credential for ${this.resource}.`;
    }
  }
}

export interface CredentialEntry {
  readonly kind: "provider" | "repo";
  readonly name: string;
  /** Last 4 characters of the saved value, kept in the index so listing never reads a secret. */
  readonly last4?: string;
}

/** Which repos a saved GitHub token may be handed to (spec addendum, item 3). */
export type TokenScope =
  | { readonly kind: "private" }
  | { readonly kind: "public" }
  | { readonly kind: "all" }
  | { readonly kind: "repos"; readonly repos: ReadonlyArray<string> };

export type RepoVisibility = "public" | "private";

/** Index entry of a scoped token. The value lives in `crate-token-<id>`, never in the index. */
export interface TokenEntry {
  readonly id: string;
  readonly label: string;
  readonly scope: TokenScope;
  readonly last4: string;
  readonly createdAt: number;
}

export interface CredentialSummary {
  readonly providers: ReadonlyArray<{ readonly name: ProviderKeyName; readonly last4?: string }>;
  /** Scoped tokens, plus legacy per-repo tokens shown as `repos: [repo]` with id `repo:<owner/name>`. */
  readonly tokens: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly scope: TokenScope;
    readonly last4?: string;
  }>;
  /** T29: how Codex in a Box signs in. Default `apiKey`. */
  readonly openaiLogin: OpenaiLoginMethod;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const INDEX_NAME = "crate-credential-index";
const TOKEN_INDEX_NAME = "crate-token-index";
/** T29: the OpenAI login choice, stored as the plain word "apiKey" or "chatgpt". */
const OPENAI_LOGIN_METHOD_NAME = "crate-openai-login-method";
const TOKEN_ID_PATTERN = /^[a-z0-9]{8}$/;
const LEGACY_ID_PREFIX = "repo:";
const MAX_LABEL = 80;
const MAX_VALUE = 4096;
const MAX_SCOPE_REPOS = 200;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const isValidRepo = (repo: string): boolean =>
  REPO_PATTERN.test(repo) && !repo.split("/").some((part) => part === "." || part === "..");

export const isProviderKeyName = (value: string): value is ProviderKeyName =>
  Object.hasOwn(PROVIDER_ENV, value);

/** GitHub treats owner and repo names case-insensitively, so they are stored lowercase. */
const normalizeRepo = (repo: string): string => repo.toLowerCase();

// A trailing newline or any control character would defeat exact-string redaction in the Box.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Last 4 characters, shown as "ending 1234". Hidden for values too short to hide the rest. */
const lastFour = (value: string): string => (value.length >= 12 ? value.slice(-4) : "");

export class CredentialStore extends Context.Service<
  CredentialStore,
  {
    readonly setProviderKey: (
      provider: ProviderKeyName,
      value: string,
    ) => Effect.Effect<void, CredentialError>;
    readonly removeProviderKey: (provider: ProviderKeyName) => Effect.Effect<void, CredentialError>;
    readonly setRepoToken: (repo: string, value: string) => Effect.Effect<void, CredentialError>;
    readonly removeRepoToken: (repo: string) => Effect.Effect<void, CredentialError>;
    /** Names only, never values. */
    readonly list: () => Effect.Effect<ReadonlyArray<CredentialEntry>, CredentialError>;
    /** What the settings screen shows: names, labels, scopes, last 4 characters. Never values. */
    readonly summary: () => Effect.Effect<CredentialSummary, CredentialError>;
    /** Save a scoped GitHub token. Returns its id. Pass `id` to replace an existing token. */
    readonly saveToken: (input: {
      readonly id?: string;
      readonly label: string;
      readonly scope: TokenScope;
      readonly value: string;
    }) => Effect.Effect<string, CredentialError>;
    /** Remove a scoped token by id, or a legacy per-repo token by its `repo:<owner/name>` id. */
    readonly removeToken: (id: string) => Effect.Effect<void, CredentialError>;
    /**
     * T29: the owner's OpenAI login choice (`apiKey` default). Not a secret, but stored in the
     * same data file so the choice travels with the keys it modifies.
     */
    readonly openaiLoginMethod: () => Effect.Effect<OpenaiLoginMethod, CredentialError>;
    readonly setOpenaiLoginMethod: (
      method: OpenaiLoginMethod,
    ) => Effect.Effect<void, CredentialError>;
    /**
     * Env var name to value, for one session. Fails with `missing` when the provider key is not
     * saved, unless `providerOptional` is set (T29: a ChatGPT device login starts with no OpenAI
     * key; the Box gets the repo token only). A repo token is included only when one is saved
     * for that repo.
     */
    readonly sessionSecrets: (input: {
      readonly provider: ProviderKeyName;
      readonly repo?: string;
      /** Needed for private-only and public-only token scopes. Unknown matches only `repos` and `all`. */
      readonly repoVisibility?: RepoVisibility;
      readonly providerOptional?: boolean;
    }) => Effect.Effect<Record<string, string>, CredentialError>;
    /**
     * T25c: the best-matching repo token value only (same T24 scope rules as sessionSecrets),
     * without requiring a provider key. The snapshot build's key-parts resolver reads GitHub
     * with it; a secret-free build Box never sees it. None when no token matches.
     */
    readonly repoToken: (input: {
      readonly repo: string;
      readonly repoVisibility?: RepoVisibility;
    }) => Effect.Effect<Option.Option<string>, CredentialError>;
  }
>()("t3/sandbox/CredentialStore") {}

type CredentialStoreService = (typeof CredentialStore)["Service"];

const providerSecretName = (provider: ProviderKeyName) => `crate-provider-${provider}`;
/** "~" cannot appear in a valid owner or repo name, so this encoding is injective. */
const repoSecretName = (repo: string) => `crate-repo-${repo.replace("/", "~")}`;

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);

  const storage = (resource: string) => () => new CredentialError({ reason: "storage", resource });

  const corrupt = () =>
    new CredentialError({
      reason: "storage",
      resource: "credential index (unreadable, not overwritten)",
    });
  const parseIndex = (bytes: Uint8Array): CredentialEntry[] | undefined => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(bytes));
    } catch {
      return undefined;
    }
    if (!Array.isArray(parsed)) return undefined;
    const entries: CredentialEntry[] = [];
    for (const item of parsed as unknown[]) {
      if (typeof item !== "object" || item === null) return undefined;
      const { kind, name, last4 } = item as { kind?: unknown; name?: unknown; last4?: unknown };
      if (typeof name !== "string") return undefined;
      if (last4 !== undefined && (typeof last4 !== "string" || last4.length > 4)) return undefined;
      const extra = last4 === undefined ? {} : { last4 };
      if (kind === "provider" && isProviderKeyName(name)) entries.push({ kind, name, ...extra });
      else if (kind === "repo" && isValidRepo(name) && name === normalizeRepo(name))
        entries.push({ kind, name, ...extra });
      else return undefined;
    }
    return entries;
  };
  /** A missing index is empty. An unreadable one is an error: it is never silently replaced. */
  const readIndex: Effect.Effect<CredentialEntry[], CredentialError> = secrets.get(INDEX_NAME).pipe(
    Effect.mapError(storage("credential index")),
    Effect.flatMap((found) =>
      Option.match(found, {
        onNone: () => Effect.succeed([] as CredentialEntry[]),
        onSome: (bytes) => {
          const entries = parseIndex(bytes);
          return entries === undefined ? Effect.fail(corrupt()) : Effect.succeed(entries);
        },
      }),
    ),
  );
  const writeIndex = (entries: ReadonlyArray<CredentialEntry>) =>
    secrets
      .set(INDEX_NAME, encoder.encode(JSON.stringify(entries)))
      .pipe(Effect.mapError(storage("credential index")));

  const put = (entry: CredentialEntry, secretName: string, value: string) =>
    Effect.gen(function* () {
      const clean = value.trim();
      if (clean.length === 0) {
        return yield* new CredentialError({
          reason: "empty-value",
          resource: `${entry.kind} ${entry.name}`,
        });
      }
      if (clean.length > MAX_VALUE) {
        return yield* new CredentialError({
          reason: "invalid-value",
          resource: `${entry.kind} ${entry.name}`,
        });
      }
      if (CONTROL_CHARACTERS.test(clean)) {
        return yield* new CredentialError({
          reason: "invalid-value",
          resource: `${entry.kind} ${entry.name}`,
        });
      }
      // Read the index first: if it is unreadable, fail before writing anything.
      const index = yield* readIndex;
      // Secret first, then the index. A crash in between leaves a usable but unlisted secret, never a listed key without a secret.
      yield* secrets
        .set(secretName, encoder.encode(clean))
        .pipe(Effect.mapError(storage(`${entry.kind} ${entry.name}`)));
      const withLast4: CredentialEntry = { ...entry, last4: lastFour(clean) };
      const without = index.filter((e) => !(e.kind === entry.kind && e.name === entry.name));
      const existing = index.find((e) => e.kind === entry.kind && e.name === entry.name);
      // Same position when replacing, so the list order stays stable.
      yield* writeIndex(
        existing === undefined
          ? [...without, withLast4]
          : index.map((e) => (e === existing ? withLast4 : e)),
      );
    }).pipe(lock.withPermits(1));

  const drop = (entry: CredentialEntry, secretName: string) =>
    Effect.gen(function* () {
      const index = yield* readIndex;
      // Secret first, then the index: a crash in between leaves a stale list entry (shown as missing), never a removed key that still works.
      yield* secrets
        .remove(secretName)
        .pipe(Effect.mapError(storage(`${entry.kind} ${entry.name}`)));
      yield* writeIndex(index.filter((e) => !(e.kind === entry.kind && e.name === entry.name)));
    }).pipe(lock.withPermits(1));

  const requireRepo = (repo: string): Effect.Effect<void, CredentialError> =>
    isValidRepo(repo)
      ? Effect.void
      : Effect.fail(
          new CredentialError({ reason: "invalid-name", resource: `repo ${JSON.stringify(repo)}` }),
        );

  const readValue = (secretName: string, resource: string) =>
    secrets
      .get(secretName)
      .pipe(
        Effect.mapError(storage(resource)),
        Effect.map(Option.map((bytes) => decoder.decode(bytes))),
      );

  const requireProvider = (provider: string): Effect.Effect<void, CredentialError> =>
    isProviderKeyName(provider)
      ? Effect.void
      : Effect.fail(
          new CredentialError({
            reason: "invalid-name",
            resource: `provider ${JSON.stringify(provider)}`,
          }),
        );

  // ---- Scoped GitHub tokens (T24). Separate index so the T4 index format is untouched. ----
  const tokenCorrupt = () =>
    new CredentialError({
      reason: "storage",
      resource: "token index (unreadable, not overwritten)",
    });
  const parseScope = (raw: unknown): TokenScope | undefined => {
    if (typeof raw !== "object" || raw === null) return undefined;
    const { kind, repos } = raw as { kind?: unknown; repos?: unknown };
    if (kind === "private" || kind === "public" || kind === "all") return { kind };
    if (
      kind !== "repos" ||
      !Array.isArray(repos) ||
      repos.length === 0 ||
      repos.length > MAX_SCOPE_REPOS
    )
      return undefined;
    const names: string[] = [];
    for (const r of repos as unknown[]) {
      if (typeof r !== "string" || !isValidRepo(r) || r !== normalizeRepo(r)) return undefined;
      if (!names.includes(r)) names.push(r);
    }
    return { kind: "repos", repos: names };
  };
  const parseTokenIndex = (bytes: Uint8Array): TokenEntry[] | undefined => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(bytes));
    } catch {
      return undefined;
    }
    if (!Array.isArray(parsed)) return undefined;
    const out: TokenEntry[] = [];
    for (const item of parsed as unknown[]) {
      if (typeof item !== "object" || item === null) return undefined;
      const { id, label, scope, last4, createdAt } = item as Record<string, unknown>;
      const parsedScope = parseScope(scope);
      if (
        typeof id !== "string" ||
        !TOKEN_ID_PATTERN.test(id) ||
        typeof label !== "string" ||
        label.length === 0 ||
        label.length > MAX_LABEL ||
        parsedScope === undefined ||
        typeof last4 !== "string" ||
        last4.length > 4 ||
        typeof createdAt !== "number" ||
        !Number.isFinite(createdAt)
      ) {
        return undefined;
      }
      out.push({ id, label, scope: parsedScope, last4, createdAt });
    }
    return out;
  };
  const readTokenIndex: Effect.Effect<TokenEntry[], CredentialError> = secrets
    .get(TOKEN_INDEX_NAME)
    .pipe(
      Effect.mapError(storage("token index")),
      Effect.flatMap((found) =>
        Option.match(found, {
          onNone: () => Effect.succeed([] as TokenEntry[]),
          onSome: (bytes) => {
            const entries = parseTokenIndex(bytes);
            return entries === undefined ? Effect.fail(tokenCorrupt()) : Effect.succeed(entries);
          },
        }),
      ),
    );
  const writeTokenIndex = (entries: ReadonlyArray<TokenEntry>) =>
    secrets
      .set(TOKEN_INDEX_NAME, encoder.encode(JSON.stringify(entries)))
      .pipe(Effect.mapError(storage("token index")));
  const tokenSecretName = (id: string) => `crate-token-${id}`;
  const newTokenId = Effect.sync(() => {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");
  });

  const saveToken: CredentialStoreService["saveToken"] = ({ id, label, scope, value }) =>
    Effect.gen(function* () {
      const cleanLabel = label.trim();
      if (
        cleanLabel.length === 0 ||
        cleanLabel.length > MAX_LABEL ||
        CONTROL_CHARACTERS.test(cleanLabel)
      ) {
        return yield* new CredentialError({ reason: "invalid-name", resource: "token label" });
      }
      const parsedScope = parseScope(
        scope.kind === "repos"
          ? {
              kind: "repos",
              repos: scope.repos.map((r) => (typeof r === "string" ? normalizeRepo(r) : r)),
            }
          : scope,
      );
      if (parsedScope === undefined)
        return yield* new CredentialError({ reason: "invalid-name", resource: "token scope" });
      const clean = value.trim();
      if (clean.length === 0)
        return yield* new CredentialError({ reason: "empty-value", resource: "token" });
      if (clean.length > MAX_VALUE)
        return yield* new CredentialError({ reason: "invalid-value", resource: "token" });
      if (CONTROL_CHARACTERS.test(clean))
        return yield* new CredentialError({ reason: "invalid-value", resource: "token" });
      if (id !== undefined && !TOKEN_ID_PATTERN.test(id)) {
        return yield* new CredentialError({ reason: "invalid-name", resource: "token id" });
      }
      const index = yield* readTokenIndex;
      const existing = id === undefined ? undefined : index.find((t) => t.id === id);
      if (id !== undefined && existing === undefined) {
        return yield* new CredentialError({ reason: "missing", resource: "token" });
      }
      let tokenId = id;
      if (tokenId === undefined) {
        do tokenId = yield* newTokenId;
        while (index.some((t) => t.id === tokenId));
      }
      const now = yield* Clock.currentTimeMillis;
      const entry: TokenEntry = {
        id: tokenId!,
        label: cleanLabel,
        scope: parsedScope,
        last4: lastFour(clean),
        createdAt: existing?.createdAt ?? now,
      };
      // Secret first, then the index, as for provider keys.
      yield* secrets
        .set(tokenSecretName(entry.id), encoder.encode(clean))
        .pipe(Effect.mapError(storage("token")));
      yield* writeTokenIndex(
        existing === undefined
          ? [...index, entry]
          : index.map((t) => (t.id === entry.id ? entry : t)),
      );
      return entry.id;
    }).pipe(lock.withPermits(1));

  const removeToken: CredentialStoreService["removeToken"] = (id) =>
    id.startsWith(LEGACY_ID_PREFIX)
      ? Effect.gen(function* () {
          const repo = id.slice(LEGACY_ID_PREFIX.length);
          yield* requireRepo(repo);
          yield* drop(
            { kind: "repo", name: normalizeRepo(repo) },
            repoSecretName(normalizeRepo(repo)),
          );
        })
      : Effect.gen(function* () {
          if (!TOKEN_ID_PATTERN.test(id))
            return yield* new CredentialError({ reason: "invalid-name", resource: "token id" });
          const index = yield* readTokenIndex;
          // Secret first, then the index: a crash leaves a stale entry shown as missing, never a removed token that still works.
          yield* secrets.remove(tokenSecretName(id)).pipe(Effect.mapError(storage("token")));
          yield* writeTokenIndex(index.filter((t) => t.id !== id));
        }).pipe(lock.withPermits(1));

  const listTokens = Effect.gen(function* () {
    const index = yield* readTokenIndex;
    // Entries whose secret is gone (a crash during removal) are not listed.
    const present = yield* Effect.forEach(index, (t) =>
      secrets.get(tokenSecretName(t.id)).pipe(
        Effect.mapError(storage("token")),
        Effect.map((found) => (Option.isSome(found) ? [t] : [])),
      ),
    );
    return present.flat();
  });

  const scopeRank = (scope: TokenScope): number =>
    scope.kind === "repos" ? 3 : scope.kind === "all" ? 1 : 2;
  const scopeMatches = (
    scope: TokenScope,
    repo: string,
    visibility: RepoVisibility | undefined,
  ): boolean => {
    switch (scope.kind) {
      case "all":
        return true;
      case "repos":
        return scope.repos.includes(repo);
      case "private":
        return visibility === "private";
      case "public":
        return visibility === "public";
    }
  };

  /**
   * The best-matching token for one repo (T24): most specific scope wins (a repo list, then
   * private or public, then all), ties go to the newest. A legacy per-repo token is a
   * `repos: [repo]` token with no creation time, so it ranks with the lists, oldest.
   */
  const pickRepoToken = (repo: string, repoVisibility?: RepoVisibility) =>
    Effect.gen(function* () {
      yield* requireRepo(repo);
      const name = normalizeRepo(repo);
      const candidates = (yield* listTokens)
        .filter((t) => scopeMatches(t.scope, name, repoVisibility))
        .sort((a, b) => scopeRank(b.scope) - scopeRank(a.scope) || b.createdAt - a.createdAt);
      const legacy = yield* readValue(repoSecretName(name), `repo ${name}`);
      const topRank = candidates[0] === undefined ? 0 : scopeRank(candidates[0].scope);
      if (Option.isSome(legacy) && topRank < 3) return legacy;
      if (candidates[0] !== undefined) {
        const picked = yield* readValue(tokenSecretName(candidates[0].id), "token");
        if (Option.isSome(picked)) return picked;
      }
      return legacy;
    });

  // T29: the OpenAI login choice. A missing entry means `apiKey` (the shipped path). A value
  // that is neither word is corrupt: it is never silently replaced (same discipline as the index).
  const openaiLoginMethod: CredentialStoreService["openaiLoginMethod"] = () =>
    secrets.get(OPENAI_LOGIN_METHOD_NAME).pipe(
      Effect.mapError(storage("openai login method")),
      Effect.flatMap((found) => {
        if (Option.isNone(found)) return Effect.succeed("apiKey" as const);
        const value = decoder.decode(found.value).trim();
        if (isOpenaiLoginMethod(value)) return Effect.succeed(value);
        return Effect.fail(
          new CredentialError({
            reason: "storage",
            resource: "openai login method (unreadable, not overwritten)",
          }),
        );
      }),
    );

  const setOpenaiLoginMethod: CredentialStoreService["setOpenaiLoginMethod"] = (method) =>
    secrets
      .set(OPENAI_LOGIN_METHOD_NAME, encoder.encode(method))
      .pipe(Effect.mapError(storage("openai login method")));

  return CredentialStore.of({
    setProviderKey: (provider, value) =>
      requireProvider(provider).pipe(
        Effect.flatMap(() =>
          put({ kind: "provider", name: provider }, providerSecretName(provider), value),
        ),
      ),
    removeProviderKey: (provider) =>
      requireProvider(provider).pipe(
        Effect.flatMap(() =>
          drop({ kind: "provider", name: provider }, providerSecretName(provider)),
        ),
      ),
    setRepoToken: (repo, value) =>
      requireRepo(repo).pipe(
        Effect.flatMap(() =>
          put(
            { kind: "repo", name: normalizeRepo(repo) },
            repoSecretName(normalizeRepo(repo)),
            value,
          ),
        ),
      ),
    removeRepoToken: (repo) =>
      requireRepo(repo).pipe(
        Effect.flatMap(() =>
          drop({ kind: "repo", name: normalizeRepo(repo) }, repoSecretName(normalizeRepo(repo))),
        ),
      ),
    // Entries whose secret is gone (a crash during removal) are not listed.
    list: () =>
      readIndex.pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(entries, (entry) =>
            secrets
              .get(
                entry.kind === "provider"
                  ? providerSecretName(entry.name as ProviderKeyName)
                  : repoSecretName(entry.name),
              )
              .pipe(
                Effect.mapError(storage(`${entry.kind} ${entry.name}`)),
                Effect.map((found) =>
                  Option.isSome(found) ? [{ kind: entry.kind, name: entry.name }] : [],
                ),
              ),
          ),
        ),
        Effect.map((groups) => groups.flat()),
      ),
    summary: () =>
      Effect.gen(function* () {
        const entries = yield* readIndex;
        const present = yield* Effect.forEach(entries, (entry) =>
          secrets
            .get(
              entry.kind === "provider"
                ? providerSecretName(entry.name as ProviderKeyName)
                : repoSecretName(entry.name),
            )
            .pipe(
              Effect.mapError(storage(`${entry.kind} ${entry.name}`)),
              Effect.map((found) => (Option.isSome(found) ? [entry] : [])),
            ),
        );
        const live = present.flat();
        const tokens = yield* listTokens;
        const last4 = (value: string | undefined) =>
          value === undefined || value === "" ? {} : { last4: value };
        return {
          providers: live
            .filter((e) => e.kind === "provider")
            .map((e) => ({ name: e.name as ProviderKeyName, ...last4(e.last4) })),
          tokens: [
            ...tokens.map((t) => ({ id: t.id, label: t.label, scope: t.scope, ...last4(t.last4) })),
            ...live
              .filter((e) => e.kind === "repo")
              .map((e) => ({
                id: `${LEGACY_ID_PREFIX}${e.name}`,
                label: e.name,
                scope: { kind: "repos", repos: [e.name] } as TokenScope,
                ...last4(e.last4),
              })),
          ],
          openaiLogin: yield* openaiLoginMethod(),
        };
      }),
    saveToken,
    removeToken,
    openaiLoginMethod,
    setOpenaiLoginMethod,
    sessionSecrets: ({ provider, repo, repoVisibility, providerOptional }) =>
      Effect.gen(function* () {
        yield* requireProvider(provider);
        const key = yield* readValue(providerSecretName(provider), `provider ${provider}`);
        if (Option.isNone(key) && providerOptional !== true)
          return yield* new CredentialError({
            reason: "missing",
            resource: `provider ${provider}`,
          });
        const out: Record<string, string> =
          Option.isSome(key) && key.value !== "" ? { [PROVIDER_ENV[provider]]: key.value } : {};
        if (repo !== undefined) {
          const token = yield* pickRepoToken(repo, repoVisibility);
          if (Option.isSome(token)) out[REPO_TOKEN_ENV] = token.value;
        }
        return out;
      }),
    repoToken: ({ repo, repoVisibility }) => pickRepoToken(repo, repoVisibility),
  });
});

export const layer = Layer.effect(CredentialStore, make);
