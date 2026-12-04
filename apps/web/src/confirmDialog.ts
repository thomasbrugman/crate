import type { ConfirmDialogOptions, ConfirmDialogVariant } from "@t3tools/contracts";

export type ConfirmDialogState =
  | { readonly status: "idle" }
  | {
      readonly status: "confirming";
      readonly message: string;
      readonly variant: ConfirmDialogVariant;
      readonly initialFocus: ConfirmDialogOptions["initialFocus"];
      readonly checkboxLabel: string | null;
    }
  | {
      readonly status: "closing";
      readonly message: string;
      readonly variant: ConfirmDialogVariant;
      readonly initialFocus: ConfirmDialogOptions["initialFocus"];
      readonly checkboxLabel: string | null;
    };

type PendingConfirmation = {
  readonly message: string;
  readonly variant: ConfirmDialogVariant;
  readonly initialFocus: ConfirmDialogOptions["initialFocus"];
  /** T25b: an optional checkbox (e.g. "Stop the box too"); always starts off. */
  readonly checkboxLabel: string | null;
  readonly resolve: (confirmed: boolean, checked: boolean) => void;
};

const idleState: ConfirmDialogState = { status: "idle" };
let state: ConfirmDialogState = idleState;
let activeConfirmation: PendingConfirmation | null = null;
let queuedConfirmations: PendingConfirmation[] = [];
const listeners = new Set<() => void>();

function publish(next: ConfirmDialogState): void {
  state = next;
  for (const listener of listeners) {
    listener();
  }
}

let checkboxChecked = false;

function resolvePendingConfirmations(confirmed: boolean): void {
  activeConfirmation?.resolve(confirmed, false);
  for (const confirmation of queuedConfirmations) {
    confirmation.resolve(confirmed, false);
  }
  activeConfirmation = null;
  queuedConfirmations = [];
  checkboxChecked = false;
}

/** The host reports the checkbox; it resets whenever a new confirmation opens. */
export function setConfirmDialogCheckbox(checked: boolean): void {
  checkboxChecked = checked;
}

export function readConfirmDialogState(): ConfirmDialogState {
  return state;
}

/**
 * Only themed hosts subscribe, so a subscriber is a mounted host. When the last
 * one leaves, pending confirmations resolve as cancelled.
 */
export function subscribeConfirmDialogHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    resolvePendingConfirmations(false);
    publish(idleState);
  };
}

/** Undefined means no themed host is available. */
function requestConfirmation(
  message: string,
  options: ConfirmDialogOptions & { readonly checkboxLabel?: string },
): Promise<{ readonly confirmed: boolean; readonly checked: boolean }> | undefined {
  if (listeners.size === 0) return undefined;

  const confirmation = new Promise<{ confirmed: boolean; checked: boolean }>((resolve) => {
    const pending = {
      message,
      variant: options?.variant ?? "default",
      initialFocus: options?.initialFocus,
      checkboxLabel: options?.checkboxLabel ?? null,
      resolve: (confirmed, checked) => resolve({ confirmed, checked }),
    } satisfies PendingConfirmation;
    if (activeConfirmation || state.status === "closing") {
      queuedConfirmations.push(pending);
      return;
    }

    checkboxChecked = false;
    activeConfirmation = pending;
    publish({
      status: "confirming",
      message,
      variant: pending.variant,
      initialFocus: pending.initialFocus,
      checkboxLabel: pending.checkboxLabel,
    });
  });

  return confirmation;
}

/** Undefined means no themed host is available. */
export function requestConfirmDialog(
  message: string,
  options?: ConfirmDialogOptions,
): Promise<boolean> | undefined {
  return requestConfirmation(message, options ?? {})?.then((result) => result.confirmed);
}

/**
 * T25b: a confirm with one checkbox that starts off (design/T25b-web-cloud-box.md point 6).
 * Undefined means no themed host is available.
 */
export function requestConfirmDialogCheckbox(
  message: string,
  options: ConfirmDialogOptions & { readonly checkboxLabel: string },
): Promise<{ readonly confirmed: boolean; readonly checked: boolean }> | undefined {
  return requestConfirmation(message, options);
}

export function isConfirmDialogActive(): boolean {
  return state.status !== "idle" || activeConfirmation !== null || queuedConfirmations.length > 0;
}

export function respondToConfirmDialog(confirmed: boolean): void {
  if (state.status !== "confirming" || !activeConfirmation) return;

  const confirmation = activeConfirmation;
  activeConfirmation = null;
  const checked = confirmed && confirmation.checkboxLabel !== null && checkboxChecked;
  checkboxChecked = false;
  confirmation.resolve(confirmed, checked);
  publish({
    status: "closing",
    message: state.message,
    variant: state.variant,
    initialFocus: state.initialFocus,
    checkboxLabel: state.checkboxLabel,
  });
}

export function completeConfirmDialogClose(): void {
  if (state.status !== "closing") return;

  const next = queuedConfirmations.shift();
  if (!next) {
    publish(idleState);
    return;
  }

  checkboxChecked = false;
  activeConfirmation = next;
  publish({
    status: "confirming",
    message: next.message,
    variant: next.variant,
    initialFocus: next.initialFocus,
    checkboxLabel: next.checkboxLabel,
  });
}

export function resetConfirmDialogForTests(): void {
  listeners.clear();
  resolvePendingConfirmations(false);
  publish(idleState);
}
