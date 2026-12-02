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

export interface CrateBox {
  run(command: string): Promise<CrateRunResult>;
  writeFile(path: string, contents: string): Promise<void>;
  readFile(path: string): Promise<string>;
  /** Stop and delete the box. */
  destroy(): Promise<void>;
}

export interface CrateSandboxProvider {
  readonly name: string;
  create(): Promise<CrateBox>;
}

type SdkBox = Awaited<ReturnType<typeof createSandbox>>;

function wrapBox(box: SdkBox): CrateBox {
  return {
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
    create: async () => wrapBox(await createSandbox(memory())),
  };
}

/** Upstash Box, the first real provider. Reads UPSTASH_BOX_API_KEY from the environment. */
export function makeUpstashProvider(): CrateSandboxProvider {
  return {
    name: "upstash",
    create: async () => {
      const { upstash } = await import("@opencoredev/sandbox-sdk/upstash");
      return wrapBox(await createSandbox(upstash()));
    },
  };
}
