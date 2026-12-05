// @effect-diagnostics globalConsole:off globalTimers:off globalFetch:off nodeBuiltinImport:off globalDate:off
// @effect-diagnostics runEffectInsideEffect:off - withStartLock bridges the promise-based
// setup/build paths onto the Effect start-lock semaphore on purpose; it shares no services.
/**
 * Ticket T25a (2/2): the server's cloud session service (design/T25-cloud-thread.md).
 *
 * Builds the sandbox runtime once, from the same env the start-up cleanup reads, and answers the
 * `cloudSessions.start` RPC through `startCloudSession`. Without UPSTASH_BOX_API_KEY nothing here
 * touches the network and the answer is `notConfigured`. The registry of started Boxes the gateway
 * resolves ids against lives here; mounting the gateway is the next PR.
 *
 * Ticket T26c adds `cloudSessions.reopen` (design/T26-running-boxes.md): after a Host restart the
 * gateway registry is empty, so a recorded Box is re-registered when its server answers the
 * derived credential, and its server is started again in place when it does not.
 *
 * Ticket T25c (design/T25c-setup-button.md) adds `cloudSessions.setup` (the standardized setup
 * prompt in a large Box, hands back only the t3.json) and `cloudSessions.buildSnapshot` (builds
 * the environment snapshot from the owner-approved t3.json), and wires the real key-parts
 * resolver into starts, so a start after a setup finds the snapshot the build registered.
 */
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { createHash, randomBytes } from "node:crypto";
import { CloudSessionError } from "@t3tools/contracts";
import packageJson from "../../package.json" with { type: "json" };
import type {
  CloudBoxList,
  CloudBoxSummary,
  CloudSessionBuildSnapshotInput,
  CloudSessionBuildSnapshotResult,
  CloudSessionCompleteLoginInput,
  CloudSessionCompleteLoginResult,
  CloudSessionReopenInput,
  CloudSessionReopenResult,
  CloudSessionSetupInput,
  CloudSessionSetupResult,
  CloudSessionStartInput,
  CloudSessionStartResult,
  CloudSessionStopInput,
  CloudSessionStopResult,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { BOX_SERVER_PORT, startServerInBox } from "./BoxEnvironment.ts";
import { buildUpstreamUrl, type GatewayBox } from "./BoxGateway.ts";
import {
  BOX_CREDENTIAL_HEADER,
  deriveBoxCredential,
  startCloudSession,
  type CloudSessionStartDeps,
} from "./CloudSessionStart.ts";
import { codexLoginOk, deviceLoginFailure } from "./BoxDeviceLogin.ts";
import { isNotFound, type BoxRecord, type BoxServerSpec } from "./BoxLifecycle.ts";
import {
  CredentialStore,
  isValidRepo,
  REPO_TOKEN_ENV,
  type CredentialError,
} from "./CredentialStore.ts";
import { setupEnvironment } from "./EnvironmentSetup.ts";
import { CRATE_SOURCE_REF, extractSetupScript, makeKeyPartsResolver } from "./KeyPartsResolver.ts";
import { runSetupForProject } from "./SetupRun.ts";
import type { CrateBox, CrateProcess } from "./SandboxProvider.ts";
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
    /**
     * T26c: bring a recorded Box back after a Host restart. Single-flight per session id: a
     * second reopen for a Box already being reopened waits for the first and returns its answer.
     */
    readonly reopen: (
      input: CloudSessionReopenInput,
    ) => Effect.Effect<CloudSessionReopenResult, CloudSessionError>;
    /**
     * T25c: run the standardized setup prompt in a large Box and hand back the t3.json, so the
     * owner can approve it. Builds nothing. Single-flight per repo+branch; counts against the cap.
     */
    readonly setup: (
      input: CloudSessionSetupInput,
    ) => Effect.Effect<CloudSessionSetupResult, CloudSessionError>;
    /**
     * T25c: build the environment snapshot from the t3.json the owner approved. The content is
     * validated (parseable, a Setup script with a command, size-capped) and built exactly as
     * shown, through the T5 secret-free two-Box build with the approved file as the overlay.
     */
    readonly buildSnapshot: (
      input: CloudSessionBuildSnapshotInput,
    ) => Effect.Effect<CloudSessionBuildSnapshotResult, CloudSessionError>;
    /**
     * T29: finish a start that answered `loginRequired` (design/T29-subscription-login.md).
     * Checks the login with `codex login status` (exit code only), then starts the crate
     * server and puts the Box on the gateway. A login that cannot complete destroys the Box.
     */
    readonly completeLogin: (
      input: CloudSessionCompleteLoginInput,
    ) => Effect.Effect<CloudSessionCompleteLoginResult, CloudSessionError>;
    /** The gateway's lookup: only Boxes this server started. */
    readonly resolveBox: (sessionId: string) => GatewayBox | undefined;
    /**
     * T26e: the sweep destroyed this Box, so its gateway entry goes too; without this a swept
     * Box keeps answering until the Host restarts. The Box record is already gone by then
     * (a failed destroy keeps the record and never reaches here). Touches nothing else.
     */
    readonly dropGatewayEntry: (sessionId: string) => void;
  }
>()("t3/sandbox/CloudSessions") {}

/** sha256 hex of a string, for the approved t3.json overlay's hash. */
const sha256Hex = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

interface StartFailure {
  readonly errorName: string;
}

const DEFAULT_CAP = 5;
const DEFAULT_WARN_AT = 4;
const WARN_INTERVAL_MS = 60 * 60 * 1000;
const STATUS_TIMEOUT_MS = 5_000;
/** The reopen health check gets the same 5 s the status probe gets (design/T26-running-boxes.md). */
const HEALTH_TIMEOUT_MS = 5_000;
/** Name of the host key in the server secret store (created on first use, 32 random bytes). */
const BOX_HOST_KEY_SECRET = "crate-box-credential-host-key";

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
  /**
   * T26c: the reopen health check. Answers true when the Box's crate server answers an
   * authenticated request with the derived credential. Tests inject it; the default does an
   * authenticated GET of /api/auth/session through the preview URL.
   */
  readonly probeBox?: ((box: CrateBox, credential: string) => Promise<boolean>) | undefined;
  /** T26c: tests replace the in-place server restart to count it without a real process. */
  readonly restartServerInBox?: typeof startServerInBox | undefined;
  /** T25c: tests replace the setup run to avoid an agent Box. */
  readonly setupImpl?: typeof runSetupForProject | undefined;
  /** T25c: tests replace the snapshot build to avoid the two-Box pipeline. */
  readonly setupEnvironmentImpl?: typeof setupEnvironment | undefined;
  /** T25c: tests replace the GitHub-reading resolver to stay off the network. */
  readonly resolveKeyParts?: CloudSessionStartDeps["resolveKeyParts"] | undefined;
  /** T29: tests replace the device-login begin, the status check and the failure classifier. */
  readonly beginLogin?: CloudSessionStartDeps["beginLogin"];
  readonly codexLoginOk?: ((box: CrateBox) => Promise<boolean>) | undefined;
  readonly deviceLoginFailure?:
    | ((process: import("./SandboxProvider.ts").CrateProcess) => Promise<"denied" | "expired" | "failed" | undefined>)
    | undefined;
}

/**
 * The default reopen probe (T26c): an authenticated GET of the session state. The Box's crate
 * server answers `authenticated: true` only for the credential in its creation-time environment,
 * so a host-key rotation shows up as unhealthy, never as a silent success. Any failure (server
 * down, timeout, bad status, no JSON) is simply "not answering".
 */
const probeBoxServer = async (
  box: CrateBox,
  credential: string,
  timeoutMs: number,
): Promise<boolean> => {
  try {
    const preview = await box.preview(BOX_SERVER_PORT);
    const url = buildUpstreamUrl(preview.url, "/api/auth/session");
    if (!url) return false;
    const response = await fetch(url, {
      headers: { ...preview.headers, [BOX_CREDENTIAL_HEADER]: credential },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const body: unknown = await response.json();
    return (
      typeof body === "object" &&
      body !== null &&
      (body as { authenticated?: unknown }).authenticated === true
    );
  } catch {
    return false;
  }
};

export const make = Effect.fn("CloudSessions.make")(function* (options: CloudSessionsOptions = {}) {
  const store = yield* CredentialStore;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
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

  // T26c: the host key is created on first use and never leaves the secret store. Memoized; a
  // failed read is not cached, so the next start or reopen tries again.
  let hostKeyPromise: Promise<Uint8Array> | undefined;
  const hostKey = (): Promise<Uint8Array> => {
    hostKeyPromise ??= runPromise(secretStore.getOrCreateRandom(BOX_HOST_KEY_SECRET, 32)).catch(
      (cause: unknown) => {
        hostKeyPromise = undefined;
        throw cause;
      },
    );
    return hostKeyPromise;
  };
  const credentialFor = async (sessionId: string): Promise<string> =>
    deriveBoxCredential(await hostKey(), sessionId);

  // T25c: the best-matching repo token for the resolver and the snapshot build, without
  // requiring a provider key (T24 scope rules, same as a session's).
  const tokenForRepo = async (repo: string): Promise<string | undefined> => {
    const found = await runPromise(store.repoToken({ repo }));
    return Option.isNone(found) ? undefined : found.value;
  };

  // T25c: the real key-parts resolver (design/T25c-setup-button.md). The provider account is
  // pinned by a hash of the Box key and the host by a stored random id, so a snapshot is never
  // shared across Box accounts or crate users. The crate build string changes with the server
  // version and the pinned crate source ref, so either change rebuilds the snapshot.
  let hostIdPromise: Promise<string> | undefined;
  const hostId = (): Promise<string> => {
    hostIdPromise ??= runPromise(secretStore.getOrCreateRandom("crate-box-host-id", 16))
      .then((bytes) => Buffer.from(bytes).toString("hex"))
      .catch((cause: unknown) => {
        hostIdPromise = undefined;
        throw cause;
      });
    return hostIdPromise;
  };
  const defaultResolveKeyParts: CloudSessionStartDeps["resolveKeyParts"] = async (repo, branch) => {
    const active = runtime;
    if (active === undefined) throw new Error("no sandbox runtime is configured");
    const resolver = makeKeyPartsResolver({
      identity: {
        provider: active.provider.name,
        providerAccount: sha256Hex(env.UPSTASH_BOX_API_KEY || active.provider.name).slice(0, 16),
        hostUser: await hostId(),
        crateBuild: `server-${packageJson.version}+crate-${CRATE_SOURCE_REF}`,
      },
      tokenForRepo,
    });
    return resolver(repo, branch);
  };
  const resolveKeyParts = options.resolveKeyParts ?? defaultResolveKeyParts;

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
            credentialFor,
            resolveKeyParts,
            loginMethod: () => runPromise(store.openaiLoginMethod()),
            ...(options.beginLogin ? { beginLogin: options.beginLogin } : {}),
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
    if (result.kind === "deviceLogin") {
      const loginId = `cl_${randomBytes(12).toString("hex")}`;
      pendingLogins.set(loginId, {
        sessionId: result.sessionId,
        boxId: result.boxId,
        workdir: result.workdir,
        startedAt: result.startedAt,
        server: result.server,
        box: result.box,
        process: result.login.process,
        expiresAt: result.login.expiresAt,
      });
      return {
        kind: "loginRequired",
        loginId,
        sessionId: result.sessionId,
        verificationUrl: result.login.verificationUrl,
        userCode: result.login.userCode,
        expiresAt: result.login.expiresAt,
      } satisfies CloudSessionStartResult;
    }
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

  // T29: device logins waiting for the owner's approval, by login id. In memory only: after a
  // Host restart the entry is gone and completeLogin answers notFound, and the sweep's
  // loginPending TTL (BoxLifecycle) destroys the Box within the code's lifetime.
  interface PendingLogin {
    readonly sessionId: string;
    readonly boxId: string;
    readonly workdir: string;
    readonly startedAt: number;
    readonly server: BoxServerSpec;
    readonly box: CrateBox;
    readonly process: CrateProcess;
    readonly expiresAt: number;
  }
  const pendingLogins = new Map<string, PendingLogin>();

  // One start at a time: the cap check and the Box creation are one step.
  const startLock = Semaphore.makeUnsafe(1);

  /**
   * Run promise-based work under the start lock, so a setup or a snapshot build cannot pass
   * the cap check while a start (or another setup/build) is between its own check and create.
   * The wrapped outcome rides the success channel, so a rejection is rethrown untouched.
   */
  const withStartLock = async <A>(work: () => Promise<A>): Promise<A> => {
    const outcome = await Effect.runPromise(
      startLock.withPermits(1)(
        // The outcome rides the success channel: a rejection is data here, rethrown below.
        Effect.promise(async () => {
          try {
            return { ok: true as const, value: await work() };
          } catch (cause) {
            return { ok: false as const, cause };
          }
        }),
      ),
    );
    if (!outcome.ok) throw outcome.cause;
    return outcome.value;
  };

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
                ...(record.holdsLogin ? { holdsLogin: true } : {}),
                ...(record.loginPending ? { loginPending: true } : {}),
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

  /** One reconnect attempt with the same timeout the status probe gets. */
  const connectRecorded = async (
    active: SandboxRuntime,
    record: BoxRecord,
  ): Promise<{ kind: "connected"; box: CrateBox } | { kind: "gone" } | { kind: "unreachable" }> => {
    const connect = active.provider.connect;
    if (!connect) return { kind: "unreachable" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    return await Promise.race([
      connect.call(active.provider, record.boxId).then(
        (box) => ({ kind: "connected" as const, box }),
        (cause: unknown): { kind: "gone" } | { kind: "unreachable" } =>
          isNotFound(cause) ? { kind: "gone" } : { kind: "unreachable" },
      ),
      new Promise<{ kind: "unreachable" }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "unreachable" }), statusTimeoutMs);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  };

  const probe =
    options.probeBox ??
    ((box: CrateBox, credential: string) => probeBoxServer(box, credential, HEALTH_TIMEOUT_MS));
  const restart = options.restartServerInBox ?? startServerInBox;

  /** T26c reopen, design/T26-running-boxes.md. Never logs the credential or a secret. */
  const reopenOnce = async (
    active: SandboxRuntime,
    sessionId: string,
  ): Promise<CloudSessionReopenResult> => {
    const record = (await active.lifecycle.list()).find((item) => item.sessionId === sessionId);
    if (!record) return { kind: "notFound" };
    const connected = await connectRecorded(active, record);
    if (connected.kind === "gone") {
      // Only a not-found answer proves the Box is gone: drop the record and the gateway entry.
      await active.lifecycle.drop(sessionId);
      boxes.delete(sessionId);
      return { kind: "gone" };
    }
    if (connected.kind === "unreachable") return { kind: "unreachable" };
    const box = connected.box;
    const credential = await credentialFor(sessionId);
    const markRunning = async () => {
      await active.lifecycle.markState(sessionId, "running");
      await active.lifecycle.touch(sessionId);
    };
    const addGateway = () =>
      boxes.set(sessionId, {
        preview: () => box.preview(BOX_SERVER_PORT),
        headers: { [BOX_CREDENTIAL_HEADER]: credential },
      });
    if (await probe(box, credential)) {
      // The server is alive: re-register the gateway entry (empty after a Host restart). A
      // running turn is not touched.
      addGateway();
      await markRunning();
      return { kind: "ready", restarted: false };
    }
    // The server died (provider pause, crash): start it again in the same Box with the recorded
    // spec. Secrets are not sent again; the Box keeps its creation-time environment. A record
    // from before T26c has no spec and cannot be restarted.
    const spec = record.server;
    if (!spec) return { kind: "unhealthy" };
    try {
      // The returned handle is dropped on purpose: the process belongs to the Box, not the host.
      await restart(box, {
        serverCommand: spec.command,
        cwd: spec.cwd,
        ...(spec.env ? { env: spec.env } : {}),
      });
    } catch {
      return { kind: "unhealthy" };
    }
    if (!(await probe(box, credential))) return { kind: "unhealthy" };
    addGateway();
    await markRunning();
    return { kind: "ready", restarted: true };
  };

  const checkLoginOk = options.codexLoginOk ?? codexLoginOk;
  const classifyLoginFailure = options.deviceLoginFailure ?? deviceLoginFailure;

  /** T29, design rule 1/4: a login that cannot complete destroys its Box by the handle crate created. */
  const completeLoginOnce = async (
    active: SandboxRuntime,
    loginId: string,
  ): Promise<CloudSessionCompleteLoginResult> => {
    const pending = pendingLogins.get(loginId);
    if (!pending) return { kind: "notFound" };
    const destroyAndForget = async (destroyBox = true) => {
      pendingLogins.delete(loginId);
      boxes.delete(pending.sessionId);
      await pending.process.stop().catch(() => undefined);
      if (!destroyBox) {
        await active.lifecycle.drop(pending.sessionId).catch(() => undefined);
        return;
      }
      try {
        await pending.box.destroy();
      } catch (cause) {
        if (!(cause instanceof Error && isNotFound(cause))) {
          // Keep the record: a Box whose destroy failed still exists (and after a completed
          // login it holds that login). While it stays loginPending the TTL sweep retries the
          // destroy; otherwise it stays on the owner's list, stoppable by id.
          console.warn(
            `crate: could not destroy cloud box ${pending.boxId} after a failed login (${errorNameOf(cause)}); delete it by this id`,
          );
          return;
        }
      }
      await active.lifecycle.drop(pending.sessionId).catch(() => undefined);
    };
    const record = (await active.lifecycle.list()).find(
      (item) => item.sessionId === pending.sessionId,
    );
    if (record === undefined) {
      // The owner stopped the Box (or the sweep reaped an expired one) while the login
      // waited, so the Box is already destroyed; only the bookkeeping is left.
      const reason = Date.now() > pending.expiresAt ? ("expired" as const) : ("stopped" as const);
      await destroyAndForget(false);
      return { kind: "loginFailed", reason };
    }
    if (Date.now() > pending.expiresAt) {
      await destroyAndForget();
      return { kind: "loginFailed", reason: "expired" };
    }
    if (!(await checkLoginOk(pending.box))) {
      const failure = await classifyLoginFailure(pending.process);
      if (failure === undefined) return { kind: "loginPending" };
      await destroyAndForget();
      return { kind: "loginFailed", reason: failure };
    }
    // The owner approved. Mark the record before the server start: if the start fails, the Box
    // is destroyed below and never left running with a login (design rule 4).
    await active.lifecycle.completeLogin(pending.sessionId, pending.server);
    try {
      await restart(pending.box, {
        serverCommand: pending.server.command,
        cwd: pending.server.cwd,
        ...(pending.server.env ? { env: pending.server.env } : {}),
      });
    } catch (cause) {
      await destroyAndForget();
      throw cause;
    }
    const credential = await credentialFor(pending.sessionId);
    boxes.set(pending.sessionId, {
      preview: () => pending.box.preview(BOX_SERVER_PORT),
      headers: { [BOX_CREDENTIAL_HEADER]: credential },
    });
    pendingLogins.delete(loginId);
    // The cost warning a plain start would have given, decided at completion time.
    const running = (await active.lifecycle.list()).filter(
      (item) => item.state === "running",
    ).length;
    const now = Date.now();
    if (running >= warnAt && (lastWarnAt === undefined || now - lastWarnAt >= WARN_INTERVAL_MS)) {
      lastWarnAt = now;
      return {
        kind: "started",
        sessionId: pending.sessionId,
        boxId: pending.boxId,
        startedAt: pending.startedAt,
        workdir: pending.workdir,
        costWarning: { running },
      };
    }
    return {
      kind: "started",
      sessionId: pending.sessionId,
      boxId: pending.boxId,
      startedAt: pending.startedAt,
      workdir: pending.workdir,
    };
  };

  // Single-flight per login id: two racing completions would both pass the pending check and
  // both restart the server in the same Box, and a failing one would destroy the other's Box.
  const completeLoginInFlight = new Map<string, Promise<CloudSessionCompleteLoginResult>>();
  const completeLogin: (typeof CloudSessions)["Service"]["completeLogin"] = (input) => {
    if (runtime === undefined) return Effect.succeed({ kind: "notFound" });
    const active = runtime;
    return Effect.tryPromise({
      try: () => {
        const existing = completeLoginInFlight.get(input.loginId);
        if (existing) return existing;
        const promise = completeLoginOnce(active, input.loginId);
        completeLoginInFlight.set(input.loginId, promise);
        promise.then(
          () => completeLoginInFlight.delete(input.loginId),
          () => completeLoginInFlight.delete(input.loginId),
        );
        return promise;
      },
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    }).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Cloud login completion failed", { error: failure.errorName }),
      ),
      Effect.mapError(() => new CloudSessionError({ reason: "login-failed" })),
    );
  };

  // Single-flight per session id: two racing reopens of a dead Box would otherwise both start
  // the server.
  const reopenInFlight = new Map<string, Promise<CloudSessionReopenResult>>();

  const reopen: (typeof CloudSessions)["Service"]["reopen"] = (input) => {
    if (runtime === undefined) return Effect.succeed({ kind: "notFound" });
    const active = runtime;
    return Effect.tryPromise({
      try: () => {
        const existing = reopenInFlight.get(input.sessionId);
        if (existing) return existing;
        const promise = reopenOnce(active, input.sessionId);
        reopenInFlight.set(input.sessionId, promise);
        promise.then(
          () => reopenInFlight.delete(input.sessionId),
          () => reopenInFlight.delete(input.sessionId),
        );
        return promise;
      },
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    }).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Cloud box reopen failed", { error: failure.errorName }),
      ),
      Effect.mapError(() => new CloudSessionError({ reason: "reopen-failed" })),
    );
  };

  // T25c: single-flight per repo+branch: two clicks share one agent Box, and the lifecycle
  // record inside it is what the cap and the sweep see while it runs.
  const setupInFlight = new Map<string, Promise<CloudSessionSetupResult>>();

  const setupOnce = async (input: CloudSessionSetupInput): Promise<CloudSessionSetupResult> => {
    const active = runtime;
    if (active === undefined) return { kind: "notConfigured", reason: "box-key" };
    // Under the start lock: the cap check and the Box creation (inside the setup run) are one
    // step, like a start's. The lock is held for the whole run because the create happens
    // inside it; the hold is bounded by the run's 20-minute wall-clock cap, and setups are
    // owner-triggered and rare.
    return withStartLock(async () => {
      const recorded = await active.lifecycle.list();
      const running = recorded.filter((record) => record.state === "running").length;
      if (running >= cap) return { kind: "capReached", cap, running };
      return (options.setupImpl ?? runSetupForProject)(
        {
          provider: active.provider,
          lifecycle: active.lifecycle,
          sessionSecrets,
        },
        {
          repo: input.repo,
          branch: input.branch,
          harness: input.harness,
          ...(input.repoVisibility ? { repoVisibility: input.repoVisibility } : {}),
        },
      );
    });
  };

  const setup: (typeof CloudSessions)["Service"]["setup"] = (input) => {
    if (!isValidRepo(input.repo) || !isSafeBranchName(input.branch)) {
      return Effect.fail(new CloudSessionError({ reason: "invalid-request" }));
    }
    if (runtime === undefined) {
      return Effect.succeed({ kind: "notConfigured", reason: "box-key" });
    }
    return Effect.tryPromise({
      try: () => {
        const flightKey = `${input.repo.toLowerCase()}#${input.branch}`;
        const existing = setupInFlight.get(flightKey);
        if (existing) return existing;
        const promise = setupOnce(input);
        setupInFlight.set(flightKey, promise);
        promise.then(
          () => setupInFlight.delete(flightKey),
          () => setupInFlight.delete(flightKey),
        );
        return promise;
      },
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    }).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Cloud setup failed", { error: failure.errorName }),
      ),
      Effect.mapError(() => new CloudSessionError({ reason: "setup-failed" })),
    );
  };

  // T25c: build the snapshot from the owner-approved t3.json. Validates the content first;
  // the build runs exactly what was shown (the overlay), never the committed file.
  const buildSnapshot: (typeof CloudSessions)["Service"]["buildSnapshot"] = (input) => {
    if (!isValidRepo(input.repo) || !isSafeBranchName(input.branch)) {
      return Effect.fail(new CloudSessionError({ reason: "invalid-request" }));
    }
    if (runtime === undefined) {
      return Effect.succeed({ kind: "notConfigured", reason: "box-key" });
    }
    const active = runtime;
    return Effect.tryPromise({
      try: async (): Promise<CloudSessionBuildSnapshotResult> => {
        if (input.t3Json.length > 64 * 1024) throw new Error("t3.json is too large");
        const setupScript = extractSetupScript(input.t3Json);
        if (setupScript === undefined) throw new Error("t3.json declares no Setup script");
        // Under the start lock: the cap check and the build Box's creation (inside
        // setupEnvironment) are one step, like a start's. The hold lasts the build (install
        // plus snapshot), and builds are owner-triggered and rare.
        return withStartLock(async () => {
          const recorded = await active.lifecycle.list();
          const running = recorded.filter((record) => record.state === "running").length;
          if (running >= cap) return { kind: "capReached", cap, running };
          const resolved = await resolveKeyParts(input.repo, input.branch);
          const gitToken = await tokenForRepo(input.repo);
          await (options.setupEnvironmentImpl ?? setupEnvironment)({
            provider: active.provider,
            registry: active.registry,
            // The approved content's hash, so the key covers exactly what the build writes in.
            keyParts: { ...resolved.keyParts, setupScriptHash: sha256Hex(input.t3Json) },
            ...(gitToken ? { gitToken } : {}),
            setupScript,
            t3JsonOverlay: input.t3Json,
            ...(active.journal ? { journal: active.journal } : {}),
          });
          return { kind: "built" } as const;
        });
      },
      catch: (cause): StartFailure => ({ errorName: errorNameOf(cause) }),
    }).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning("Cloud snapshot build failed", { error: failure.errorName }),
      ),
      Effect.mapError(() => new CloudSessionError({ reason: "setup-failed" })),
    );
  };

  return CloudSessions.of({
    start,
    list,
    stop,
    reopen,
    setup,
    buildSnapshot,
    completeLogin,
    resolveBox: (id) => boxes.get(id),
    dropGatewayEntry: (id) => void boxes.delete(id),
  });
});

export const layer = Layer.effect(CloudSessions, make());
