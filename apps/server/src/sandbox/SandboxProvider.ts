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
}

type SdkBox = Awaited<ReturnType<typeof createSandbox>>;

function wrapBox(box: SdkBox): CrateBox {
  return {
    async start(command, options = {}) {
      const handle = await box.start(command, {
        ...(options.name ? { name: options.name } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
        ...(options.readyPort ? { ready: { port: options.readyPort } } : {}),
        ...(options.readyTimeoutMs ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
      });
      return {
        name: handle.name,
        logs: async () => (await handle.logs()).text,
        stop: () => handle.stop(),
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
    destroy: () => box.destroy(),
  };
}

/** In-process fake sandbox, for tests. */
export function makeMemoryProvider(): CrateSandboxProvider {
  return {
    name: "memory",
    create: async (options) =>
      wrapBox(await createSandbox(memory(), options?.secrets ? { secrets: options.secrets } : {})),
  };
}

/** Upstash Box, the first real provider. Reads UPSTASH_BOX_API_KEY from the environment. */
export function makeUpstashProvider(): CrateSandboxProvider {
  return {
    name: "upstash",
    create: async (options) => {
      const { upstash } = await import("@opencoredev/sandbox-sdk/upstash");
      return wrapBox(
        await createSandbox(upstash(), options?.secrets ? { secrets: options.secrets } : {}),
      );
    },
  };
}
