// @effect-diagnostics nodeBuiltinImport:off
import { describe, expect, it } from "vite-plus/test";

import {
  beginCodexDeviceLogin,
  codexLoginOk,
  deviceLoginFailure,
  DeviceLoginError,
  parseDeviceLoginOutput,
} from "./BoxDeviceLogin.ts";
import type { CrateBox, CrateProcess, CrateRunResult } from "./SandboxProvider.ts";

const processWith = (logs: string): CrateProcess => ({
  name: "codex-login",
  logs: async () => logs,
  stop: async () => undefined,
});

/** A minimal Box whose `start` returns a process with these logs and whose `run` answers `runResult`. */
const boxWith = (logs: string, runResult: CrateRunResult): CrateBox => ({
  id: "box-login",
  start: async () => processWith(logs),
  preview: async () => ({ url: "https://preview.example", headers: {} }),
  run: async () => runResult,
  writeFile: async () => undefined,
  readFile: async () => {
    throw new Error("no reads");
  },
  snapshot: async () => {
    throw new Error("never snapshot");
  },
  paused: false,
  pause: async () => undefined,
  resume: async () => undefined,
  destroy: async () => undefined,
});

describe("parseDeviceLoginOutput", () => {
  it("finds the first https URL and a hyphenated code", () => {
    expect(
      parseDeviceLoginOutput(
        "To authenticate, open https://auth.openai.com/codex/device\nand enter code ABCD-1234\n",
      ),
    ).toEqual({ verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" });
  });

  it("accepts a labeled plain code", () => {
    expect(
      parseDeviceLoginOutput("Visit https://auth.openai.com/activate and enter code: WXYZ6789"),
    ).toEqual({ verificationUrl: "https://auth.openai.com/activate", userCode: "WXYZ6789" });
  });

  const REAL_CODEX_0_172_0 =
    "\nWelcome to Codex [v0.172.0]\nOpenAI's command-line coding agent\n\nFollow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   KNJH-RMNE2\n\nContinue only if you started this login in Codex. If a website or another person gave you this code, cancel.\n\n";

  it("reads the code from the real Codex 0.172.0 output, not the word before it", () => {
    expect(parseDeviceLoginOutput(REAL_CODEX_0_172_0)).toEqual({
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "KNJH-RMNE2",
    });
  });

  it("strips terminal color codes around the URL and code", () => {
    const colored = REAL_CODEX_0_172_0.replace(
      "https://auth.openai.com/codex/device",
      "\u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
    ).replace("KNJH-RMNE2", "\u001b[94mKNJH-RMNE2\u001b[0m");
    expect(parseDeviceLoginOutput(colored)).toEqual({
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "KNJH-RMNE2",
    });
  });

  it("does not take a plain word after the label for the code", () => {
    expect(
      parseDeviceLoginOutput(
        "open https://auth.openai.com/codex/device device code authorization:",
      ),
    ).toBeNull();
  });

  it("answers null without a URL or without a code", () => {
    expect(parseDeviceLoginOutput("enter code ABCD-1234")).toBeNull();
    expect(parseDeviceLoginOutput("open https://auth.openai.com/codex/device")).toBeNull();
    expect(parseDeviceLoginOutput("")).toBeNull();
  });
});

describe("beginCodexDeviceLogin", () => {
  it("hands back the URL and code the CLI prints, with a 15 minute expiry", async () => {
    let now = 10_000;
    const begin = await beginCodexDeviceLogin(
      boxWith(
        "To authenticate, open https://auth.openai.com/codex/device and enter code ABCD-1234",
        { ok: true, stdout: "", stderr: "" },
      ),
      { now: () => now },
    );
    expect(begin.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(begin.userCode).toBe("ABCD-1234");
    expect(begin.expiresAt).toBe(10_000 + 15 * 60 * 1000);
  });

  it("a disabled device code is its own answer, with no output in the error", async () => {
    const error = await beginCodexDeviceLogin(
      boxWith("Error: device code sign-in is disabled for this account. Enable it in settings.", {
        ok: false,
        stdout: "",
        stderr: "disabled",
      }),
    ).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(DeviceLoginError);
    expect((error as DeviceLoginError).reason).toBe("device-code-disabled");
    expect(JSON.stringify(error)).not.toContain("account");
  });

  it("times out when the CLI never prints a code", async () => {
    let now = 0;
    const error = await beginCodexDeviceLogin(boxWith("", { ok: true, stdout: "", stderr: "" }), {
      timeoutMs: 1_000,
      now: () => (now += 600),
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(DeviceLoginError);
    expect((error as DeviceLoginError).reason).toBe("failed");
  });
});

describe("codexLoginOk", () => {
  it("reads the exit code only, and a failed run is not a login", async () => {
    await expect(
      codexLoginOk(boxWith("", { ok: true, stdout: "Logged in as someone", stderr: "" })),
    ).resolves.toBe(true);
    await expect(
      codexLoginOk(boxWith("", { ok: false, stdout: "", stderr: "not logged in" })),
    ).resolves.toBe(false);
  });
});

describe("deviceLoginFailure", () => {
  it("names a denial and an expiry, and stays quiet while the CLI waits", async () => {
    await expect(deviceLoginFailure(processWith("The user denied the request"))).resolves.toBe(
      "denied",
    );
    await expect(deviceLoginFailure(processWith("The device code expired"))).resolves.toBe(
      "expired",
    );
    await expect(deviceLoginFailure(processWith("Waiting for authentication..."))).resolves.toBe(
      undefined,
    );
  });
});
