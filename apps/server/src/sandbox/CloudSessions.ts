// @effect-diagnostics globalConsole:off
/**
 * Ticket T25a (2/2): the server's cloud session service (design/T25-cloud-thread.md).
 *
 * Builds the sandbox runtime once, from the same env the start-up cleanup reads, and answers the
 * `cloudSessions.start` RPC through `startCloudSession`. Without UPSTASH_BOX_API_KEY nothing here
 * touches the network and the answer is `notConfigured`. The registry of started Boxes the gateway
 * resolves ids against lives here; mounting the gateway is the next PR.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CloudSessionError } from "@t3tools/contracts";
import type { CloudSessionStartInput, CloudSessionStartResult } from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import type { GatewayBox } from "./BoxGateway.ts";
import { startCloudSession, type CloudSessionStartDeps } from "./CloudSessionStart.ts";
import { CredentialStore, isValidRepo, type CredentialError } from "./CredentialStore.ts";
import { sharedSandboxRuntime, type SandboxRuntime } from "./SandboxRuntime.ts";
import { isSafeBranchName } from "./SessionStart.ts";

export class CloudSessions extends Context.Service<
  CloudSessions,
  {
    readonly start: (
      input: CloudSessionStartInput,
    ) => Effect.Effect<CloudSessionStartResult, CloudSessionError>;
    /** The gateway's lookup: only Boxes this server started. */
    readonly resolveBox: (sessionId: string) => GatewayBox | undefined;
  }
>()("t3/sandbox/CloudSessions") {}

/**
 * Snapshots are created by the setup button (T25c), which also records what is needed to derive
 * the key parts. Until then the registry is empty and `startCloudSession` answers `noSnapshot`
 * before this is called, so reaching it means a registry entry this build cannot use.
 */
const unresolvableKeyParts: CloudSessionStartDeps["resolveKeyParts"] = () =>
  Promise.reject(new Error("no snapshot builder is wired yet"));

interface StartFailure {
  readonly errorName: string;
}

export interface CloudSessionsOptions {
  /** Tests pass a runtime built on the in-memory provider. */
  readonly runtime?: SandboxRuntime | undefined;
  readonly serverCommand?: string | undefined;
}

export const make = Effect.fn("CloudSessions.make")(function* (options: CloudSessionsOptions = {}) {
  const store = yield* CredentialStore;
  const config = yield* ServerConfig.ServerConfig;
  const env = yield* Config.all({
    UPSTASH_BOX_API_KEY: Config.String("UPSTASH_BOX_API_KEY").pipe(Config.withDefault("")),
    CRATE_IDLE_STOP_MINUTES: Config.String("CRATE_IDLE_STOP_MINUTES").pipe(Config.withDefault("")),
    CRATE_IDLE_STOP_MAX_HOURS: Config.String("CRATE_IDLE_STOP_MAX_HOURS").pipe(
      Config.withDefault(""),
    ),
    CRATE_BOX_SERVER_COMMAND: Config.String("CRATE_BOX_SERVER_COMMAND").pipe(
      Config.withDefault(""),
    ),
  });
  const runtime = options.runtime ?? sharedSandboxRuntime({ stateDir: config.stateDir, env });
  const serverCommand = (options.serverCommand ?? env.CRATE_BOX_SERVER_COMMAND).trim();
  const boxes = new Map<string, GatewayBox>();
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());

  // The store's failure is handed to the start module as a plain rejection, not wrapped in the
  // runtime's own failure type, so `missingKey` is an answer and never a thrown error.
  const sessionSecrets: CloudSessionStartDeps["sessionSecrets"] = async (input) => {
    const outcome = await runPromise(
      store.sessionSecrets(input).pipe(
        Effect.match({
          onFailure: (error: CredentialError) => ({ ok: false as const, error }),
          onSuccess: (value) => ({ ok: true as const, value }),
        }),
      ),
    );
    if (outcome.ok) return outcome.value;
    throw outcome.error;
  };

  const start: (typeof CloudSessions)["Service"]["start"] = (input) => {
    if (!isValidRepo(input.repo) || !isSafeBranchName(input.branch)) {
      return Effect.fail(new CloudSessionError({ reason: "invalid-request" }));
    }
    if (runtime === undefined) {
      return Effect.succeed({ kind: "notConfigured", reason: "box-key" });
    }
    return Effect.tryPromise({
      try: () =>
        startCloudSession(
          {
            provider: runtime.provider,
            registry: runtime.registry,
            journal: runtime.journal,
            lifecycle: runtime.lifecycle,
            gateway: {
              add: (id, box) => void boxes.set(id, box),
              remove: (id) => void boxes.delete(id),
            },
            sessionSecrets,
            resolveKeyParts: unresolvableKeyParts,
            serverCommand: serverCommand === "" ? undefined : serverCommand,
          },
          {
            repo: input.repo,
            branch: input.branch,
            harness: input.harness,
            ...(input.repoVisibility ? { repoVisibility: input.repoVisibility } : {}),
          },
        ),
      // The error name only: a message can echo command output.
      catch: (cause): StartFailure => ({
        errorName: cause instanceof Error ? cause.name : "unknown",
      }),
    }).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Cloud session start failed", { error: failure.errorName }),
      ),
      Effect.mapError(() => new CloudSessionError({ reason: "start-failed" })),
    );
  };

  return CloudSessions.of({ start, resolveBox: (id) => boxes.get(id) });
});

export const layer = Layer.effect(CloudSessions, make());
