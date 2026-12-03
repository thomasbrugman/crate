// @effect-diagnostics effectFnOpportunity:off
/**
 * Ticket T4: host-side credential store (docs/crate/design/T4-credentials.md).
 *
 * API keys per harness provider and GitHub tokens per repo, kept on the host in the existing
 * ServerSecretStore (0700 directory, 0600 files). Values leave this module only through
 * `sessionSecrets`, whose result goes to the Box as SDK `secrets`, never as env.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export type ProviderKeyName = "anthropic" | "openai";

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
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const INDEX_NAME = "crate-credential-index";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const isValidRepo = (repo: string): boolean =>
  REPO_PATTERN.test(repo) && !repo.split("/").some((part) => part === "." || part === "..");

export const isProviderKeyName = (value: string): value is ProviderKeyName => Object.hasOwn(PROVIDER_ENV, value);

/** GitHub treats owner and repo names case-insensitively, so they are stored lowercase. */
const normalizeRepo = (repo: string): string => repo.toLowerCase();

// A trailing newline or any control character would defeat exact-string redaction in the Box.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export class CredentialStore extends Context.Service<
  CredentialStore,
  {
    readonly setProviderKey: (provider: ProviderKeyName, value: string) => Effect.Effect<void, CredentialError>;
    readonly removeProviderKey: (provider: ProviderKeyName) => Effect.Effect<void, CredentialError>;
    readonly setRepoToken: (repo: string, value: string) => Effect.Effect<void, CredentialError>;
    readonly removeRepoToken: (repo: string) => Effect.Effect<void, CredentialError>;
    /** Names only, never values. */
    readonly list: () => Effect.Effect<ReadonlyArray<CredentialEntry>, CredentialError>;
    /**
     * Env var name to value, for one session. Fails with `missing` when the provider key is not
     * saved. A repo token is included only when one is saved for that repo.
     */
    readonly sessionSecrets: (input: {
      readonly provider: ProviderKeyName;
      readonly repo?: string;
    }) => Effect.Effect<Record<string, string>, CredentialError>;
  }
>()("t3/sandbox/CredentialStore") {}

const providerSecretName = (provider: ProviderKeyName) => `crate-provider-${provider}`;
/** "~" cannot appear in a valid owner or repo name, so this encoding is injective. */
const repoSecretName = (repo: string) => `crate-repo-${repo.replace("/", "~")}`;

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);

  const storage = (resource: string) => () => new CredentialError({ reason: "storage", resource });

  const corrupt = () => new CredentialError({ reason: "storage", resource: "credential index (unreadable, not overwritten)" });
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
      const { kind, name } = item as { kind?: unknown; name?: unknown };
      if (typeof name !== "string") return undefined;
      if (kind === "provider" && isProviderKeyName(name)) entries.push({ kind, name });
      else if (kind === "repo" && isValidRepo(name) && name === normalizeRepo(name)) entries.push({ kind, name });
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
    secrets.set(INDEX_NAME, encoder.encode(JSON.stringify(entries))).pipe(Effect.mapError(storage("credential index")));

  const put = (entry: CredentialEntry, secretName: string, value: string) =>
    Effect.gen(function* () {
      const clean = value.trim();
      if (clean.length === 0) {
        return yield* new CredentialError({ reason: "empty-value", resource: `${entry.kind} ${entry.name}` });
      }
      if (CONTROL_CHARACTERS.test(clean)) {
        return yield* new CredentialError({ reason: "invalid-value", resource: `${entry.kind} ${entry.name}` });
      }
      // Read the index first: if it is unreadable, fail before writing anything.
      const index = yield* readIndex;
      // Secret first, then the index. A crash in between leaves a usable but unlisted secret, never a listed key without a secret.
      yield* secrets.set(secretName, encoder.encode(clean)).pipe(Effect.mapError(storage(`${entry.kind} ${entry.name}`)));
      if (!index.some((e) => e.kind === entry.kind && e.name === entry.name)) yield* writeIndex([...index, entry]);
    }).pipe(lock.withPermits(1));

  const drop = (entry: CredentialEntry, secretName: string) =>
    Effect.gen(function* () {
      const index = yield* readIndex;
      // Secret first, then the index: a crash in between leaves a stale list entry (shown as missing), never a removed key that still works.
      yield* secrets.remove(secretName).pipe(Effect.mapError(storage(`${entry.kind} ${entry.name}`)));
      yield* writeIndex(index.filter((e) => !(e.kind === entry.kind && e.name === entry.name)));
    }).pipe(lock.withPermits(1));

  const requireRepo = (repo: string): Effect.Effect<void, CredentialError> =>
    isValidRepo(repo) ? Effect.void : Effect.fail(new CredentialError({ reason: "invalid-name", resource: `repo ${JSON.stringify(repo)}` }));

  const readValue = (secretName: string, resource: string) =>
    secrets.get(secretName).pipe(
      Effect.mapError(storage(resource)),
      Effect.map(Option.map((bytes) => decoder.decode(bytes))),
    );

  const requireProvider = (provider: string): Effect.Effect<void, CredentialError> =>
    isProviderKeyName(provider)
      ? Effect.void
      : Effect.fail(new CredentialError({ reason: "invalid-name", resource: `provider ${JSON.stringify(provider)}` }));

  return CredentialStore.of({
    setProviderKey: (provider, value) =>
      requireProvider(provider).pipe(Effect.flatMap(() => put({ kind: "provider", name: provider }, providerSecretName(provider), value))),
    removeProviderKey: (provider) =>
      requireProvider(provider).pipe(Effect.flatMap(() => drop({ kind: "provider", name: provider }, providerSecretName(provider)))),
    setRepoToken: (repo, value) =>
      requireRepo(repo).pipe(
        Effect.flatMap(() => put({ kind: "repo", name: normalizeRepo(repo) }, repoSecretName(normalizeRepo(repo)), value)),
      ),
    removeRepoToken: (repo) =>
      requireRepo(repo).pipe(
        Effect.flatMap(() => drop({ kind: "repo", name: normalizeRepo(repo) }, repoSecretName(normalizeRepo(repo)))),
      ),
    // Entries whose secret is gone (a crash during removal) are not listed.
    list: () =>
      readIndex.pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(entries, (entry) =>
            secrets
              .get(entry.kind === "provider" ? providerSecretName(entry.name as ProviderKeyName) : repoSecretName(entry.name))
              .pipe(
                Effect.mapError(storage(`${entry.kind} ${entry.name}`)),
                Effect.map((found) => (Option.isSome(found) ? [entry] : [])),
              ),
          ),
        ),
        Effect.map((groups) => groups.flat()),
      ),
    sessionSecrets: ({ provider, repo }) =>
      Effect.gen(function* () {
        yield* requireProvider(provider);
        const key = yield* readValue(providerSecretName(provider), `provider ${provider}`);
        if (Option.isNone(key)) return yield* new CredentialError({ reason: "missing", resource: `provider ${provider}` });
        const out: Record<string, string> = { [PROVIDER_ENV[provider]]: key.value };
        if (repo !== undefined) {
          yield* requireRepo(repo);
          const token = yield* readValue(repoSecretName(normalizeRepo(repo)), `repo ${normalizeRepo(repo)}`);
          if (Option.isSome(token)) out[REPO_TOKEN_ENV] = token.value;
        }
        return out;
      }),
  });
});

export const layer = Layer.effect(CredentialStore, make);
