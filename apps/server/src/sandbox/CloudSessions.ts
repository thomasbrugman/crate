// @effect-diagnostics globalConsole:off globalTimers:off
/**
 * Ticket T25a (2/2): the server's cloud session service (design/T25-cloud-thread.md).
 *
 * Builds the sandbox runtime once, from the same env the start-up cleanup reads, and answers the
 * `cloudSessions.start` RPC through `startCloudSession`. Without UPSTASH_BOX_API_KEY nothing here
 * touches the network and the answer is `notConfigured`. The registry of started Boxes the gateway
 * resolves ids against lives here; mounting the gateway is the next PR.
 */
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { CloudSessionError } from "@t3tools/contracts";
import type {
  CloudBoxList,
  CloudBoxSummary,
  CloudSessionStartInput,
  CloudSessionStartResult,
  CloudSessionStopInput,
  CloudSessionStopResult,
} from "@t3tools/contracts";

import * as ServerConfig from "../config.ts";
import type { GatewayBox } from "./BoxGateway.ts";
import { startCloudSession, type CloudSessionStartDeps } from "./CloudSessionStart.ts";
import { isNotFound, type BoxRecord } from "./BoxLifecycle.ts";
import { CredentialStore, isValidRepo, type CredentialError } from "./CredentialStore.ts";
import { sharedSandboxRuntime, type SandboxRuntime } from "./SandboxRuntime.ts";
import { isSafeBranchName } from "./SessionStart.ts";

export class CloudSessions extends Context.Service<
  CloudSessions,
  {
    readonly start: (
      input: CloudSessionStartInput,
    ) => Effect.Effect<CloudSessionStartResult, CloudSessionError>;
    /** Recorded Boxes only, with the cap. Never lists the provider account. */
    readonly list: Effect.Effect<CloudBoxList, CloudSessionError>;
    /** Destroys one recorded Box by its id and verifies the provider no longer has it. */
    readonly stop: (
      input: CloudSessionStopInput,
    ) => Effect.Effect<CloudSessionStopResult, CloudSessionError>;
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

const DEFAULT_CAP = 5;
const DEFAULT_WARN_AT = 4;
const WARN_INTERVAL_MS = 60 * 60 * 1000;
const STATUS_TIMEOUT_MS = 5_000;

const positiveInt = (value: string | undefined): number | undefined => {
  const n = Number((value ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : undefined;
};

const errorNameOf = (cause: unknown): string => (cause instanceof Error ? cause.name : "unknown");

export interface CloudSessionsOptions {
  /** Starts are refused at this many running Boxes. Default 5 (`CRATE_BOX_CAP`). */
  readonly cap?: number | undefined;
  /** A start returns a cost warning at this many running Boxes, at most hourly. Default 4 (`CRATE_BOX_WARN_AT`). */
  readonly warnAt?: number | undefined;
  readonly statusTimeoutMs?: number | undefined;
  /** Tests replace the start module to count starts without building Boxes. */
  readonly startImpl?: typeof startCloudSession | undefined;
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
    CRATE_BOX_CAP: Config.String("CRATE_BOX_CAP").pipe(Config.withDefault("")),
    CRATE_BOX_WARN_AT: Config.String("CRATE_BOX_WARN_AT").pipe(Config.withDefault("")),
    CRATE_BOX_SERVER_COMMAND: Config.String("CRATE_BOX_SERVER_COMMAND").pipe(
      Config.withDefault(""),
    ),
  });
  const runtime = options.runtime ?? sharedSandboxRuntime({ stateDir: config.stateDir, env });
  const serverCommand = (options.serverCommand ?? env.CRATE_BOX_SERVER_COMMAND).trim();
  const cap = options.cap ?? positiveInt(env.CRATE_BOX_CAP) ?? DEFAULT_CAP;
  const warnAt = options.warnAt ?? positiveInt(env.CRATE_BOX_WARN_AT) ?? DEFAULT_WARN_AT;
  const statusTimeoutMs = options.statusTimeoutMs ?? STATUS_TIMEOUT_MS;
  // In memory: after a restart the first start at the warning level warns again.
  let lastWarnAt: number | undefined;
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

  const startOnce = Effect.fn("CloudSessions.startOnce")(function* (
    input: CloudSessionStartInput,
    activeRuntime: SandboxRuntime,
  ) {
    // Counted inside the start lock, so two starts cannot both pass the cap.
    const recorded = yield* Effect.tryPromise({
      try: () => activeRuntime.lifecycle.list(),
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    });
    const running = recorded.filter((record) => record.state === "running").length;
    if (running >= cap) {
      return { kind: "capReached", cap, running } satisfies CloudSessionStartResult;
    }
    const result = yield* Effect.tryPromise({
      try: () =>
        (options.startImpl ?? startCloudSession)(
          {
            provider: activeRuntime.provider,
            registry: activeRuntime.registry,
            journal: activeRuntime.journal,
            lifecycle: activeRuntime.lifecycle,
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
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    });
    if (result.kind !== "started") return result;
    const now = yield* Clock.currentTimeMillis;
    const runningNow = running + 1;
    if (
      runningNow >= warnAt &&
      (lastWarnAt === undefined || now - lastWarnAt >= WARN_INTERVAL_MS)
    ) {
      lastWarnAt = now;
      return { ...result, costWarning: { running: runningNow } };
    }
    return result;
  });

  // One start at a time: the cap check and the Box creation are one step.
  const startLock = Semaphore.makeUnsafe(1);

  const start: (typeof CloudSessions)["Service"]["start"] = (input) => {
    if (!isValidRepo(input.repo) || !isSafeBranchName(input.branch)) {
      return Effect.fail(new CloudSessionError({ reason: "invalid-request" }));
    }
    if (runtime === undefined) {
      return Effect.succeed({ kind: "notConfigured", reason: "box-key" });
    }
    return startLock
      .withPermits(1)(startOnce(input, runtime))
      .pipe(
        Effect.tapError((failure) =>
          Effect.logWarning("Cloud session start failed", { error: failure.errorName }),
        ),
        Effect.mapError(() => new CloudSessionError({ reason: "start-failed" })),
      );
  };

  /** The provider's answer for one recorded Box, or "unknown" when it cannot be reached in time. */
  const statusOf = async (
    active: SandboxRuntime,
    record: BoxRecord,
  ): Promise<CloudBoxSummary["status"]> => {
    const connect = active.provider.connect;
    if (!connect) return "unknown";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        connect.call(active.provider, record.boxId),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), statusTimeoutMs);
        }),
      ]);
      return record.state;
    } catch {
      return "unknown";
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const list: (typeof CloudSessions)["Service"]["list"] =
    runtime === undefined
      ? Effect.succeed({ boxes: [], cap, warnAt })
      : Effect.tryPromise({
          try: async () => {
            const recorded = await runtime.lifecycle.list();
            const boxesOut = await Promise.all(
              recorded.map(async (record): Promise<CloudBoxSummary> => ({
                sessionId: record.sessionId,
                repo: record.repo,
                branch: record.branch,
                startedAt: record.createdAt,
                status: await statusOf(runtime, record),
              })),
            );
            return {
              boxes: boxesOut.toSorted((x, y) => x.startedAt - y.startedAt),
              cap,
              warnAt,
            };
          },
          catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
        }).pipe(
          Effect.tapError((failure) =>
            Effect.logWarning("Cloud box list failed", { error: failure.errorName }),
          ),
          Effect.mapError(() => new CloudSessionError({ reason: "list-failed" })),
        );

  const stop: (typeof CloudSessions)["Service"]["stop"] = (input) => {
    if (runtime === undefined) return Effect.succeed({ kind: "notFound" });
    return Effect.tryPromise({
      try: async (): Promise<CloudSessionStopResult> => {
        const record = (await runtime.lifecycle.list()).find(
          (item) => item.sessionId === input.sessionId,
        );
        if (!record) return { kind: "notFound" };
        // Destroys through the recorded id only; an id the provider no longer has counts as gone.
        const gatewayEntry = boxes.get(record.sessionId);
        if (!(await runtime.lifecycle.stop(record.sessionId))) return { kind: "notFound" };
        boxes.delete(record.sessionId);
        // Verified, not assumed: the provider must no longer answer for the id. A Box that still
        // answers, or whose answer never comes, goes back on the books so it stays listed,
        // counted and stoppable, because it may still hold keys.
        const connect = runtime.provider.connect;
        if (connect) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const answer = await Promise.race([
            connect.call(runtime.provider, record.boxId).then(
              (box) => ({ kind: "answered" as const, box }),
              // Only "not found" proves the Box is gone; any other refusal keeps it on the books.
              (cause) =>
                isNotFound(cause) ? { kind: "gone" as const } : { kind: "unconfirmed" as const },
            ),
            new Promise<{ kind: "unconfirmed" }>((resolve) => {
              timer = setTimeout(() => resolve({ kind: "unconfirmed" }), statusTimeoutMs);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
          if (answer.kind !== "gone") {
            // register only reads the id (and destroys an untrackable Box); a timeout has no handle.
            const handle = answer.kind === "answered" ? answer.box : { id: record.boxId };
            await runtime.lifecycle.register(record.sessionId, handle as never, {
              repo: record.repo,
              branch: record.branch,
            });
            if (gatewayEntry) boxes.set(record.sessionId, gatewayEntry);
            throw new Error(
              answer.kind === "answered"
                ? "the provider still has the box"
                : "could not confirm the box is gone",
            );
          }
        }
        return { kind: "stopped" };
      },
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    }).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Cloud box stop failed", { error: failure.errorName }),
      ),
      Effect.mapError(() => new CloudSessionError({ reason: "stop-failed" })),
    );
  };

  return CloudSessions.of({ start, list, stop, resolveBox: (id) => boxes.get(id) });
});

export const layer = Layer.effect(CloudSessions, make());
