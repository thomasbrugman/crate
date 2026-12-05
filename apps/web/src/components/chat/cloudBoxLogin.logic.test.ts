import { describe, expect, it } from "vite-plus/test";

import {
  cloudBoxLoginExpiredStep,
  cloudBoxLoginExpiryText,
  cloudBoxLoginStep,
} from "./cloudBoxLogin.logic";

const started = {
  kind: "started" as const,
  sessionId: "cs_1",
  boxId: "box_1",
  startedAt: 1,
  workdir: "/work/repo",
};

describe("cloudBoxLoginStep", () => {
  it("passes a started answer through for the start flow", () => {
    expect(cloudBoxLoginStep(started)).toEqual({ kind: "started", result: started });
  });

  it("keeps polling while the owner has not approved", () => {
    expect(cloudBoxLoginStep({ kind: "loginPending" })).toEqual({ kind: "poll" });
  });

  it("treats a lost login as its own message", () => {
    expect(cloudBoxLoginStep({ kind: "notFound" })).toEqual({
      kind: "failed",
      title: "The sign-in is gone",
      description: "The box already stopped or the host restarted. Start the cloud box again.",
    });
  });

  it("maps every loginFailed reason to an honest message", () => {
    expect(cloudBoxLoginStep({ kind: "loginFailed", reason: "expired" })).toEqual({
      kind: "failed",
      title: "The sign-in code expired",
      description: "Start the cloud box again for a new code.",
    });
    expect(cloudBoxLoginStep({ kind: "loginFailed", reason: "denied" })).toEqual({
      kind: "failed",
      title: "The sign-in was refused",
      description: "Start the cloud box again to get a new code.",
    });
    expect(cloudBoxLoginStep({ kind: "loginFailed", reason: "stopped" })).toEqual({
      kind: "failed",
      title: "The box was stopped during sign-in",
      description: "Start the cloud box again to sign in.",
    });
    expect(cloudBoxLoginStep({ kind: "loginFailed", reason: "failed" })).toEqual({
      kind: "failed",
      title: "The sign-in failed",
      description:
        "Start the cloud box again. If this keeps failing, check the ChatGPT sign-in in your browser.",
    });
  });

  it("uses the same copy for a locally expired code as for the server's expired", () => {
    expect(cloudBoxLoginExpiredStep()).toEqual(
      cloudBoxLoginStep({ kind: "loginFailed", reason: "expired" }),
    );
  });
});

describe("cloudBoxLoginExpiryText", () => {
  it("rounds up to whole minutes", () => {
    expect(cloudBoxLoginExpiryText(1_000_000, 1_000_000 - 61_000)).toBe(
      "The code expires in 2 minutes.",
    );
  });

  it("says less than a minute at and under one minute, including past expiry", () => {
    expect(cloudBoxLoginExpiryText(1_000_000, 1_000_000 - 59_000)).toBe(
      "The code expires in less than a minute.",
    );
    expect(cloudBoxLoginExpiryText(1_000_000, 1_000_000 + 5_000)).toBe(
      "The code expires in less than a minute.",
    );
  });
});
