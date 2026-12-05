import type { CloudSessionCompleteLoginResult } from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../../i18n/messages";

/**
 * T29 (docs/crate/design/T29-subscription-login.md): the pure decisions of the ChatGPT device
 * sign-in wait. The poll loop lives in cloudBoxLoginFlow.ts; every branch of a
 * cloudSessions.completeLogin answer is decided here so it is unit-tested.
 */

/** Poll cadence while the owner approves the sign-in in his browser. */
export const CLOUD_BOX_LOGIN_POLL_MS = 3_000;

export type CloudBoxLoginStarted = Extract<
  CloudSessionCompleteLoginResult,
  { readonly kind: "started" }
>;

/** What the wait does with one cloudSessions.completeLogin answer. */
export type CloudBoxLoginStep =
  | { readonly kind: "poll" }
  | { readonly kind: "started"; readonly result: CloudBoxLoginStarted }
  | { readonly kind: "failed"; readonly title: string; readonly description: string };

type CloudBoxLoginFailedStep = Extract<CloudBoxLoginStep, { readonly kind: "failed" }>;

/** The failed step for a code whose own clock ran out; the server's `expired` carries the same copy. */
export function cloudBoxLoginExpiredStep(resolve: MessageResolver = m): CloudBoxLoginFailedStep {
  return {
    kind: "failed",
    title: resolve(msg("The sign-in code expired")),
    description: resolve(msg("Start the cloud box again for a new code.")),
  };
}

export function cloudBoxLoginStep(
  result: CloudSessionCompleteLoginResult,
  resolve: MessageResolver = m,
): CloudBoxLoginStep {
  switch (result.kind) {
    case "started":
      return { kind: "started", result };
    case "loginPending":
      return { kind: "poll" };
    case "notFound":
      return {
        kind: "failed",
        title: resolve(msg("The sign-in is gone")),
        description: resolve(
          msg("The box already stopped or the host restarted. Start the cloud box again."),
        ),
      };
    case "loginFailed":
      switch (result.reason) {
        case "expired":
          return cloudBoxLoginExpiredStep(resolve);
        case "denied":
          return {
            kind: "failed",
            title: resolve(msg("The sign-in was refused")),
            description: resolve(msg("Start the cloud box again to get a new code.")),
          };
        case "stopped":
          return {
            kind: "failed",
            title: resolve(msg("The box was stopped during sign-in")),
            description: resolve(msg("Start the cloud box again to sign in.")),
          };
        case "failed":
          return {
            kind: "failed",
            title: resolve(msg("The sign-in failed")),
            description: resolve(
              msg(
                "Start the cloud box again. If this keeps failing, check the ChatGPT sign-in in your browser.",
              ),
            ),
          };
      }
  }
}

/** How long the shown code still has, for the dialog. */
export function cloudBoxLoginExpiryText(
  expiresAt: number,
  now: number,
  resolve: MessageResolver = m,
): string {
  const minutes = Math.ceil(Math.max(0, expiresAt - now) / 60_000);
  if (minutes <= 1) return resolve(msg("The code expires in less than a minute."));
  return resolve(msg("The code expires in {minutes} minutes."), { minutes });
}
