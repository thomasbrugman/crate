// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
/**
 * Ticket T25a (3/4): mounts the Box gateway on the host's HTTP server (design/T25-cloud-thread.md).
 *
 * The gateway speaks Node `http`, so it sits in front of the Effect router: `routeBoxGateway`
 * wraps the Node server's `emit` and hands `/box/...` requests and upgrades to the gateway when
 * one is installed. Everything else, and every `/box/` request while no gateway is installed
 * (start-up), reaches the normal router unchanged. The session check is the host's own
 * authentication (cookie or bearer) with the operate scope; the CSRF and origin rules from T20
 * run inside the gateway.
 */
import type * as Http from "node:http";
import type { Duplex } from "node:stream";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpServerRequest } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { makeBoxGateway, type BoxGateway } from "./BoxGateway.ts";
import * as CloudSessions from "./CloudSessions.ts";

export const BOX_GATEWAY_PREFIX = "/box/";

/** Where the layer installs the gateway and the server wrapper reads it. */
export interface BoxGatewayHolder {
  current: BoxGateway | undefined;
}

export const boxGatewayHolder: BoxGatewayHolder = { current: undefined };

/**
 * Routes `/box/` requests and upgrades to the installed gateway before any other listener sees
 * them. Without an installed gateway the event is emitted as usual.
 */
export function routeBoxGateway<T extends Http.Server>(
  server: T,
  holder: BoxGatewayHolder = boxGatewayHolder,
): T {
  const originalEmit = server.emit.bind(server) as (
    event: string | symbol,
    ...args: any[]
  ) => boolean;
  const isBoxUrl = (request: Http.IncomingMessage) =>
    request.url?.startsWith(BOX_GATEWAY_PREFIX) === true;
  server.emit = ((event: string | symbol, ...args: any[]): boolean => {
    const gateway = holder.current;
    if (gateway !== undefined && event === "request") {
      const [request, response] = args as [Http.IncomingMessage, Http.ServerResponse];
      if (isBoxUrl(request)) {
        void gateway.handleHttp(request, response).catch(() => response.destroy());
        return true;
      }
    }
    if (gateway !== undefined && event === "upgrade") {
      const [request, socket, head] = args as [Http.IncomingMessage, Duplex, Buffer];
      if (isBoxUrl(request)) {
        void gateway.handleUpgrade(request, socket, head).catch(() => socket.destroy());
        return true;
      }
    }
    return originalEmit(event, ...args);
  }) as T["emit"];
  return server;
}

/** The gateway's request, as the host's auth sees any other request: headers, method and URL. */
function toAuthRequest(request: Http.IncomingMessage): HttpServerRequest.HttpServerRequest {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    try {
      for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
    } catch {
      // An unusable header is dropped; a missing credential then fails the check.
    }
  }
  const host = request.headers.host ?? "localhost";
  return HttpServerRequest.fromWeb(
    new Request(`http://${host}${request.url ?? "/"}`, {
      method: request.method === "HEAD" ? "GET" : (request.method ?? "GET"),
      headers,
    }),
  );
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const sessions = yield* CloudSessions.CloudSessions;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const gateway = makeBoxGateway({
      prefix: BOX_GATEWAY_PREFIX,
      resolveBox: sessions.resolveBox,
      // Any signed-in session that may operate threads can reach a Box it knows the id of. Ids are
      // random and only come back to the session that started the Box.
      authorize: (request) =>
        runPromise(
          auth.authenticateHttpRequest(toAuthRequest(request)).pipe(
            Effect.match({
              onFailure: () => false,
              onSuccess: (session) => session.scopes.includes(AuthOrchestrationOperateScope),
            }),
          ),
        ),
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        boxGatewayHolder.current = gateway;
      }),
      () =>
        Effect.sync(() => {
          boxGatewayHolder.current = undefined;
        }),
    );
  }),
);
