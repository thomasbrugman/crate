/**
 * T25b (docs/crate/design/T25b-web-cloud-box.md, point 6): archiving a cloud-Box thread asks
 * first, because the Box keeps running and costing money until it is stopped. The "Stop the box
 * too" checkbox starts off; a stop loses a running turn and deletes the Box, so it is never
 * silent. Pure, so every path is unit-tested.
 */
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

export { cloudBoxSessionIdFromTarget } from "./cloudBoxTargets";

export type CloudBoxArchivePlan = "skip" | "archive-only" | "archive-and-stop";

/**
 * What archiving does with the Box. The checkbox starts off, so a plain confirm never stops the
 * Box; only ticking it does. Cancelling skips the archive itself.
 */
export function cloudBoxArchivePlan(input: {
  readonly confirmed: boolean;
  readonly stopBoxChecked: boolean;
}): CloudBoxArchivePlan {
  if (!input.confirmed) return "skip";
  return input.stopBoxChecked ? "archive-and-stop" : "archive-only";
}

export function cloudBoxArchiveConfirmCopy(
  title: string,
  resolve: MessageResolver = m,
): { readonly message: string; readonly checkboxLabel: string } {
  return {
    message: [
      resolve(msg('Archive thread "{title}"?', { title })),
      resolve(msg("The cloud box keeps running and costs money until it is stopped.")),
    ].join("\n"),
    checkboxLabel: resolve(msg("Stop the box too")),
  };
}

/** The stop result after an archive with the checkbox on; a thrown CloudSessionError's message wins. */
export function cloudBoxArchiveStopToast(
  outcome: "stopped" | "failed",
  contractMessage?: string | null,
  resolve: MessageResolver = m,
): { readonly type: "success" | "warning"; readonly title: string; readonly description?: string } {
  return outcome === "stopped"
    ? { type: "success", title: resolve(msg("Thread archived and the box is stopped")) }
    : {
        type: "warning",
        title: resolve(msg("Thread archived, but the box is still running")),
        description: contractMessage ?? resolve(msg("Stop it in Settings, Cloud box.")),
      };
}
