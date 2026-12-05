/**
 * T25c (docs/crate/design/T25c-setup-button.md): the owner-approval dialog. The setup agent's
 * t3.json is code that later runs with the owner's keys, so the snapshot build starts only from
 * this dialog's "Build snapshot" click, with exactly the shown content. "Not now" builds
 * nothing; the uncommitted copy-back (note at the bottom) already stands.
 */
import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages } from "gt-react";

import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogPopup, DialogTitle } from "../ui/dialog";
import { copyBackNote } from "./cloudBoxSetup.logic";
import {
  buildApprovedSnapshot,
  cloudBoxSetupApprovalAtom,
  dismissCloudBoxSetup,
} from "./cloudBoxSetupFlow";

export function CloudBoxSetupDialogHost() {
  const m = useMessages();
  const approval = useAtomValue(cloudBoxSetupApprovalAtom);
  if (approval === null) return null;
  const note =
    approval.copyBack === "no-local-project"
      ? m(msg("The project is not on this machine, so nothing was written locally."))
      : copyBackNote(approval.copyBack, m);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismissCloudBoxSetup();
      }}
    >
      <DialogPopup className="max-w-2xl">
        <DialogTitle>{m(msg("Review the new t3.json"))}</DialogTitle>
        <DialogDescription>
          {m(
            msg(
              "The setup agent wrote this Setup script for {repo}. It runs with your keys when the snapshot builds, so only build what you approve.",
            ),
            { repo: approval.repo },
          )}
        </DialogDescription>
        <pre className="max-h-80 overflow-auto rounded-md bg-muted/20 border border-border p-3 font-mono text-xs whitespace-pre-wrap">
          {approval.t3Json}
        </pre>
        {note !== null ? <p className="text-xs text-muted-foreground">{note}</p> : null}
        <DialogFooter>
          <Button variant="outline" onClick={dismissCloudBoxSetup}>
            {m(msg("Not now"))}
          </Button>
          <Button onClick={() => void buildApprovedSnapshot()}>{m(msg("Build snapshot"))}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
