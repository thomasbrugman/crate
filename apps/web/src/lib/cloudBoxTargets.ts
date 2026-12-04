/** T25b: a cloud Box behind the Host's gateway registers with /box/<sessionId>/ URLs. */
import type { ConnectionTarget } from "@t3tools/client-runtime/connection";

/** The session id a GatewayConnectionTarget points at, from its /box/<sessionId> URL path. */
export function cloudBoxSessionIdFromTarget(target: ConnectionTarget | undefined): string | null {
  if (target === undefined || target._tag !== "GatewayConnectionTarget") return null;
  const match = /\/box\/([^/]+)/.exec(target.httpBaseUrl);
  return match?.[1] ?? null;
}
