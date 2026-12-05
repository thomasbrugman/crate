/**
 * T29 (docs/crate/design/T29-subscription-login.md): the ChatGPT device sign-in wait.
 * useCloudBoxStart hands a loginRequired answer to awaitCloudBoxLogin; the dialog
 * (CloudBoxLoginDialog) shows the URL and code from the atom, and closing it cancels the wait,
 * which stops the Box by recorded session id. Module-level so the hook and the dialog reach it
 * without React context. One wait at a time per app; the loop is bounded by the code's expiry,
 * so an unreachable host ends the wait instead of hanging it.
 */
import { Atom } from "effect/reactivity";

import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  CLOUD_BOX_LOGIN_POLL_MS,
  cloudBoxLoginExpiredStep,
  cloudBoxLoginStep,
  type CloudBoxLoginStarted,
} from "./cloudBoxLogin.logic";

/** What the sign-in dialog shows. */
export interface CloudBoxLoginPrompt {
  readonly verificationUrl: string;
  readonly userCode: string;
  readonly expiresAt: number;
}

const loginAtom = Atom.make<CloudBoxLoginPrompt | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat:cloud-box-login"),
);
export const cloudBoxLoginAtom = loginAtom;

let waitInFlight = false;
let cancelRequested = false;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Waits for the owner to approve the device sign-in. Resolves with the started result, or null:
 * the owner's cancel and an expired code are silent or toasted per cloudBoxLoginStep, so the
 * caller just abandons the start.
 */
export async function awaitCloudBoxLogin(
  environmentId: EnvironmentId,
  login: {
    readonly loginId: string;
    readonly sessionId: string;
    readonly verificationUrl: string;
    readonly userCode: string;
    readonly expiresAt: number;
  },
): Promise<CloudBoxLoginStarted | null> {
  if (waitInFlight) return null;
  waitInFlight = true;
  cancelRequested = false;
  appAtomRegistry.set(loginAtom, {
    verificationUrl: login.verificationUrl,
    userCode: login.userCode,
    expiresAt: login.expiresAt,
  });
  const fail = (step: Extract<ReturnType<typeof cloudBoxLoginStep>, { kind: "failed" }>): null => {
    toastManager.add(
      stackedThreadToast({ type: "error", title: step.title, description: step.description }),
    );
    return null;
  };
  try {
    for (;;) {
      if (cancelRequested) {
        // The owner closed the dialog: stop the Box by recorded id; no toast.
        await runAtomCommand(appAtomRegistry, serverEnvironment.cloudSessionsStop, {
          environmentId,
          input: { sessionId: login.sessionId },
        });
        return null;
      }
      if (Date.now() >= login.expiresAt) return fail(cloudBoxLoginExpiredStep());
      await sleep(CLOUD_BOX_LOGIN_POLL_MS);
      const response = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.cloudSessionsCompleteLogin,
        { environmentId, input: { loginId: login.loginId } },
      );
      // A transport hiccup says nothing about the login; keep waiting until expiry.
      if (response._tag !== "Success") continue;
      const step = cloudBoxLoginStep(response.value);
      if (step.kind === "poll") continue;
      if (step.kind === "started") return step.result;
      return fail(step);
    }
  } finally {
    appAtomRegistry.set(loginAtom, null);
    waitInFlight = false;
  }
}

/** The dialog's Cancel or close: the running wait stops the Box and ends without a toast. */
export function cancelCloudBoxLogin(): void {
  cancelRequested = true;
  appAtomRegistry.set(loginAtom, null);
}
