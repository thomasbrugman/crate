/**
 * Crate's seam over cloud sandboxes (ticket T2). Everything else in crate talks to
 * `CrateSandboxProvider`, never to opencoredev/sandbox-sdk directly, so providers can be swapped
 * and tests can use the in-memory provider.
 */
import { createSandbox } from "@opencoredev/sandbox-sdk";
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
  /** Start a long-running process and optionally wait for a port. */
  start(command: string, options?: CrateStartOptions): Promise<CrateProcess>;
  /** A reachable URL for a port inside the box. */
  preview(port: number): Promise<CratePreview>;
  run(command: string): Promise<CrateRunResult>;
  writeFile(path: string, contents: string): Promise<void>;
  readFile(path: string): Promise<string>;
  /**
   * Save the box state as a named snapshot and return its id. Take a snapshot only with no
   * process running: a running secret process still holds its values on disk (T3-secrets-in-box).
   */
  snapshot(name: string): Promise<string>;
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
}

type SdkBox = Awaited<ReturnType<typeof createSandbox>>;

/** Native snapshot support of the underlying SDK box, or a seam-level equivalent. */
type SnapshotFn = (name: string) => Promise<string>;

function wrapBox(box: SdkBox, snapshot: SnapshotFn): CrateBox {
  // A snapshot taken while a process runs can capture live secret material
  // (/tmp/.sandbox-sdk/procs/<name>/redact.sed, see T3-secrets-in-box), so refuse it.
  const running = new Set<string>();
  return {
    async start(command, options = {}) {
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
      if (running.size > 0) {
        throw new Error(
          `refusing to snapshot with ${running.size} process(es) still running: ${[...running].join(", ")}`,
        );
      }
      return snapshot(name);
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
  let nextSnapshot = 1;

  const createBox = async (
    options?: CrateCreateOptions,
    seed?: Map<string, Uint8Array>,
  ): Promise<CrateBox> => {
    const sdkBox = await createSandbox(
      memory(),
      options?.secrets ? { secrets: options.secrets } : {},
    );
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
    return wrapBox(sdkBox, async (name) => {
      const id = `memory-snapshot-${nextSnapshot++}-${name}`;
      snapshots.set(id, await dumpFiles());
      return id;
    });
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
    return wrapBox(sdkBox, async (_name) => (await sdkBox.snapshot()).id);
  };
  return {
    name: "upstash",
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
