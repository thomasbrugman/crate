// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Digest is effectful; this resolves the credential once at startup.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId } from "@t3tools/contracts";
import * as Mac from "effect/crypto/Mac";
import * as DateTime from "effect/DateTime";

/**
 * Ticket T25a (4/4): the owner credential a crate server running inside a cloud Box accepts from
 * the host gateway (design/T25-cloud-thread.md).
 *
 * The preview transport uses `Authorization` for the provider's bearer, so the host sends its own
 * credential in `X-Crate-Box-Credential`. It does nothing unless `CRATE_BOX_CREDENTIAL` is set in
 * the server's environment, which only a session Box does. A normal crate server never reads it.
 */
export const BOX_CREDENTIAL_ENV = "CRATE_BOX_CREDENTIAL";
export const BOX_CREDENTIAL_HEADER = "x-crate-box-credential";
export const BOX_SESSION_PREFIX = "box-credential-";
/** The host creates 256-bit credentials. A shorter value is a misconfiguration and stays off. */
export const BOX_CREDENTIAL_MIN_LENGTH = 32;
export const BOX_SESSION_EXPIRES_AT = DateTime.makeUnsafe("9999-12-31T23:59:59.999Z");

export function resolveBoxCredentialAuth(credential: string | undefined) {
  const value = credential?.trim() ?? "";
  if (value.length < BOX_CREDENTIAL_MIN_LENGTH) return undefined;
  const hash = NodeCrypto.createHash("sha256").update(value).digest();
  return {
    sessionId: AuthSessionId.make(`${BOX_SESSION_PREFIX}${hash.toString("hex").slice(0, 32)}`),
    matches: (presented: string) =>
      Mac.timingSafeEqual(hash, NodeCrypto.createHash("sha256").update(presented).digest()),
  };
}
