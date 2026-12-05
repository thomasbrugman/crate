import { describe, expect, it } from "vite-plus/test";
import { cloudBoxSetupOutcome, copyBackDecision, copyBackNote } from "./cloudBoxSetup.logic";

describe("cloudBoxSetupOutcome", () => {
  it("passes a setup-complete answer through with its t3.json", () => {
    expect(
      cloudBoxSetupOutcome({
        kind: "setup-complete",
        t3Json: '{"scripts":[]}',
        changed: true,
        previousT3Json: "{}",
      }),
    ).toEqual({
      kind: "complete",
      t3Json: '{"scripts":[]}',
      changed: true,
      previousT3Json: "{}",
    });
  });

  it("maps an absent previous t3.json to null", () => {
    const outcome = cloudBoxSetupOutcome({
      kind: "setup-complete",
      t3Json: "{}",
      changed: true,
    });
    expect(outcome.kind).toBe("complete");
    if (outcome.kind !== "complete") throw new Error("unreachable");
    expect(outcome.previousT3Json).toBeNull();
  });

  it("maps every gate kind to a message and no side effect", () => {
    for (const result of [
      { kind: "harnessUnavailable", harness: "amp" },
      { kind: "missingKey", provider: "openai" },
      { kind: "notConfigured", reason: "box-key" },
      { kind: "capReached", cap: 5, running: 5 },
    ] as const) {
      const outcome = cloudBoxSetupOutcome(result);
      expect(outcome.kind).toBe("blocked");
      if (outcome.kind !== "blocked") throw new Error("unreachable");
      expect(outcome.title.length).toBeGreaterThan(0);
      expect(outcome.description.length).toBeGreaterThan(0);
    }
  });

  it("names the provider on a missing key", () => {
    const outcome = cloudBoxSetupOutcome({ kind: "missingKey", provider: "anthropic" });
    if (outcome.kind !== "blocked") throw new Error("unreachable");
    expect(outcome.title).toContain("Anthropic");
  });
});

const absent = { kind: "absent" } as const;
const present = (contents: string) => ({ kind: "present", contents }) as const;
const unreadable = { kind: "unreadable" } as const;

describe("copyBackDecision", () => {
  it("writes when the local file still matches what the agent saw", () => {
    expect(copyBackDecision({ changed: true, previousT3Json: "{}", local: present("{}") })).toBe(
      "write",
    );
  });

  it("writes when the head and the local file were both absent", () => {
    expect(copyBackDecision({ changed: true, previousT3Json: null, local: absent })).toBe("write");
  });

  it("skips when the file did not change", () => {
    expect(copyBackDecision({ changed: false, previousT3Json: "{}", local: present("{}") })).toBe(
      "skip",
    );
  });

  it("defers to a local edit made while the setup ran", () => {
    expect(
      copyBackDecision({ changed: true, previousT3Json: "{}", local: present('{"local":true}') }),
    ).toBe("manual");
  });

  it("defers when a local file appeared over an absent head version", () => {
    expect(copyBackDecision({ changed: true, previousT3Json: null, local: present("{}") })).toBe(
      "manual",
    );
  });

  it("never overwrites an unreadable local file, even when the head had none", () => {
    expect(copyBackDecision({ changed: true, previousT3Json: null, local: unreadable })).toBe(
      "manual",
    );
    expect(copyBackDecision({ changed: true, previousT3Json: "{}", local: unreadable })).toBe(
      "manual",
    );
  });
});

describe("copyBackNote", () => {
  it("explains a written copy-back", () => {
    expect(copyBackNote("write")).toContain("uncommitted");
  });

  it("explains a skipped copy-back on a local edit", () => {
    expect(copyBackNote("manual")).toContain("by hand");
  });

  it("says nothing when nothing was copied back", () => {
    expect(copyBackNote("skip")).toBeNull();
  });
});
