/**
 * T25c (docs/crate/design/T25c-setup-button.md): the setup-button flow. The noSnapshot toast's
 * "Set up this project" button calls `beginCloudBoxSetup`; the approval dialog's buttons call
 * `buildApprovedSnapshot` / `dismissCloudBoxSetup`. Module-level so the toast and the dialog
 * reach it without React context. One setup at a time per app (the server is single-flight
 * per repo+branch on top of that).
 */
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  cloudBoxSetupOutcome,
  copyBackDecision,
  type CloudBoxSetupOutcome,
  type CopyBackDecision,
  type LocalT3Json,
} from "./cloudBoxSetup.logic";

export interface CloudBoxSetupRequest {
  readonly repo: string;
  readonly branch: string;
  readonly harness: ProviderDriverKind;
  /**
   * Working root of the local project the draft points at, for the copy-back. Null when the
   * draft has no local project: the copy-back is skipped and the dialog says so.
   */
  readonly localCwd: string | null;
}

/** What the approval dialog shows. */
export interface CloudBoxSetupApproval {
  readonly environmentId: EnvironmentId;
  readonly repo: string;
  readonly branch: string;
  readonly t3Json: string;
  readonly copyBack: CopyBackDecision | "no-local-project";
}

const approvalAtom = Atom.make<CloudBoxSetupApproval | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat:cloud-box-setup-approval"),
);
export const cloudBoxSetupApprovalAtom = approvalAtom;

let setupInFlight = false;

const reportFailure = (title: string, error: unknown) => {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
};

/** Copy the approved-round t3.json back into the local project, per copyBackDecision. */
const copyBackToLocalProject = async (
  environmentId: EnvironmentId,
  request: CloudBoxSetupRequest,
  outcome: Extract<CloudBoxSetupOutcome, { kind: "complete" }>,
): Promise<CopyBackDecision | "no-local-project"> => {
  if (request.localCwd === null) return "no-local-project";
  const read = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId,
      input: { cwd: request.localCwd, relativePath: "t3.json", allowMissing: true },
    }),
    { label: "Read t3.json for the setup copy-back", reportFailure: false, refresh: true },
  );
  // Tri-state: a failed or truncated read is NOT "absent" - the file may exist, and
  // overwriting an unreadable file would destroy local work.
  let local: LocalT3Json;
  if (read._tag === "Failure" || read.value.truncated) {
    local = { kind: "unreadable" };
  } else if (read.value.exists === false) {
    local = { kind: "absent" };
  } else {
    local = { kind: "present", contents: read.value.contents };
  }
  const decision = copyBackDecision({
    changed: outcome.changed,
    previousT3Json: outcome.previousT3Json,
    local,
  });
  if (decision !== "write") return decision;
  const written = await runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
    environmentId,
    input: { cwd: request.localCwd, relativePath: "t3.json", contents: outcome.t3Json },
  });
  if (written._tag !== "Success") {
    if (!isAtomCommandInterrupted(written)) {
      reportFailure(m(msg("Could not write the new t3.json")), squashAtomCommandFailure(written));
    }
    return "manual";
  }
  return "write";
};

export async function beginCloudBoxSetup(
  environmentId: EnvironmentId,
  request: CloudBoxSetupRequest,
): Promise<void> {
  if (setupInFlight) return;
  setupInFlight = true;
  const progressToast = toastManager.add(
    stackedThreadToast({
      type: "loading",
      title: m(msg("Setting up {repo}", { repo: request.repo })),
      description: m(msg("The setup agent is writing a t3.json for this project.")),
      timeout: 0,
      data: { hideCopyButton: true },
    }),
  );
  try {
    const response = await runAtomCommand(appAtomRegistry, serverEnvironment.cloudSessionsSetup, {
      environmentId,
      input: { repo: request.repo, branch: request.branch, harness: request.harness },
    });
    if (response._tag !== "Success") {
      if (!isAtomCommandInterrupted(response)) {
        reportFailure(m(msg("The setup failed")), squashAtomCommandFailure(response));
      }
      return;
    }
    const outcome = cloudBoxSetupOutcome(response.value);
    if (outcome.kind === "blocked") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: outcome.title,
          description: outcome.description,
        }),
      );
      return;
    }
    const copyBack = await copyBackToLocalProject(environmentId, request, outcome);
    appAtomRegistry.set(approvalAtom, {
      environmentId,
      repo: request.repo,
      branch: request.branch,
      t3Json: outcome.t3Json,
      copyBack,
    });
  } finally {
    toastManager.close(progressToast);
    setupInFlight = false;
  }
}

/** The dialog's "Build snapshot" click: builds exactly the shown content. */
export async function buildApprovedSnapshot(): Promise<void> {
  const approval = appAtomRegistry.get(approvalAtom);
  if (approval === null) return;
  appAtomRegistry.set(approvalAtom, null);
  const progressToast = toastManager.add(
    stackedThreadToast({
      type: "loading",
      title: m(msg("Building the environment snapshot")),
      description: m(msg("This takes a few minutes.")),
      timeout: 0,
      data: { hideCopyButton: true },
    }),
  );
  try {
    const response = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.cloudSessionsBuildSnapshot,
      {
        environmentId: approval.environmentId,
        input: { repo: approval.repo, branch: approval.branch, t3Json: approval.t3Json },
      },
    );
    if (response._tag !== "Success") {
      if (!isAtomCommandInterrupted(response)) {
        reportFailure(m(msg("The snapshot build failed")), squashAtomCommandFailure(response));
      }
      return;
    }
    toastManager.add(
      stackedThreadToast({
        type: "success",
        title: m(msg("The environment snapshot is ready")),
        description: m(msg("The next send starts a cloud box for this project.")),
        data: { hideCopyButton: true },
      }),
    );
  } finally {
    toastManager.close(progressToast);
  }
}

/** The dialog's "Not now" click: nothing is built; the copy-back already stands. */
export function dismissCloudBoxSetup(): void {
  appAtomRegistry.set(approvalAtom, null);
}
