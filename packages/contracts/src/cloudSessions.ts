/**
 * T25: wire types for starting a thread in a cloud Box (docs/crate/design/T25-cloud-thread.md).
 * No value here is a secret. The per-Box credential and the provider bearer stay on the host.
 */
import * as Schema from "effect/Schema";

import { CloudProviderKeyName } from "./cloudCredentials.ts";

export const CloudSessionStartInput = Schema.Struct({
  /** owner/name on GitHub */
  repo: Schema.String,
  branch: Schema.String,
  /** The thread's provider driver, e.g. "claudeAgent" or "codex". Others are answered, not failed. */
  harness: Schema.String,
  /** Needed for private-only and public-only GitHub token scopes. */
  repoVisibility: Schema.optional(Schema.Literals(["public", "private"])),
});
export type CloudSessionStartInput = typeof CloudSessionStartInput.Type;

export const CloudSessionStartResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("started"),
    /** The Box is reached at /box/<sessionId>/ on this host. */
    sessionId: Schema.String,
    boxId: Schema.String,
    startedAt: Schema.Number,
    /** Absolute path of the branch checkout in the Box, so the client can open it as the project. */
    workdir: Schema.String,
    /** Set when this start brought the running count to the warning level and no warning went out in the last hour. */
    costWarning: Schema.optional(Schema.Struct({ running: Schema.Number })),
  }),
  /** The cap on running Boxes is reached. Nothing was started. */
  Schema.Struct({ kind: Schema.Literal("capReached"), cap: Schema.Number, running: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("harnessUnavailable"), harness: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("missingKey"), provider: CloudProviderKeyName }),
  Schema.Struct({ kind: Schema.Literal("noSnapshot") }),
  /** Cloud Boxes are not set up on this host. `box-key`: no Upstash Box key. `server-command`: no crate server for the Box. */
  Schema.Struct({
    kind: Schema.Literal("notConfigured"),
    reason: Schema.Literals(["box-key", "server-command"]),
  }),
  /**
   * T29 (design/T29-subscription-login.md): the Box is up and the official Codex CLI is waiting
   * for the owner to approve the device login in his own browser. `cloudSessions.completeLogin`
   * with the loginId finishes the start. The URL and code are one-time and expire in minutes;
   * they are not secrets once used. `sessionId` is the Box's record, so the owner can cancel
   * (cloudSessions.stop) while the login waits.
   */
  Schema.Struct({
    kind: Schema.Literal("loginRequired"),
    loginId: Schema.String,
    sessionId: Schema.String,
    verificationUrl: Schema.String,
    userCode: Schema.String,
    /** Unix ms when the code stops working (the CLI's own expiry, or 15 minutes when it says none). */
    expiresAt: Schema.Number,
  }),
  /**
   * T29: the device login could not even begin. `device-code-disabled`: the owner must enable
   * device-code sign-in in his ChatGPT security settings first. `failed`: anything else; the
   * detail stays in the host log. The Box was destroyed either way.
   */
  Schema.Struct({
    kind: Schema.Literal("loginUnavailable"),
    reason: Schema.Literals(["device-code-disabled", "failed"]),
  }),
]);
export type CloudSessionStartResult = typeof CloudSessionStartResult.Type;

/**
 * One Box crate started itself, from its own record (matched by recorded id, never by listing the
 * account). `unknown` means the provider could not be reached or no longer answers for it.
 */
export const CloudBoxSummary = Schema.Struct({
  sessionId: Schema.String,
  repo: Schema.String,
  branch: Schema.String,
  startedAt: Schema.Number,
  status: Schema.Literals(["running", "paused", "unknown"]),
  /**
   * T29: the Box holds a ChatGPT (Codex) login. It is never snapshotted or paused, and its
   * stop text tells the owner to disconnect the session in ChatGPT settings. Absent on
   * records from before T29.
   */
  holdsLogin: Schema.optional(Schema.Boolean),
  /**
   * T29: the Box was created for a device login the owner has not completed yet. It counts
   * against the cap and the sweep destroys it when the login expires. Absent before T29.
   */
  loginPending: Schema.optional(Schema.Boolean),
});
export type CloudBoxSummary = typeof CloudBoxSummary.Type;

export const CloudBoxList = Schema.Struct({
  boxes: Schema.Array(CloudBoxSummary),
  /** Starts are refused while this many Boxes are running. */
  cap: Schema.Number,
  /** The running count at which a start returns a cost warning. */
  warnAt: Schema.Number,
});
export type CloudBoxList = typeof CloudBoxList.Type;

/**
 * T25c (design/T25c-setup-button.md): run the standardized setup prompt in a large Box so the
 * agent writes or fixes the repo's t3.json Setup script. Builds nothing: the owner approves the
 * result before `cloudSessions.buildSnapshot` runs the script.
 */
export const CloudSessionSetupInput = Schema.Struct({
  repo: Schema.String,
  branch: Schema.String,
  harness: Schema.String,
  repoVisibility: Schema.optional(Schema.Literals(["public", "private"])),
});
export type CloudSessionSetupInput = typeof CloudSessionSetupInput.Type;

export const CloudSessionSetupResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("setup-complete"),
    /** The full t3.json content the agent produced (its only hand-back). */
    t3Json: Schema.String,
    /** Whether it differs from the branch head's version. */
    changed: Schema.Boolean,
    /** The branch head's version the agent saw, for the client's clean-apply check. */
    previousT3Json: Schema.optional(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("capReached"), cap: Schema.Number, running: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("harnessUnavailable"), harness: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("missingKey"), provider: CloudProviderKeyName }),
  Schema.Struct({ kind: Schema.Literal("notConfigured"), reason: Schema.Literals(["box-key"]) }),
]);
export type CloudSessionSetupResult = typeof CloudSessionSetupResult.Type;

/**
 * T25c: build the environment snapshot from a t3.json the owner approved. The server validates
 * the content and builds exactly what was shown.
 */
export const CloudSessionBuildSnapshotInput = Schema.Struct({
  repo: Schema.String,
  branch: Schema.String,
  /** The approved t3.json content (max 64 KB, must declare a Setup script). */
  t3Json: Schema.String,
});
export type CloudSessionBuildSnapshotInput = typeof CloudSessionBuildSnapshotInput.Type;

export const CloudSessionBuildSnapshotResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("built") }),
  Schema.Struct({ kind: Schema.Literal("capReached"), cap: Schema.Number, running: Schema.Number }),
  Schema.Struct({ kind: Schema.Literal("notConfigured"), reason: Schema.Literals(["box-key"]) }),
]);
export type CloudSessionBuildSnapshotResult = typeof CloudSessionBuildSnapshotResult.Type;

export const CloudSessionStopInput = Schema.Struct({ sessionId: Schema.String });
export type CloudSessionStopInput = typeof CloudSessionStopInput.Type;

export const CloudSessionStopResult = Schema.Union([
  /** The Box was destroyed by its recorded id and the provider no longer has it. */
  Schema.Struct({ kind: Schema.Literal("stopped") }),
  /** No recorded Box has this id. Nothing was touched. */
  Schema.Struct({ kind: Schema.Literal("notFound") }),
]);
export type CloudSessionStopResult = typeof CloudSessionStopResult.Type;

export const CloudSessionReopenInput = Schema.Struct({ sessionId: Schema.String });
export type CloudSessionReopenInput = typeof CloudSessionReopenInput.Type;

/**
 * T26c (design/T26-running-boxes.md): bring a recorded Box back after a Host restart. The answer
 * never carries the credential or a secret.
 */
export const CloudSessionReopenResult = Schema.Union([
  /**
   * The Box answers the derived credential and is back on the gateway. `restarted` means the
   * crate server in the Box had died and was started again: any turn that was running is gone.
   */
  Schema.Struct({ kind: Schema.Literal("ready"), restarted: Schema.Boolean }),
  /** No recorded Box has this id. Nothing was touched. */
  Schema.Struct({ kind: Schema.Literal("notFound") }),
  /** The provider no longer has the Box. Its record was dropped. */
  Schema.Struct({ kind: Schema.Literal("gone") }),
  /** The provider could not be reached or did not answer in time. The record was kept. */
  Schema.Struct({ kind: Schema.Literal("unreachable") }),
  /** The Box is there but its server does not answer, even after an in-place restart. The record and the Box are kept; stopping it is the owner's call. */
  Schema.Struct({ kind: Schema.Literal("unhealthy") }),
]);
export type CloudSessionReopenResult = typeof CloudSessionReopenResult.Type;

/**
 * T29: finish a start that answered `loginRequired`. The server checks the login with
 * `codex login status` in the Box (exit code only; crate never reads the auth file), starts
 * the crate server, and only then puts the Box on the gateway.
 */
export const CloudSessionCompleteLoginInput = Schema.Struct({ loginId: Schema.String });
export type CloudSessionCompleteLoginInput = typeof CloudSessionCompleteLoginInput.Type;

export const CloudSessionCompleteLoginResult = Schema.Union([
  /** The login is done and the session is up; same shape as a plain started start. */
  Schema.Struct({
    kind: Schema.Literal("started"),
    sessionId: Schema.String,
    boxId: Schema.String,
    startedAt: Schema.Number,
    workdir: Schema.String,
    costWarning: Schema.optional(Schema.Struct({ running: Schema.Number })),
  }),
  /** The owner has not approved in his browser yet. Nothing failed; ask again. */
  Schema.Struct({ kind: Schema.Literal("loginPending") }),
  /**
   * The login cannot complete. `expired`: the code's time limit passed. `denied`: the owner or
   * OpenAI refused it. `stopped`: the owner stopped the Box while the login waited. `failed`:
   * anything else; the detail stays in the host log. The Box was destroyed in every case.
   */
  Schema.Struct({
    kind: Schema.Literal("loginFailed"),
    reason: Schema.Literals(["expired", "denied", "stopped", "failed"]),
  }),
  /** No pending login has this id (already finished, or the host restarted). */
  Schema.Struct({ kind: Schema.Literal("notFound") }),
]);
export type CloudSessionCompleteLoginResult = typeof CloudSessionCompleteLoginResult.Type;

/** A real failure (provider down, git fetch failed). The detail stays in the host log; it can carry a repo name, never a secret. */
export class CloudSessionError extends Schema.TaggedError<CloudSessionError>()(
  "CloudSessionError",
  {
    reason: Schema.Literals([
      "invalid-request",
      "start-failed",
      "stop-failed",
      "list-failed",
      "reopen-failed",
      "setup-failed",
      "login-failed",
    ]),
  },
) {
  override get message(): string {
    return this.reason === "invalid-request"
      ? "The repository or branch name is not valid for a cloud box."
      : this.reason === "start-failed"
        ? "The cloud box could not be started. Nothing was left running."
        : this.reason === "stop-failed"
          ? "The cloud box could not be stopped. It is still listed, so you can try again."
          : this.reason === "reopen-failed"
            ? "The cloud box could not be reopened. It is still listed, so you can try again."
            : this.reason === "setup-failed"
              ? "The project setup could not be completed. Nothing was left running."
              : this.reason === "login-failed"
                ? "The ChatGPT login could not be completed. Nothing was left running."
                : "The list of cloud boxes could not be read.";
  }
}
