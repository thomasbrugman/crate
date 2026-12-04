import { describe, expect, it } from "vite-plus/test";
import {
  GatewayConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";

import {
  cloudBoxArchiveConfirmCopy,
  cloudBoxArchivePlan,
  cloudBoxArchiveStopToast,
  cloudBoxSessionIdFromTarget,
} from "./cloudBoxArchive.logic";

const gatewayTarget = new GatewayConnectionTarget({
  environmentId: EnvironmentId.make("env-box-1"),
  label: "box",
  httpBaseUrl: "http://127.0.0.1:3000/box/cs_abc123",
  wsBaseUrl: "ws://127.0.0.1:3000/box/cs_abc123",
});

describe("cloudBoxSessionIdFromTarget", () => {
  it("reads the session id from a gateway target's /box/ path", () => {
    expect(cloudBoxSessionIdFromTarget(gatewayTarget)).toBe("cs_abc123");
  });

  it("is null for a non-gateway target", () => {
    expect(
      cloudBoxSessionIdFromTarget(
        new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("env-1"),
          label: "local",
          httpBaseUrl: "http://127.0.0.1:3000",
          wsBaseUrl: "ws://127.0.0.1:3000",
        }),
      ),
    ).toBeNull();
    expect(cloudBoxSessionIdFromTarget(undefined)).toBeNull();
  });
});

describe("cloudBoxArchivePlan", () => {
  it("archives without stopping the Box on a plain confirm (checkbox starts off)", () => {
    expect(cloudBoxArchivePlan({ confirmed: true, stopBoxChecked: false })).toBe("archive-only");
  });

  it("stops the Box only when the checkbox is ticked", () => {
    expect(cloudBoxArchivePlan({ confirmed: true, stopBoxChecked: true })).toBe("archive-and-stop");
  });

  it("does nothing when cancelled", () => {
    expect(cloudBoxArchivePlan({ confirmed: false, stopBoxChecked: false })).toBe("skip");
    expect(cloudBoxArchivePlan({ confirmed: false, stopBoxChecked: true })).toBe("skip");
  });
});

describe("cloudBoxArchiveConfirmCopy", () => {
  it("says the Box keeps running and costs money, with the checkbox off by default", () => {
    const copy = cloudBoxArchiveConfirmCopy("My thread");
    expect(copy.message).toContain('Archive thread "My thread"?');
    expect(copy.message).toContain("keeps running and costs money until it is stopped");
    expect(copy.checkboxLabel).toBe("Stop the box too");
  });
});

describe("cloudBoxArchiveStopToast", () => {
  it("reports a stopped Box", () => {
    expect(cloudBoxArchiveStopToast("stopped")).toEqual({
      type: "success",
      title: "Thread archived and the box is stopped",
    });
  });

  it("a failed stop keeps the thread archived and points at the Settings list", () => {
    expect(cloudBoxArchiveStopToast("failed")).toEqual({
      type: "warning",
      title: "Thread archived, but the box is still running",
      description: "Stop it in Settings, Cloud box.",
    });
  });

  it("a failed stop shows the contract's message when the stop threw a CloudSessionError", () => {
    expect(cloudBoxArchiveStopToast("failed", "box is already stopped")).toEqual({
      type: "warning",
      title: "Thread archived, but the box is still running",
      description: "box is already stopped",
    });
  });
});
