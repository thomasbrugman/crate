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
  }),
  Schema.Struct({ kind: Schema.Literal("harnessUnavailable"), harness: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("missingKey"), provider: CloudProviderKeyName }),
  Schema.Struct({ kind: Schema.Literal("noSnapshot") }),
  /** Cloud Boxes are not set up on this host. `box-key`: no Upstash Box key. `server-command`: no crate server for the Box. */
  Schema.Struct({
    kind: Schema.Literal("notConfigured"),
    reason: Schema.Literals(["box-key", "server-command"]),
  }),
]);
export type CloudSessionStartResult = typeof CloudSessionStartResult.Type;

/** A real failure (provider down, git fetch failed). The detail stays in the host log; it can carry a repo name, never a secret. */
export class CloudSessionError extends Schema.TaggedError<CloudSessionError>()(
  "CloudSessionError",
  {
    reason: Schema.Literals(["invalid-request", "start-failed"]),
  },
) {
  override get message(): string {
    return this.reason === "invalid-request"
      ? "The repository or branch name is not valid for a cloud box."
      : "The cloud box could not be started. Nothing was left running.";
  }
}
