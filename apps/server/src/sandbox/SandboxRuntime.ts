// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Composition root for the sandbox module (T6 4b). One place builds the provider, the snapshot
 * registry and journal, and the Box lifecycle under the server's state directory, and exposes
 * what the server needs: a start-time cleanup, a running-Box list and a stop action.
 *
 * Off unless UPSTASH_BOX_API_KEY is set: with no key, `createSandboxRuntime` returns undefined
 * and nothing here touches the network. With a key, the start-time cleanup only acts on ids
 * crate itself recorded (the journal and the Box registry); it never lists or bulk-deletes
 * anything on the account.
 */
import { join } from "node:path";

import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { checkpointBoxWorkingTree } from "./BoxCheckpoint.ts";
import { BoxLifecycle, type BoxLifecycleOptions, type BoxRecord } from "./BoxLifecycle.ts";
import { sweepSnapshots } from "./EnvironmentSetup.ts";
import { makeUpstashProvider, type CrateSandboxProvider } from "./SandboxProvider.ts";
import { SnapshotJournal } from "./SnapshotJournal.ts";
import { SnapshotRegistry } from "./SnapshotRegistry.ts";

export const SANDBOX_DIR_NAME = "sandbox";

/** T26d: how often the Box sweep (hard age cap, opt-in idle destroy) runs. */
export const BOX_SWEEP_INTERVAL = "5 minutes";

/**
 * T26d: one sweep round. Destroys by recorded id only (BoxLifecycle); a destroy the provider
 * refuses keeps the record, so the next round retries. The round itself never fails the loop:
 * a failure is logged with the error name (never a message, which could echo command output)
 * and the next round tries again.
 */
class BoxIdleSweepError extends Schema.TaggedError<BoxIdleSweepError>()("BoxIdleSweepError", {
  cause: Schema.Unknown,
}) {}

export const runBoxIdleSweep = (
  lifecycle: Pick<BoxLifecycle, "idleSweep">,
  onDestroyed?: (sessionId: string) => void,
): Effect.Effect<void> =>
  Effect.tryPromise({
    try: () => lifecycle.idleSweep(),
    catch: (cause) => new BoxIdleSweepError({ cause }),
  }).pipe(
    Effect.tap((destroyed) => {
      // T26e: a destroyed Box's gateway entry goes with it, or a swept Box keeps answering.
      // Only ids the sweep actually destroyed are reported; a refused destroy keeps its entry.
      // A throwing callback must not kill the loop: the next round still sweeps.
      let callbackFailures = 0;
      if (onDestroyed)
        for (const sessionId of destroyed) {
          try {
            onDestroyed(sessionId);
          } catch {
            callbackFailures += 1;
          }
        }
      return Effect.gen(function* () {
        if (callbackFailures > 0)
          yield* Effect.logWarning(
            "Cloud box sweep cleanup callback failed; the next round retries",
            { callbackFailures },
          );
        if (destroyed.length > 0)
          yield* Effect.logInfo("Cloud box sweep destroyed recorded boxes", {
            count: destroyed.length,
          });
      });
    }),
    Effect.catch((error) =>
      Effect.logWarning("Cloud box sweep failed; the next round retries", {
        error: error.cause instanceof Error ? error.cause.name : "unknown",
      }),
    ),
  );

/** T26d: the sweep on a timer, first run right away. Fork it scoped for the server's lifetime. */
export const boxIdleSweepLoop = (
  lifecycle: Pick<BoxLifecycle, "idleSweep">,
  options?: {
    readonly interval?: Duration.Input;
    /** T26e: called with each Box the sweep destroyed (the gateway drops its entry). */
    readonly onDestroyed?: (sessionId: string) => void;
  },
) =>
  runBoxIdleSweep(lifecycle, options?.onDestroyed).pipe(
    Effect.repeat(Schedule.spaced(options?.interval ?? BOX_SWEEP_INTERVAL)),
  );

export interface SandboxRuntime {
  readonly provider: CrateSandboxProvider;
  readonly registry: SnapshotRegistry;
  readonly journal: SnapshotJournal;
  readonly lifecycle: BoxLifecycle;
  /** Server start: delete journaled snapshots that are due, then reconnect recorded Boxes by id. */
  readonly startup: () => Promise<SandboxStartupReport>;
  /** Names and times only, never secrets. */
  readonly listBoxes: () => Promise<ReadonlyArray<BoxSummary>>;
  /** Destroys the session's Box (the UI stop button). False when no such Box is recorded. */
  readonly stopBox: (sessionId: string) => Promise<boolean>;
}

export interface BoxSummary {
  readonly sessionId: string;
  readonly repo: string;
  readonly branch: string;
  readonly state: BoxRecord["state"];
  readonly createdAt: number;
  readonly lastActivity: number;
}

export interface SandboxStartupReport {
  readonly sweep: "ok" | { readonly error: string };
  readonly boxes:
    | { readonly kept: number; readonly dropped: number; readonly errors: number }
    | { readonly error: string };
}

export interface SandboxRuntimeOptions {
  /** The server's state directory (ServerConfig.stateDir). Files go under `<stateDir>/sandbox`. */
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Tests pass a memory provider. Default: Upstash Box. */
  readonly provider?: CrateSandboxProvider;
  /** Is a turn or terminal running in the session Box? Idle destroy stays off without one. */
  readonly isBusy?: BoxLifecycleOptions["isBusy"];
  /**
   * T26g: checkpoint before a sweep destroy. Default: commit and push the working tree
   * (BoxCheckpoint). The stop button never checkpoints (BoxLifecycle.stop skips the hook).
   */
  readonly beforeDestroy?: BoxLifecycleOptions["beforeDestroy"];
}

export function isSandboxConfigured(env: SandboxRuntimeOptions["env"]): boolean {
  return (env.UPSTASH_BOX_API_KEY ?? "").trim() !== "";
}

const positiveNumber = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

export function createSandboxRuntime(options: SandboxRuntimeOptions): SandboxRuntime | undefined {
  if (!options.provider && !isSandboxConfigured(options.env)) return undefined;
  const provider = options.provider ?? makeUpstashProvider();
  const dir = join(options.stateDir, SANDBOX_DIR_NAME);
  const registry = new SnapshotRegistry(join(dir, "snapshots.json"));
  const journal = new SnapshotJournal(join(dir, "snapshots.journal.json"));

  // Idle destroy is opt-in (CRATE_IDLE_STOP_MINUTES) and needs a busy probe, which the session
  // integration supplies. Without one it stays off rather than destroy a Box blind. T26f: no
  // busy probe exists yet (SPEC addendum 9), so the option is inert - say so once instead of
  // ignoring it silently.
  const idleMinutes = positiveNumber(options.env.CRATE_IDLE_STOP_MINUTES);
  if (idleMinutes !== undefined && !options.isBusy) {
    console.warn(
      "crate: CRATE_IDLE_STOP_MINUTES is set but no busy probe is wired, so idle destroy stays off (SPEC addendum 9). The hard age cap still applies.",
    );
  }
  const maxHours = positiveNumber(options.env.CRATE_IDLE_STOP_MAX_HOURS);
  const lifecycle = new BoxLifecycle({
    provider,
    path: join(dir, "boxes.json"),
    ...(idleMinutes !== undefined && options.isBusy ? { idleStopMs: idleMinutes * 60_000 } : {}),
    ...(maxHours !== undefined ? { maxAgeMs: maxHours * 3_600_000 } : {}),
    ...(options.isBusy ? { isBusy: options.isBusy } : {}),
    beforeDestroy: options.beforeDestroy ?? checkpointBoxWorkingTree,
  });

  const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
  return {
    provider,
    registry,
    journal,
    lifecycle,
    startup: async () => {
      const sweep = await sweepSnapshots(provider, journal, { registry }).then(
        () => "ok" as const,
        (cause) => ({ error: message(cause) }),
      );
      const boxes = await lifecycle.reconcile().then(
        (r) => ({ kept: r.kept.length, dropped: r.dropped.length, errors: r.errors.length }),
        (cause) => ({ error: message(cause) }),
      );
      return { sweep, boxes };
    },
    listBoxes: async () =>
      (await lifecycle.list()).map((r) => ({
        sessionId: r.sessionId,
        repo: r.repo,
        branch: r.branch,
        state: r.state,
        createdAt: r.createdAt,
        lastActivity: r.lastActivity,
      })),
    stopBox: (sessionId) => lifecycle.stop(sessionId),
  };
}

const shared = new Map<string, SandboxRuntime>();

/**
 * The one runtime for a state directory. The start-up cleanup and the cloud session service both
 * call this, so they share one BoxLifecycle, SnapshotRegistry and SnapshotJournal and their
 * in-process locks cover every write to the same files. A start-up reconcile therefore cannot
 * overwrite a record `cloudSessions.start` just wrote. Without a Box key nothing is cached.
 */
export function sharedSandboxRuntime(
  options: Pick<SandboxRuntimeOptions, "stateDir" | "env">,
): SandboxRuntime | undefined {
  const existing = shared.get(options.stateDir);
  if (existing) return existing;
  const created = createSandboxRuntime(options);
  if (created) shared.set(options.stateDir, created);
  return created;
}
