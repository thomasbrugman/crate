/**
 * Ticket T3, step 1: a Box that runs its own crate server (design option A,
 * docs/crate/design/T3-session-in-box.md). The host creates the box, starts the server with the
 * secrets as SDK secrets (redacted from logs, never plain process env), waits for the port and
 * returns where to reach it.
 */
import type {
  CrateBox,
  CratePreview,
  CrateProcess,
  CrateSandboxProvider,
} from "./SandboxProvider.ts";

export const BOX_SERVER_PORT = 3773;

export interface BoxEnvironmentOptions {
  readonly provider: CrateSandboxProvider;
  /** Command that starts the crate server inside the box, listening on BOX_SERVER_PORT. */
  readonly serverCommand: string;
  /** Working directory inside the box (the repo checkout). */
  readonly cwd?: string;
  /** API keys and tokens. Handed to the box as SDK secrets (redacted from logs), never as plain env. */
  readonly secrets?: Record<string, string>;
  readonly readyTimeoutMs?: number;
}

export interface BoxEnvironment {
  readonly provider: string;
  readonly preview: CratePreview;
  logs(): Promise<string>;
  /** Stop the server and delete the box. */
  stop(): Promise<void>;
}

/** Start the crate server in a box the caller already created (e.g. one from a snapshot). */
export async function startServerInBox(
  box: CrateBox,
  options: {
    serverCommand: string;
    cwd?: string;
    readyTimeoutMs?: number;
    /** Non-secret process env for the server (and every git child it spawns). PORT is always set by us. */
    env?: Record<string, string>;
  },
): Promise<{ preview: CratePreview; logs(): Promise<string>; stop(): Promise<void> }> {
  let server: CrateProcess | undefined;
  try {
    server = await box.start(options.serverCommand, {
      name: "crate-server",
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: { ...options.env, PORT: String(BOX_SERVER_PORT) },
      readyPort: BOX_SERVER_PORT,
      readyTimeoutMs: options.readyTimeoutMs ?? 60_000,
    });
    const preview = await box.preview(BOX_SERVER_PORT);
    const started = server;
    return {
      preview,
      logs: () => started.logs(),
      stop: async () => {
        await started.stop().catch(() => undefined);
      },
    };
  } catch (cause) {
    await server?.stop().catch(() => undefined);
    throw cause;
  }
}

export async function startBoxEnvironment(options: BoxEnvironmentOptions): Promise<BoxEnvironment> {
  const box: CrateBox = await options.provider.create(
    options.secrets ? { secrets: options.secrets } : {},
  );
  try {
    const server = await startServerInBox(box, options);
    return {
      provider: options.provider.name,
      preview: server.preview,
      logs: server.logs,
      stop: async () => {
        await server.stop();
        await box.destroy();
      },
    };
  } catch (cause) {
    await box.destroy().catch(() => undefined);
    throw cause;
  }
}
