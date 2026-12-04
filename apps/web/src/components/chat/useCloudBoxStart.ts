/**
 * T25b (docs/crate/design/T25b-web-cloud-box.md, point 3): a draft with the "Cloud box" Run-on
 * pick starts its Box on first send. Start on the primary (it owns the Box key and the gateway),
 * register the Box as an environment behind the gateway, open the branch checkout as the
 * project, and move the draft onto it. Attachments stay behind: they live on this machine and
 * the Box cannot see them (design gap; blocked with a message).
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
import {
  cloudBoxCostWarningToast,
  cloudBoxStartOutcome,
  cloudBoxThrownMessage,
} from "./cloudBoxSend.logic";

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
}

export function useCloudBoxStart(input: UseCloudBoxStartInput) {
  const startBox = useAtomCommand(serverEnvironment.cloudSessionsStart, { reportFailure: false });
  const registerBox = useAtomCommand(registerCloudBoxEnvironment, { reportFailure: false });
  const createProject = useAtomCommand(projectEnvironment.create, { reportFailure: false });

  /** True when the Box is running and the draft moved onto it; false when the send must stop. */
  const start = async (request: CloudBoxStartRequest): Promise<boolean> => {
    const { draftId, primaryEnvironmentId } = input;
    if (draftId === null || primaryEnvironmentId === null) return false;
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
    // Snapshot setup is operator-run; there is no in-app build to send the user to.
    const outcome = cloudBoxStartOutcome(startResponse.value, { snapshotSetupAvailable: false });
    if (outcome.kind === "blocked") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: outcome.title,
          description: outcome.description,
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

    // The draft may have been sent or edited while the Box started.
    const startedDraft = useComposerDraftStore.getState().getDraftSession(draftId);
    if (!startedDraft || startedDraft.promotedTo || startedDraft.cloudBox !== true) return false;

    const primaryTarget = readEnvironment(primaryEnvironmentId)?.entry.target;
    if (
      primaryTarget === undefined ||
      !("httpBaseUrl" in primaryTarget) ||
      !("wsBaseUrl" in primaryTarget)
    ) {
      reportStartFailure(failureTitle, null);
      return false;
    }
    const registerResponse = await registerBox({
      sessionId: outcome.sessionId,
      label: `${request.repo} / ${request.branch}`,
      primaryHttpBaseUrl: primaryTarget.httpBaseUrl,
      primaryWsBaseUrl: primaryTarget.wsBaseUrl,
    });
    if (registerResponse._tag !== "Success") {
      if (!isAtomCommandInterrupted(registerResponse)) {
        reportStartFailure(failureTitle, squashAtomCommandFailure(registerResponse));
      }
      return false;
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
      if (!isAtomCommandInterrupted(createResponse)) {
        reportStartFailure(failureTitle, squashAtomCommandFailure(createResponse));
      }
      return false;
    }

    const projectRef = scopeProjectRef(boxEnvironmentId, projectId);
    try {
      await waitForProject(projectRef, CLOUD_BOX_PROJECT_WAIT_MS);
    } catch {
      reportStartFailure(failureTitle, null);
      return false;
    }
    const currentDraft = useComposerDraftStore.getState().getDraftSession(draftId);
    if (!currentDraft || currentDraft.promotedTo || currentDraft.cloudBox !== true) return false;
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
  };

  return { start };
}
