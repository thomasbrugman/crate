// @effect-diagnostics globalFetch:off processEnv:off
/**
 * Crate's seam over cloud sandboxes (ticket T2). Everything else in crate talks to
 * `CrateSandboxProvider`, never to opencoredev/sandbox-sdk directly, so providers can be swapped
 * and tests can use the in-memory provider.
 */
import { connectSandbox, createSandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";

export interface CrateRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CrateStartOptions {
  readonly name?: string;
  readonly cwd?: string;
  /** Non-secret process environment only. It is written to the box's process records in plain text. */
  readonly env?: Record<string, string>;
  /** Wait until this port accepts connections. */
  readonly readyPort?: number;
  readonly readyTimeoutMs?: number;
}

export interface CrateProcess {
  readonly name: string;
  logs(): Promise<string>;
  stop(): Promise<void>;
}

export interface CratePreview {
  readonly url: string;
  /** Headers every request to `url` must carry (Upstash uses a bearer header). */
  readonly headers: Record<string, string>;
}

export interface CrateBox {
  /**
   * The provider's box id (T6): BoxLifecycle records it so a restarted server can reconnect
   * to, or destroy, exactly the Boxes it created. Optional so minimal test fakes need not set it.
   */
  readonly id?: string;
  /** Start a long-running process and optionally wait for a port. */
  start(command: string, options?: CrateStartOptions): Promise<CrateProcess>;
  /** A reachable URL for a port inside the box. */
  preview(port: number): Promise<CratePreview>;
  run(command: string): Promise<CrateRunResult>;
  writeFile(path: string, contents: string): Promise<void>;
  readFile(path: string): Promise<string>;
  /**
   * Save the box state as a named snapshot and return its id.
   *
   * Throws when the box was created with secrets: a snapshot carries the creation-time
   * environment into every restore, so snapshotting a secret-carrying box would persist the
   * keys (verified on a real Upstash Box, December 2026). Also throws while a process runs:
   * a running secret process still holds its values on disk (T3-secrets-in-box).
   */
  snapshot(name: string): Promise<string>;
  /**
   * Pause the box: compute is released, the filesystem and the creation-time environment
   * survive, and every running process DIES (Upstash platform behavior, verified in the
   * pause/resume e2e). Idempotent: pausing an already-paused box is a no-op. Rejects when
   * the provider has no pause capability.
   *
   * WARNING: pausing a box that carries SDK secrets leaves a platform auto-snapshot behind
   * (named `sdk-v1-small-*`), and that auto-snapshot contains the secrets (restore verified
   * in the e2e). The caller must record that auto-snapshot's id and delete it, or never
   * pause secret-carrying boxes at all (the T6 idle policy destroys instead).
   */
  pause(): Promise<void>;
  /**
   * Resume a paused box. Processes from before the pause stay dead: whatever ran must be
   * started again (T6 resume handling). Idempotent: resuming a running box is a no-op.
   */
  resume(): Promise<void>;
  /**
   * Whether the seam considers this box paused. A command sent to a paused box wakes it
   * first (the platform's wake-on-command behavior, made deterministic at the seam), so
   * callers can observe the transition here.
   */
  readonly paused: boolean;
  /** Stop and delete the box. */
  destroy(): Promise<void>;
}

export interface CrateCreateOptions {
  /**
   * Secret values (API keys, tokens), by environment variable name. The SDK makes them available
   * to every command and process in the box and redacts their values from output and logs. Never
   * pass secrets through `CrateStartOptions.env`: that is written to disk in plain text.
   */
  readonly secrets?: Record<string, string>;
}

export interface CrateSandboxProvider {
  readonly name: string;
  create(options?: CrateCreateOptions): Promise<CrateBox>;
  /**
   * Create a new box from a snapshot id returned by `CrateBox.snapshot`. NOTE: a snapshot
   * carries its source box's creation-time environment, and a box restored from it inherits
   * those values (verified on a real Upstash Box, December 2026). Never snapshot a box that
   * was created with secrets; session boxes are restored from the clean setup snapshot, so
   * their own secrets are safe. Session secrets for the
   * new box go in `options`, exactly as with `create`.
   */
  fromSnapshot(id: string, options?: CrateCreateOptions): Promise<CrateBox>;
  /** Whether the provider still has this snapshot. */
  hasSnapshot(id: string): Promise<boolean>;
  /** Delete a snapshot. Unknown ids are ignored. */
  deleteSnapshot(id: string): Promise<void>;
  /**
   * Reattach to a box by its recorded id (T6 reconcile). Rejects when the provider no longer
   * has it. Pass the original secrets so they stay redacted in output.
   */
  connect?(id: string, options?: CrateCreateOptions): Promise<CrateBox>;
  /**
   * Every snapshot id on the account (T6 auto-pause sweep). READ-ONLY: callers must only ever
   * delete ids they journaled from a before/after diff, never the whole list.
   */
  listSnapshotIds?(): Promise<string[]>;
}

type SdkBox = Awaited<ReturnType<typeof createSandbox>>;

/** Native snapshot support of the underlying SDK box, or a seam-level equivalent. */
type SnapshotFn = (name: string) => Promise<string>;

export function wrapBox(
  box: SdkBox,
  snapshot: SnapshotFn,
  options: {
    fakePause?: { pause(): Promise<void>; resume(): Promise<void> };
    /** True when the box was created with SDK secrets: such a box can never be snapshotted. */
    hasSecrets?: boolean;
  } = {},
): CrateBox {
  const { fakePause, hasSecrets = false } = options;
  // A snapshot taken while a process runs can capture live secret material
  // (/tmp/.sandbox-sdk/procs/<name>/redact.sed, see T3-secrets-in-box), so refuse it.
  const running = new Set<string>();
  // Seam-local pause state. The platform can also auto-pause on its own idle timer, which
  // the seam cannot observe; that is safe, because the platform wakes a box on the next
  // request either way.
  let paused = false;
  const pauseCap = () => {
    const cap = (box as unknown as { pause?: () => Promise<void> }).pause;
    if (!fakePause && !cap) {
      throw new Error("this provider's boxes have no pause capability");
    }
    return cap;
  };
  const doResume = async () => {
    if (fakePause) {
      await fakePause.resume();
    } else {
      const cap = (box as unknown as { resume?: () => Promise<void> }).resume;
      if (!cap) {
        throw new Error("this provider's boxes have no pause capability");
      }
      await cap.call(box);
    }
    paused = false;
  };
  return {
    ...((box as unknown as { id?: string }).id !== undefined
      ? { id: (box as unknown as { id: string }).id }
      : {}),
    get paused() {
      return paused;
    },
    async start(command, options = {}) {
      if (paused) {
        // Wake-on-command: the platform would wake the box anyway; do it explicitly so the
        // seam's `paused` stays truthful.
        await doResume();
      }
      const handle = await box.start(command, {
        ...(options.name ? { name: options.name } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.readyPort ? { ready: { port: options.readyPort } } : {}),
        ...(options.readyTimeoutMs ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
      });
      running.add(handle.name);
      return {
        name: handle.name,
        logs: async () => (await handle.logs()).text,
        stop: async () => {
          await handle.stop();
          running.delete(handle.name);
        },
      };
    },
    async preview(port) {
      const preview = await box.preview(port);
      return { url: preview.url, headers: preview.headers ?? {} };
    },
    async run(command) {
      if (paused) {
        await doResume();
      }
      const result = await box.run(command);
      return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
    },
    async writeFile(path, contents) {
      await box.files.write(path, contents);
    },
    async readFile(path) {
      const data = await box.files.read(path);
      return typeof data === "string" ? data : new TextDecoder().decode(data);
    },
    snapshot: async (name) => {
      if (hasSecrets) {
        // A snapshot persists the creation-time environment into every restore: for a box
        // created with secrets that is a key leak. Enforced here for every provider.
        throw new Error(
          "refusing to snapshot a box created with secrets: the snapshot would carry them",
        );
      }
      if (running.size > 0) {
        throw new Error(
          `refusing to snapshot with ${running.size} process(es) still running: ${[...running].join(", ")}`,
        );
      }
      return snapshot(name);
    },
    // The sdk spreads a provider's capabilities onto the sandbox itself: a pausable box
    // has `pause()` and `resume()` as own methods (CapabilityMethods), not a namespace.
    pause: async () => {
      if (paused) {
        return;
      }
      const cap = pauseCap();
      if (fakePause) {
        await fakePause.pause();
      } else {
        await cap!.call(box);
      }
      paused = true;
      // The running-process registry is NOT cleared here: a pause can leave a process's
      // redact.sed behind on disk, so a later snapshot must still see those processes.
    },
    resume: async () => {
      if (!paused) {
        return;
      }
      await doResume();
    },
    destroy: () => box.destroy(),
  };
}

/**
 * In-process fake sandbox, for tests. The sandbox-sdk memory provider has no snapshot
 * capability, so snapshots are implemented at the seam: `snapshot` copies the box's files into
 * a named slot and `fromSnapshot` seeds a new box from a copy. Two boxes from one snapshot are
 * fully independent.
 */
export function makeMemoryProvider(): CrateSandboxProvider {
  const snapshots = new Map<string, Map<string, Uint8Array>>();
  const liveBoxes = new Map<string, CrateBox>();
  let nextSnapshot = 1;

  const createBox = async (
    options?: CrateCreateOptions,
    seed?: Map<string, Uint8Array>,
  ): Promise<CrateBox> => {
    const sdkBox = await createSandbox(
      memory(),
      options?.secrets ? { secrets: options.secrets } : {},
    );
    // The memory sandbox has no pause capability; fake the platform semantics so lifecycle
    // logic above the seam is testable in-process. The fake models state only: it does not
    // kill local child processes the way a real pause does. The seam owns wake-on-command.
    let pausedFlag = false;
    if (seed) {
      for (const [path, data] of seed) {
        await sdkBox.files.write(path, data.slice());
      }
    }
    const dumpFiles = async () => {
      const files = new Map<string, Uint8Array>();
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await sdkBox.files.list(dir)) {
          if (entry.type === "directory") {
            await walk(entry.path);
          } else {
            const data = await sdkBox.files.read(entry.path);
            files.set(entry.path, typeof data === "string" ? new TextEncoder().encode(data) : data);
          }
        }
      };
      // A box that never had a file written has no root node yet; that is an empty snapshot.
      await walk("/").catch(() => undefined);
      return files;
    };
    const wrapped = wrapBox(
      sdkBox,
      async (name) => {
        const id = `memory-snapshot-${nextSnapshot++}-${name}`;
        snapshots.set(id, await dumpFiles());
        return id;
      },
      {
        hasSecrets: Boolean(options?.secrets && Object.keys(options.secrets).length > 0),
        fakePause: {
          pause: async () => {
            pausedFlag = true;
          },
          resume: async () => {
            pausedFlag = false;
          },
        },
      },
    );
    if (wrapped.id) {
      const boxId = wrapped.id;
      liveBoxes.set(boxId, wrapped);
      const destroy = wrapped.destroy.bind(wrapped);
      wrapped.destroy = async () => {
        liveBoxes.delete(boxId);
        await destroy();
      };
    }
    return wrapped;
  };

  return {
    name: "memory",
    create: (options) => createBox(options),
    fromSnapshot: async (id, options) => {
      const seed = snapshots.get(id);
      if (!seed) {
        throw new Error(`unknown snapshot: ${id}`);
      }
      return createBox(options, seed);
    },
    hasSnapshot: async (id) => snapshots.has(id),
    deleteSnapshot: async (id) => {
      snapshots.delete(id);
    },
    connect: async (id) => {
      const box = liveBoxes.get(id);
      if (!box) {
        throw new Error(`box not found: ${id}`);
      }
      return box;
    },
    listSnapshotIds: async () => [...snapshots.keys()],
  };
}

/** Upstash Box, the first real provider. Reads UPSTASH_BOX_API_KEY from the environment. */
export function makeUpstashProvider(): CrateSandboxProvider {
  const createWith = async (input: { from?: string; secrets?: Record<string, string> }) => {
    const { upstash } = await import("@opencoredev/sandbox-sdk/upstash");
    const sdkBox = await createSandbox(upstash(), {
      ...(input.from ? { from: input.from } : {}),
      ...(input.secrets ? { secrets: input.secrets } : {}),
    });
    // The sandbox-sdk snapshot capability takes no name; the seam keeps `name` for the
    // host-side snapshot registry (T5), which maps snapshot keys to the returned ids.
    return wrapBox(sdkBox, async (_name) => (await sdkBox.snapshot()).id, {
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0),
    });
  };
  return {
    name: "upstash",
    connect: async (id, options) => {
      const { upstash } = await import("@opencoredev/sandbox-sdk/upstash");
      const sdkBox = await connectSandbox(upstash(), id, {
        ...(options?.secrets ? { secrets: options.secrets } : {}),
      });
      // A reconnected box is treated as secret-carrying: it can never be snapshotted.
      return wrapBox(sdkBox, async (_name) => (await sdkBox.snapshot()).id, { hasSecrets: true });
    },
    listSnapshotIds: async () => {
      const response = await fetch("https://us-east-1.box.upstash.com/v2/box/snapshots", {
        headers: { Authorization: `Bearer ${process.env.UPSTASH_BOX_API_KEY ?? ""}` },
      });
      if (!response.ok) {
        throw new Error(`listing snapshots failed: HTTP ${response.status}`);
      }
      const data = (await response.json()) as { snapshots?: Array<{ id: string }> | null };
      return (data.snapshots ?? []).map((entry) => entry.id);
    },
    create: (options) => createWith({ ...(options?.secrets ? { secrets: options.secrets } : {}) }),
    fromSnapshot: (id, options) =>
      createWith({ from: id, ...(options?.secrets ? { secrets: options.secrets } : {}) }),
    hasSnapshot: async (id) => {
      // The Upstash API has no snapshot lookup, so probe: create a throwaway box from the
      // snapshot and delete it right away. A missing snapshot throws.
      const { upstash } = await import("@opencoredev/sandbox-sdk/upstash");
      try {
        const probe = await createSandbox(upstash(), { from: id });
        await probe.destroy().catch(() => undefined);
        return true;
      } catch {
        return false;
      }
    },
    deleteSnapshot: async (id) => {
      if (typeof id !== "string" || id.trim() === "") {
        // Deleting EVERY snapshot is one omitted field away at this API; never allow it.
        throw new Error("deleteSnapshot needs a non-empty snapshot id");
      }
      // The sandbox-sdk's upstash provider has no snapshot-delete capability (its
      // deleteSnapshot is undefined, so a `?.` call would silently no-op). Upstash keeps
      // snapshots until they are explicitly deleted, so call @upstash/box directly.
      const { Box } = await import("@upstash/box");
      await Box.deleteSnapshots({
        ...(process.env.UPSTASH_BOX_API_KEY ? { apiKey: process.env.UPSTASH_BOX_API_KEY } : {}),
        snapshotIds: [id],
      });
    },
  };
}
