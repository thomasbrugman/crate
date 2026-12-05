import type { CloudSessionSetupResult } from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

/**
 * T25c (docs/crate/design/T25c-setup-button.md): what the UI does with a `cloudSessions.setup`
 * answer. A `setup-complete` hands the t3.json to the approval dialog; every gate kind maps to
 * a message and no side effect. `setup-failed` is not a result kind: it arrives as a thrown
 * CloudSessionError and is reported by the caller. Pure, so every kind is unit-tested.
 */
export type CloudBoxSetupOutcome =
  | {
      readonly kind: "complete";
      readonly t3Json: string;
      readonly changed: boolean;
      /** The branch head's t3.json the agent saw; null when the head had none. */
      readonly previousT3Json: string | null;
    }
  | {
      readonly kind: "blocked";
      readonly title: string;
      readonly description: string;
    };

const providerLabel = (provider: "anthropic" | "openai"): string =>
  provider === "anthropic" ? "Anthropic" : "OpenAI";

export function cloudBoxSetupOutcome(
  result: CloudSessionSetupResult,
  resolve: MessageResolver = m,
): CloudBoxSetupOutcome {
  switch (result.kind) {
    case "setup-complete":
      return {
        kind: "complete",
        t3Json: result.t3Json,
        changed: result.changed,
        previousT3Json: result.previousT3Json ?? null,
      };
    case "harnessUnavailable":
      return {
        kind: "blocked",
        title: resolve(msg("This provider cannot run the setup yet")),
        description: resolve(msg("Cloud boxes can run Claude Code and Codex.")),
      };
    case "missingKey":
      return {
        kind: "blocked",
        title: resolve(msg("Add your {provider} API key in Settings"), {
          provider: providerLabel(result.provider),
        }),
        description: resolve(msg("The setup agent needs the key to run.")),
      };
    case "notConfigured":
      return {
        kind: "blocked",
        title: resolve(msg("Cloud boxes are not set up on the server")),
        description: resolve(msg("The server needs its Box API key before it can run a setup.")),
      };
    case "capReached":
      return {
        kind: "blocked",
        title: resolve(msg("{running} of {cap} cloud boxes are running"), {
          running: result.running,
          cap: result.cap,
        }),
        description: resolve(msg("Stop a cloud box in Settings to run the setup.")),
      };
  }
}

/**
 * The copy-back decision (design: the new t3.json lands in the project's working root,
 * uncommitted, never committed). "write" only when the local file still matches the version
 * the agent saw (or both are absent); a local edit made in the meantime wins and the content
 * is shown to copy by hand ("manual"). Nothing to copy back when the file did not change.
 */
export type CopyBackDecision = "write" | "manual" | "skip";

export function copyBackDecision(input: {
  readonly changed: boolean;
  /** The branch head's t3.json the agent saw; null when the head had none. */
  readonly previousT3Json: string | null;
  /** The local working root's t3.json right now; null when absent or unreadable. */
  readonly localT3Json: string | null;
}): CopyBackDecision {
  if (!input.changed) return "skip";
  if (input.localT3Json === input.previousT3Json) return "write";
  // A local file we could not read is not a match: never overwrite on a guess.
  return "manual";
}

/** The dialog's copy-back note, one per decision. */
export function copyBackNote(
  decision: CopyBackDecision,
  resolve: MessageResolver = m,
): string | null {
  switch (decision) {
    case "write":
      return resolve(
        msg(
          "The new t3.json was written into your project, uncommitted. Commit it when you are happy with it.",
        ),
      );
    case "manual":
      return resolve(
        msg(
          "Your local t3.json changed while the setup ran, so nothing was written. Copy this content by hand if you want it.",
        ),
      );
    case "skip":
      return null;
  }
}
