import { describe, expect, it } from "vite-plus/test";

import { loginHarnesses } from "./HarnessLogin.ts";
import type { CrateBox } from "./SandboxProvider.ts";

const boxWith = (result: { ok: boolean; stdout?: string; stderr?: string }, ran: string[]) =>
  ({
    run: async (command: string) => {
      ran.push(command);
      return { stdout: "", stderr: "", ...result };
    },
  }) as unknown as CrateBox;

describe("loginHarnesses", () => {
  it("logs Codex in only when an OpenAI key is a session secret", async () => {
    const ran: string[] = [];
    expect(await loginHarnesses(boxWith({ ok: true }, ran), { ANTHROPIC_API_KEY: "a" })).toEqual(
      [],
    );
    expect(ran).toEqual([]);
    expect(await loginHarnesses(boxWith({ ok: true }, ran), { OPENAI_API_KEY: "o" })).toEqual([
      "codex",
    ]);
    expect(ran).toEqual(["printenv OPENAI_API_KEY | codex login --with-api-key"]);
  });

  it("skips an empty key", async () => {
    const ran: string[] = [];
    expect(await loginHarnesses(boxWith({ ok: true }, ran), { OPENAI_API_KEY: "" })).toEqual([]);
    expect(ran).toEqual([]);
  });

  it("fails without echoing the command output, which could carry the key", async () => {
    const ran: string[] = [];
    const box = boxWith({ ok: false, stderr: "bad key sk-leaky-789" }, ran);
    const error = await loginHarnesses(box, { OPENAI_API_KEY: "sk-leaky-789" }).catch(
      (e: Error) => e,
    );
    expect((error as Error).message).toBe("codex login failed (output withheld)");
  });
});
