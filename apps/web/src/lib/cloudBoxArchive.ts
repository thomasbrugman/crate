/**
 * T25b (docs/crate/design/T25b-web-cloud-box.md, point 6): the cloud-Box archive flow every
 * archive path goes through: the checkbox confirm, and the stop after an archive that asked for
 * it. Pure decisions live in cloudBoxArchive.logic.
 */
import type { CloudSessionStopResult, EnvironmentId } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { cloudBoxThrownMessage } from "../components/chat/cloudBoxSend.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { requestConfirmDialogCheckbox } from "../confirmDialog";
import {
  cloudBoxArchiveConfirmCopy,
  cloudBoxArchivePlan,
  cloudBoxArchiveStopToast,
  type CloudBoxArchivePlan,
} from "./cloudBoxArchive.logic";

export type { CloudBoxArchivePlan };

/**
 * The archive question with "Stop the box too" (off by default). "skip" when cancelled, and
 * when no dialog host is up, matching the generic confirm's not-confirmed fallback.
 */
export async function confirmCloudBoxArchive(title: string): Promise<CloudBoxArchivePlan> {
  const copy = cloudBoxArchiveConfirmCopy(title);
  const answer = await requestConfirmDialogCheckbox(copy.message, {
    checkboxLabel: copy.checkboxLabel,
  });
  if (answer === undefined) return "skip";
  return cloudBoxArchivePlan({ confirmed: answer.confirmed, stopBoxChecked: answer.checked });
}

export type StopCloudBoxCommand = (args: {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly sessionId: string };
}) => Promise<AtomCommandResult<CloudSessionStopResult, unknown>>;

/**
 * After an archive with "Stop the box too": stop the Box by recorded id and toast the result.
 * A failed stop leaves the thread archived and the Box listed in Settings; the toast shows the
 * contract's message when the stop threw a CloudSessionError.
 */
export async function stopCloudBoxAfterArchive(input: {
  readonly primaryEnvironmentId: EnvironmentId;
  readonly sessionId: string;
  readonly stopBox: StopCloudBoxCommand;
}): Promise<void> {
  const result = await input.stopBox({
    environmentId: input.primaryEnvironmentId,
    input: { sessionId: input.sessionId },
  });
  if (
    result._tag === "Success" &&
    (result.value.kind === "stopped" || result.value.kind === "notFound")
  ) {
    toastManager.add(stackedThreadToast(cloudBoxArchiveStopToast("stopped")));
    return;
  }
  const contractMessage =
    result._tag === "Failure" && !isAtomCommandInterrupted(result)
      ? cloudBoxThrownMessage(squashAtomCommandFailure(result))
      : null;
  toastManager.add(stackedThreadToast(cloudBoxArchiveStopToast("failed", contractMessage)));
}
