/**
 * T25b (docs/crate/design/T25b-web-cloud-box.md, point 3): a draft with the "Cloud box" Run-on
 * pick starts its Box on first send. Start on the primary (it owns the Box key and the gateway),
 * register the Box as an environment behind the gateway, open the branch checkout as the
 * project, and move the draft onto it. Attachments stay behind: they live on this machine and
 * the Box cannot see them (design gap; blocked with a message).
 *
 * Two review safeguards: an in-flight guard means a second send never starts a second Box, and
 * a failure after `started` stops the Box by recorded id, or the toast says a Box is running
 * and points at Settings, Cloud box.
 */
import { msg } from "gt-react";

import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { inferProjectTitleFromPath } from "@t3tools/client-runtime/state/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProviderDriverKind } from "@t3tools/contracts";

import { registerCloudBoxEnvironment } from "../../cloud/cloudBoxEnvironment";
import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { m } from "../../i18n/messages";
import { retargetDraftWorkspace } from "../../lib/retargetDraftWorkspace";
import { seedDraftModelSelection } from "../../lib/seedDraftModelSelection";
import { newProjectId } from "../../lib/utils";
import { waitForProject } from "../../state/entities";
import { readEnvironment } from "../../state/environments";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { beginCloudBoxSetup } from "./cloudBoxSetupFlow";
import {
  CloudBoxStartGuard,
  cloudBoxCostWarningToast,
  cloudBoxStartFailureToast,
  cloudBoxStartOutcome,
  cloudBoxThrownMessage,
} from "./cloudBoxSend.logic";
import { awaitCloudBoxLogin } from "./cloudBoxLoginFlow";

const CLOUD_BOX_PROJECT_WAIT_MS = 15_000;

function reportStartFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description:
        cloudBoxThrownMessage(error) ??
        thrownErrorMessage(error, m) ??
        m(msg("An error occurred.")),
    }),
  );
}

interface UseCloudBoxStartInput {
  readonly draftId: DraftId | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly sendInFlightRef: { readonly current: boolean };
}

export interface CloudBoxStartRequest {
  readonly repo: string;
  readonly branch: string;
  readonly harness: ProviderDriverKind;
  /**
   * Working root of the local project the draft points at, for the T25c copy-back when the
   * setup button runs. Null when the draft has no local project.
   */
  readonly localCwd: string | null;
}

export function useCloudBoxStart(input: UseCloudBoxStartInput) {
  const startBox = useAtomCommand(serverEnvironment.cloudSessionsStart, { reportFailure: false });
  const stopBox = useAtomCommand(serverEnvironment.cloudSessionsStop, { reportFailure: false });
  const registerBox = useAtomCommand(registerCloudBoxEnvironment, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  /** True when the Box is running and the draft moved onto it; false when the send must stop. */
  const start = async (request: CloudBoxStartRequest): Promise<boolean> => {
    const { draftId, primaryEnvironmentId } = input;
    if (draftId === null || primaryEnvironmentId === null) return false;
    // One in-flight start per composer: a double send must not start two Boxes.
    const guard = new CloudBoxStartGuard(input.sendInFlightRef);
    if (!guard.tryClaim()) return false;
    try {
      const draft = useComposerDraftStore.getState().getDraftSession(draftId);
      if (!draft || draft.promotedTo) return false;
      const failureTitle = m(msg("Could not start the cloud box"));

      const startResponse = await startBox({
        environmentId: primaryEnvironmentId,
        input: { repo: request.repo, branch: request.branch, harness: request.harness },
      });
      if (startResponse._tag !== "Success") {
        if (!isAtomCommandInterrupted(startResponse)) {
          reportStartFailure(failureTitle, squashAtomCommandFailure(startResponse));
        }
        return false;
      }
      // T25c: the setup button is wired (cloudSessions.setup), so noSnapshot offers it.
      let outcome = cloudBoxStartOutcome(startResponse.value, { snapshotSetupAvailable: true });
      // T29: a loginRequired answer opens the sign-in dialog and waits for the owner. The wait's
      // started result carries the same fields a plain started start carries; the wait already
      // toasted or was canceled on every null, so nothing more is said here.
      if (outcome.kind === "loginRequired") {
        const loginResult = await awaitCloudBoxLogin(primaryEnvironmentId, outcome);
        if (loginResult === null) return false;
        outcome = {
          kind: "started",
          sessionId: loginResult.sessionId,
          boxId: loginResult.boxId,
          workdir: loginResult.workdir,
          costWarning: loginResult.costWarning ?? null,
        };
      }
      if (outcome.kind === "blocked") {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: outcome.title,
            description: outcome.description,
            ...(outcome.action === "snapshot-setup"
              ? {
                  actionProps: {
                    children: m(msg("Set up this project")),
                    onClick: () => {
                      void beginCloudBoxSetup(primaryEnvironmentId, {
                        repo: request.repo,
                        branch: request.branch,
                        harness: request.harness,
                        localCwd: request.localCwd,
                      });
                    },
                  },
                }
              : {}),
          }),
        );
        return false;
      }
      if (outcome.costWarning !== null) {
        toastManager.add({
          type: "warning",
          title: cloudBoxCostWarningToast(outcome.costWarning.running),
        });
      }

      // The Box exists from here on: a failure stops it by recorded id, and when that stop
      // fails too the toast says a Box is running and points at Settings, Cloud box.
      const failAfterStart = async (error: unknown): Promise<false> => {
        const stopResult = await stopBox({
          environmentId: primaryEnvironmentId,
          input: { sessionId: outcome.sessionId },
        });
        const toast = cloudBoxStartFailureToast({
          boxCleanedUp: stopResult._tag === "Success",
          errorMessage:
            error === null ? null : (cloudBoxThrownMessage(error) ?? thrownErrorMessage(error, m)),
        });
        toastManager.add(stackedThreadToast(toast));
        return false;
      };

      // The draft may have been sent or edited while the Box started.
      const startedDraft = useComposerDraftStore.getState().getDraftSession(draftId);
      if (!startedDraft || startedDraft.promotedTo || startedDraft.cloudBox !== true) {
        return failAfterStart(null);
      }

      const primaryTarget = readEnvironment(primaryEnvironmentId)?.entry.target;
      if (
        primaryTarget === undefined ||
        !("httpBaseUrl" in primaryTarget) ||
        !("wsBaseUrl" in primaryTarget)
      ) {
        return failAfterStart(null);
      }
      const registerResponse = await registerBox({
        sessionId: outcome.sessionId,
        label: `${request.repo} / ${request.branch}`,
        primaryHttpBaseUrl: primaryTarget.httpBaseUrl,
        primaryWsBaseUrl: primaryTarget.wsBaseUrl,
      });
      if (registerResponse._tag !== "Success") {
        if (isAtomCommandInterrupted(registerResponse)) return failAfterStart(null);
        return failAfterStart(squashAtomCommandFailure(registerResponse));
      }
      const boxEnvironmentId = registerResponse.value.environmentId;

      const projectId = newProjectId();
      const createResponse = await createProject({
        environmentId: boxEnvironmentId,
        input: {
          projectId,
          title: inferProjectTitleFromPath(outcome.workdir),
          workspaceRoot: outcome.workdir,
          createWorkspaceRootIfMissing: false,
          defaultModelSelection: null,
        },
      });
      if (createResponse._tag !== "Success") {
        if (isAtomCommandInterrupted(createResponse)) return failAfterStart(null);
        return failAfterStart(squashAtomCommandFailure(createResponse));
      }

      const projectRef = scopeProjectRef(boxEnvironmentId, projectId);
      try {
        await waitForProject(projectRef, CLOUD_BOX_PROJECT_WAIT_MS);
      } catch {
        return failAfterStart(null);
      }
      const currentDraft = useComposerDraftStore.getState().getDraftSession(draftId);
      if (!currentDraft || currentDraft.promotedTo || currentDraft.cloudBox !== true) {
        return failAfterStart(null);
      }
      const workspace = await retargetDraftWorkspace(
        currentDraft,
        projectRef,
        new AbortController().signal,
      );
      useComposerDraftStore.getState().setDraftThreadContext(draftId, {
        projectRef,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
        cloudBox: false,
        ...workspace,
      });
      seedDraftModelSelection(draftId, projectRef);
      return true;
    } finally {
      guard.release();
    }
  };

  return { start };
}
