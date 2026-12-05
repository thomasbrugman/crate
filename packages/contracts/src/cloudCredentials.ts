/**
 * T24: wire types for the Cloud box keys screen (docs/crate/design/T24-keys-screen.md).
 * Values are accepted only in the set and save payloads and are never returned. Listing carries
 * names, labels, scopes and the last 4 characters.
 */
import * as Schema from "effect/Schema";

export const CloudProviderKeyName = Schema.Literals(["anthropic", "openai"]);
export type CloudProviderKeyName = typeof CloudProviderKeyName.Type;

export const CloudTokenScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("private") }),
  Schema.Struct({ kind: Schema.Literal("public") }),
  Schema.Struct({ kind: Schema.Literal("all") }),
  Schema.Struct({ kind: Schema.Literal("repos"), repos: Schema.Array(Schema.String) }),
]);
export type CloudTokenScope = typeof CloudTokenScope.Type;

/**
 * T29 (design/T29-subscription-login.md): how Codex in a Box authenticates. `apiKey` is the
 * shipped path (the saved OpenAI key signs Codex in). `chatgpt` starts the official CLI's
 * device login in the Box when no OpenAI key is saved. Claude has no choice here: it stays on
 * API keys until Anthropic answers the subscription-login question in writing.
 */
export const CloudOpenaiLoginMethod = Schema.Literals(["apiKey", "chatgpt"]);
export type CloudOpenaiLoginMethod = typeof CloudOpenaiLoginMethod.Type;

export const CloudCredentialSummary = Schema.Struct({
  providers: Schema.Array(
    Schema.Struct({ name: CloudProviderKeyName, last4: Schema.optional(Schema.String) }),
  ),
  tokens: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      scope: CloudTokenScope,
      last4: Schema.optional(Schema.String),
    }),
  ),
  /** How Codex in a Box signs in (T29). Never a secret. */
  openaiLogin: CloudOpenaiLoginMethod,
});
export type CloudCredentialSummary = typeof CloudCredentialSummary.Type;

/** T29: the owner's OpenAI login choice. Carries no secret. */
export const CloudSetOpenaiLoginInput = Schema.Struct({ method: CloudOpenaiLoginMethod });
export type CloudSetOpenaiLoginInput = typeof CloudSetOpenaiLoginInput.Type;

/** The value is a secret: it is sent once and never echoed, logged or stored in a span. */
export const CloudSetProviderKeyInput = Schema.Struct({
  provider: CloudProviderKeyName,
  value: Schema.String,
});
export type CloudSetProviderKeyInput = typeof CloudSetProviderKeyInput.Type;

export const CloudRemoveProviderKeyInput = Schema.Struct({ provider: CloudProviderKeyName });
export type CloudRemoveProviderKeyInput = typeof CloudRemoveProviderKeyInput.Type;

export const CloudSaveTokenInput = Schema.Struct({
  /** Present to replace an existing token. */
  id: Schema.optional(Schema.String),
  label: Schema.String,
  scope: CloudTokenScope,
  value: Schema.String,
});
export type CloudSaveTokenInput = typeof CloudSaveTokenInput.Type;

export const CloudSaveTokenResult = Schema.Struct({ id: Schema.String });
export type CloudSaveTokenResult = typeof CloudSaveTokenResult.Type;

export const CloudRemoveTokenInput = Schema.Struct({ id: Schema.String });
export type CloudRemoveTokenInput = typeof CloudRemoveTokenInput.Type;

/** Carries a reason and a name, never a value. */
export class CloudCredentialError extends Schema.TaggedError<CloudCredentialError>()(
  "CloudCredentialError",
  {
    reason: Schema.Literals(["invalid-name", "empty-value", "invalid-value", "missing", "storage"]),
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `${this.resource}: ${this.reason}`;
  }
}
