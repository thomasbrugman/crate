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
  reason: Schema.Literals(["invalid-name", "empty-value", "missing", "storage"]),
  /** Credential kind and name only. Never a value. */
  resource: Schema.String,
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-name":
        return `${this.resource} is not a valid credential name.`;
      case "empty-value":
        return `${this.resource} cannot be empty.`;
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
const repoSecretName = (repo: string) => `crate-repo-${repo.replace("/", "__")}`;

export const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);

  const storage = (resource: string) => () => new CredentialError({ reason: "storage", resource });

  const readIndex = secrets.get(INDEX_NAME).pipe(
    Effect.map((found) =>
      Option.match(found, {
        onNone: () => [] as CredentialEntry[],
        onSome: (bytes) => {
          try {
            return JSON.parse(decoder.decode(bytes)) as CredentialEntry[];
          } catch {
            return [] as CredentialEntry[];
          }
        },
      }),
    ),
    Effect.mapError(storage("credential index")),
  );
  const writeIndex = (entries: ReadonlyArray<CredentialEntry>) =>
    secrets.set(INDEX_NAME, encoder.encode(JSON.stringify(entries))).pipe(Effect.mapError(storage("credential index")));

  const put = (entry: CredentialEntry, secretName: string, value: string) =>
    Effect.gen(function* () {
      if (value.trim().length === 0) {
        return yield* new CredentialError({ reason: "empty-value", resource: `${entry.kind} ${entry.name}` });
      }
      yield* secrets.set(secretName, encoder.encode(value)).pipe(Effect.mapError(storage(`${entry.kind} ${entry.name}`)));
      const index = yield* readIndex;
      if (!index.some((e) => e.kind === entry.kind && e.name === entry.name)) yield* writeIndex([...index, entry]);
    }).pipe(lock.withPermits(1));

  const drop = (entry: CredentialEntry, secretName: string) =>
    Effect.gen(function* () {
      yield* secrets.remove(secretName).pipe(Effect.mapError(storage(`${entry.kind} ${entry.name}`)));
      const index = yield* readIndex;
      yield* writeIndex(index.filter((e) => !(e.kind === entry.kind && e.name === entry.name)));
    }).pipe(lock.withPermits(1));

  const requireRepo = (repo: string): Effect.Effect<void, CredentialError> =>
    isValidRepo(repo) ? Effect.void : Effect.fail(new CredentialError({ reason: "invalid-name", resource: `repo ${JSON.stringify(repo)}` }));

  const readValue = (secretName: string, resource: string) =>
    secrets.get(secretName).pipe(
      Effect.mapError(storage(resource)),
      Effect.map(Option.map((bytes) => decoder.decode(bytes))),
    );

  return CredentialStore.of({
    setProviderKey: (provider, value) => put({ kind: "provider", name: provider }, providerSecretName(provider), value),
    removeProviderKey: (provider) => drop({ kind: "provider", name: provider }, providerSecretName(provider)),
    setRepoToken: (repo, value) =>
      requireRepo(repo).pipe(Effect.flatMap(() => put({ kind: "repo", name: repo }, repoSecretName(repo), value))),
    removeRepoToken: (repo) =>
      requireRepo(repo).pipe(Effect.flatMap(() => drop({ kind: "repo", name: repo }, repoSecretName(repo)))),
    list: () => readIndex,
    sessionSecrets: ({ provider, repo }) =>
      Effect.gen(function* () {
        const key = yield* readValue(providerSecretName(provider), `provider ${provider}`);
        if (Option.isNone(key)) return yield* new CredentialError({ reason: "missing", resource: `provider ${provider}` });
        const out: Record<string, string> = { [PROVIDER_ENV[provider]]: key.value };
        if (repo !== undefined) {
          yield* requireRepo(repo);
          const token = yield* readValue(repoSecretName(repo), `repo ${repo}`);
          if (Option.isSome(token)) out[REPO_TOKEN_ENV] = token.value;
        }
        return out;
      }),
  });
});

export const layer = Layer.effect(CredentialStore, make);
