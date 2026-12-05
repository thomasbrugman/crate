/**
 * T29 (docs/crate/design/T29-subscription-login.md): the ChatGPT device sign-in dialog. The
 * start flow's Box waits on the owner's approval; this shows the URL and code its Codex
 * printed. Closing it cancels the wait, and the flow stops the Box by recorded id. The expiry
 * text is computed when the dialog opens; the wait itself enforces the real deadline.
 */
import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages } from "gt-react";

import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogPopup, DialogTitle } from "../ui/dialog";
import { cloudBoxLoginExpiryText } from "./cloudBoxLogin.logic";
import { cancelCloudBoxLogin, cloudBoxLoginAtom } from "./cloudBoxLoginFlow";

export function CloudBoxLoginDialogHost() {
  const m = useMessages();
  const login = useAtomValue(cloudBoxLoginAtom);
  if (login === null) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancelCloudBoxLogin();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogTitle>{m(msg("Sign in to OpenAI"))}</DialogTitle>
        <DialogDescription>
          {m(
            msg(
              "Open the sign-in page and enter this code. The cloud box finishes starting when the sign-in is approved.",
            ),
          )}
        </DialogDescription>
        <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/20 px-3 py-2">
          <span className="font-mono text-lg tracking-widest">{login.userCode}</span>
          <Button
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(login.verificationUrl)}
          >
            {m(msg("Open the sign-in page"))}
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          {cloudBoxLoginExpiryText(login.expiresAt, Date.now(), m)}{" "}
          {m(msg("Closing this stops the box."))}
        </p>
        <DialogFooter>
          <Button variant="outline" onClick={cancelCloudBoxLogin}>
            {m(msg("Cancel"))}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
