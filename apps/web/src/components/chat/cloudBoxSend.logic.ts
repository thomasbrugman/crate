import { CloudSessionError, type CloudSessionStartResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

/**
 * T25b (docs/crate/design/T25b-web-cloud-box.md, point 3): what the UI does with a
 * `cloudSessions.start` answer. Nothing was created unless the answer is `started`, so every
 * other kind maps to a message and no side effect. Pure, so every kind is unit-tested.
 */
export type CloudBoxStartOutcome =
  | {
      readonly kind: "started";
      readonly sessionId: string;
      readonly boxId: string;
      /** Absolute path of the branch checkout in the Box; opened as the thread's project. */
      readonly workdir: string;
      readonly costWarning: { readonly running: number } | null;
    }
  | {
      readonly kind: "blocked";
      readonly title: string;
      readonly description: string;
      /** Where the message's action goes, if it has one. */
      readonly action: "cloud-settings" | "snapshot-setup" | null;
    }
  | {
      /**
       * T29 (docs/crate/design/T29-subscription-login.md): the Box waits on the owner's ChatGPT
       * sign-in. The sign-in dialog (cloudBoxLoginFlow) shows the URL and code.
       */
      readonly kind: "loginRequired";
      readonly loginId: string;
      readonly sessionId: string;
      readonly verificationUrl: string;
      readonly userCode: string;
      readonly expiresAt: number;
    };

const providerLabel = (provider: "anthropic" | "openai"): string =>
  provider === "anthropic" ? "Anthropic" : "OpenAI";

export function cloudBoxStartOutcome(
  result: CloudSessionStartResult,
  input: { readonly snapshotSetupAvailable: boolean },
  resolve: MessageResolver = m,
): CloudBoxStartOutcome {
  switch (result.kind) {
    case "started":
      return {
        kind: "started",
        sessionId: result.sessionId,
        boxId: result.boxId,
        workdir: result.workdir,
        costWarning: result.costWarning ?? null,
      };
    case "harnessUnavailable":
      return {
        kind: "blocked",
        title: resolve(msg("This provider cannot run in a cloud box yet")),
        description: resolve(msg("Cloud boxes can run Claude Code and Codex.")),
        action: null,
      };
    case "missingKey":
      return {
        kind: "blocked",
        title: resolve(msg("Add your {provider} API key in Settings"), {
          provider: providerLabel(result.provider),
        }),
        description: resolve(msg("A cloud box needs the key to start its provider.")),
        action: "cloud-settings",
      };
    case "noSnapshot":
      return input.snapshotSetupAvailable
        ? {
            kind: "blocked",
            title: resolve(msg("This project has no environment snapshot yet")),
            description: resolve(msg("Build one to start a cloud box for this project.")),
            action: "snapshot-setup",
          }
        : {
            kind: "blocked",
            title: resolve(msg("This project has no environment snapshot yet")),
            description: resolve(msg("Snapshot setup is not available yet.")),
            action: null,
          };
    case "capReached":
      return {
        kind: "blocked",
        title: resolve(msg("{running} of {cap} cloud boxes are running"), {
          running: result.running,
          cap: result.cap,
        }),
        description: resolve(msg("Stop one in Settings, Cloud box.")),
        action: "cloud-settings",
      };
    case "loginRequired":
      return {
        kind: "loginRequired",
        loginId: result.loginId,
        sessionId: result.sessionId,
        verificationUrl: result.verificationUrl,
        userCode: result.userCode,
        expiresAt: result.expiresAt,
      };
    case "loginUnavailable":
      return {
        kind: "blocked",
        title: resolve(msg("ChatGPT sign-in is not available")),
        description:
          result.reason === "device-code-disabled"
            ? resolve(
                msg(
                  "Device-code sign-in is off for this ChatGPT account. Turn it on in the ChatGPT security settings, or add an OpenAI API key in Settings.",
                ),
              )
            : resolve(
                msg(
                  "OpenAI could not start a sign-in. Try again, or add an OpenAI API key in Settings.",
                ),
              ),
        action: "cloud-settings",
      };
    case "notConfigured":
      return {
        kind: "blocked",
        title: resolve(msg("Cloud boxes are not set up on this host")),
        description:
          result.reason === "box-key"
            ? resolve(msg("The Upstash Box API key is missing."))
            : resolve(msg("No crate server command is configured for the box.")),
        action: null,
      };
  }
}

/** The one-time toast for a start that brought the running count to the warning level. */
export function cloudBoxCostWarningToast(running: number, resolve: MessageResolver = m): string {
  return resolve(msg("{running} boxes running, keep an eye on costs"), { running });
}

const isCloudSessionError = Schema.is(CloudSessionError);

/** A thrown CloudSessionError shows the contract's fixed message; anything else is not shown. */
export function cloudBoxThrownMessage(error: unknown): string | null {
  return isCloudSessionError(error) ? error.message : null;
}

/** T25b review: one in-flight start per composer, so a second send never starts a second Box. */
export class CloudBoxStartGuard {
  readonly #ref: { current: boolean };

  constructor(ref: { current: boolean }) {
    this.#ref = ref;
  }

  /** True when this call claimed the send; false when a send is already in flight. */
  tryClaim(): boolean {
    if (this.#ref.current) return false;
    this.#ref.current = true;
    return true;
  }

  release(): void {
    this.#ref.current = false;
  }
}

/**
 * T25b review: a failure after `started` stops the Box by recorded id. When that stop also
 * failed, the toast must say a Box is running and point at Settings, Cloud box.
 */
export function cloudBoxStartFailureToast(
  input: { readonly boxCleanedUp: boolean; readonly errorMessage: string | null },
  resolve: MessageResolver = m,
): { readonly type: "error" | "warning"; readonly title: string; readonly description?: string } {
  if (input.boxCleanedUp) {
    return {
      type: "error",
      title: resolve(msg("Could not start the cloud box")),
      ...(input.errorMessage !== null ? { description: input.errorMessage } : {}),
    };
  }
  return {
    type: "warning",
    title: resolve(msg("Could not start the cloud box")),
    description: resolve(msg("A box is still running. Stop it in Settings, Cloud box.")),
  };
}
