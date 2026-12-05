import { CloudSessionError } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  CloudBoxStartGuard,
  cloudBoxCostWarningToast,
  cloudBoxStartFailureToast,
  cloudBoxStartOutcome,
  cloudBoxThrownMessage,
} from "./cloudBoxSend.logic";

const noSetup = { snapshotSetupAvailable: false } as const;
const withSetup = { snapshotSetupAvailable: true } as const;

describe("cloudBoxStartOutcome", () => {
  it("passes a started answer through with its ids and no warning", () => {
    expect(
      cloudBoxStartOutcome(
        { kind: "started", sessionId: "s1", boxId: "b1", startedAt: 1, workdir: "/workspace/repo" },
        noSetup,
      ),
    ).toEqual({
      kind: "started",
      sessionId: "s1",
      boxId: "b1",
      workdir: "/workspace/repo",
      costWarning: null,
    });
  });

  it("keeps the cost warning on a started answer", () => {
    const outcome = cloudBoxStartOutcome(
      {
        kind: "started",
        sessionId: "s1",
        boxId: "b1",
        startedAt: 1,
        workdir: "/workspace/repo",
        costWarning: { running: 4 },
      },
      noSetup,
    );
    expect(outcome).toEqual({
      kind: "started",
      sessionId: "s1",
      boxId: "b1",
      workdir: "/workspace/repo",
      costWarning: { running: 4 },
    });
  });

  it("maps harnessUnavailable to a message that names what can run", () => {
    const outcome = cloudBoxStartOutcome({ kind: "harnessUnavailable", harness: "codex" }, noSetup);
    expect(outcome).toMatchObject({
      kind: "blocked",
      title: "This provider cannot run in a cloud box yet",
      description: "Cloud boxes can run Claude Code and Codex.",
      action: null,
    });
  });

  it("maps missingKey to a Settings message naming the provider", () => {
    expect(
      cloudBoxStartOutcome({ kind: "missingKey", provider: "anthropic" }, noSetup),
    ).toMatchObject({
      kind: "blocked",
      title: "Add your Anthropic API key in Settings",
      action: "cloud-settings",
    });
    expect(cloudBoxStartOutcome({ kind: "missingKey", provider: "openai" }, noSetup)).toMatchObject(
      {
        kind: "blocked",
        title: "Add your OpenAI API key in Settings",
        action: "cloud-settings",
      },
    );
  });

  it("maps noSnapshot to a setup action only when setup exists", () => {
    expect(cloudBoxStartOutcome({ kind: "noSnapshot" }, noSetup)).toMatchObject({
      kind: "blocked",
      title: "This project has no environment snapshot yet",
      description: "Snapshot setup is not available yet.",
      action: null,
    });
    expect(cloudBoxStartOutcome({ kind: "noSnapshot" }, withSetup)).toMatchObject({
      kind: "blocked",
      title: "This project has no environment snapshot yet",
      action: "snapshot-setup",
    });
  });

  it("maps capReached to a count message pointing at Settings", () => {
    expect(cloudBoxStartOutcome({ kind: "capReached", cap: 5, running: 5 }, noSetup)).toMatchObject(
      {
        kind: "blocked",
        title: "5 of 5 cloud boxes are running",
        description: "Stop one in Settings, Cloud box.",
        action: "cloud-settings",
      },
    );
  });

  it("passes loginRequired through for the sign-in dialog", () => {
    expect(
      cloudBoxStartOutcome(
        {
          kind: "loginRequired",
          loginId: "l1",
          sessionId: "cs_login1",
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "ABCD-1234",
          expiresAt: 123_000,
        },
        noSetup,
      ),
    ).toEqual({
      kind: "loginRequired",
      loginId: "l1",
      sessionId: "cs_login1",
      verificationUrl: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
      expiresAt: 123_000,
    });
  });

  it("maps loginUnavailable to copy per reason, always with the API key fallback", () => {
    expect(
      cloudBoxStartOutcome({ kind: "loginUnavailable", reason: "device-code-disabled" }, noSetup),
    ).toEqual({
      kind: "blocked",
      title: "ChatGPT sign-in is not available",
      description:
        "Device-code sign-in is off for this ChatGPT account. Turn it on in the ChatGPT security settings, or add an OpenAI API key in Settings.",
      action: "cloud-settings",
    });
    expect(cloudBoxStartOutcome({ kind: "loginUnavailable", reason: "failed" }, noSetup)).toEqual({
      kind: "blocked",
      title: "ChatGPT sign-in is not available",
      description:
        "OpenAI could not start a sign-in. Try again, or add an OpenAI API key in Settings.",
      action: "cloud-settings",
    });
  });

  it("maps notConfigured to a host message naming the missing piece", () => {
    expect(
      cloudBoxStartOutcome({ kind: "notConfigured", reason: "box-key" }, noSetup),
    ).toMatchObject({
      kind: "blocked",
      title: "Cloud boxes are not set up on this host",
      description: "The Upstash Box API key is missing.",
      action: null,
    });
    expect(
      cloudBoxStartOutcome({ kind: "notConfigured", reason: "server-command" }, noSetup),
    ).toMatchObject({
      kind: "blocked",
      description: "No crate server command is configured for the box.",
      action: null,
    });
  });
});

describe("cloudBoxCostWarningToast", () => {
  it("names the running count", () => {
    expect(cloudBoxCostWarningToast(4)).toBe("4 boxes running, keep an eye on costs");
  });
});

describe("cloudBoxThrownMessage", () => {
  it.each([
    ["invalid-request", "The repository or branch name is not valid for a cloud box."],
    ["start-failed", "The cloud box could not be started. Nothing was left running."],
    [
      "stop-failed",
      "The cloud box could not be stopped. It is still listed, so you can try again.",
    ],
  ] as const)("shows the contract's fixed message for %s", (reason, message) => {
    expect(cloudBoxThrownMessage(new CloudSessionError({ reason }))).toBe(message);
  });

  it("returns null for errors it cannot name", () => {
    expect(cloudBoxThrownMessage(new Error("boom"))).toBeNull();
    expect(cloudBoxThrownMessage("boom")).toBeNull();
  });
});

describe("CloudBoxStartGuard", () => {
  it("rejects a second claim until released (double send never starts two Boxes)", () => {
    const ref = { current: false };
    const guard = new CloudBoxStartGuard(ref);
    expect(guard.tryClaim()).toBe(true);
    expect(guard.tryClaim()).toBe(false);
    guard.release();
    expect(guard.tryClaim()).toBe(true);
  });
});

describe("cloudBoxStartFailureToast", () => {
  it("reports the error when the Box was stopped after a failed start", () => {
    const toast = cloudBoxStartFailureToast({
      boxCleanedUp: true,
      errorMessage: "port already in use",
    });
    expect(toast.type).toBe("error");
    expect(toast.title).toBe("Could not start the cloud box");
    expect(toast.description).toBe("port already in use");
  });

  it("says a Box is still running when the cleanup stop failed too", () => {
    const toast = cloudBoxStartFailureToast({
      boxCleanedUp: false,
      errorMessage: "port already in use",
    });
    expect(toast.type).toBe("warning");
    expect(toast.title).toBe("Could not start the cloud box");
    expect(toast.description).toBe("A box is still running. Stop it in Settings, Cloud box.");
  });
});
