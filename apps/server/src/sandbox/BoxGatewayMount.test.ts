// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as Http from "node:http";
import type { AddressInfo } from "node:net";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket } from "ws";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as BoxGatewayMount from "./BoxGatewayMount.ts";
import * as CloudSessions from "./CloudSessions.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const listen = (server: Http.Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      closers.push(
        () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      );
      resolve((server.address() as AddressInfo).port);
    });
  });

/** The Box: records what reached it. */
async function startBox() {
  const seen: Array<Http.IncomingHttpHeaders> = [];
  const server = Http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "text/plain" }).end("from the box");
  });
  return { port: await listen(server), seen };
}

/** The host: a plain Node server that answers "host" for anything the gateway does not take. */
async function startHost(options: { scopes: ReadonlyArray<string>; boxPort: number }) {
  const holder: BoxGatewayMount.BoxGatewayHolder = { current: undefined };
  const server = BoxGatewayMount.routeBoxGateway(
    Http.createServer((_req, res) => void res.writeHead(200).end("host")),
    holder,
  );
  const port = await listen(server);
  const auth = {
    authenticateHttpRequest: (request: { cookies: Record<string, string> }) =>
      request.cookies["crate_session"] === "good"
        ? Effect.succeed({ scopes: options.scopes })
        : Effect.fail(new Error("no session")),
  };
  const sessions = {
    resolveBox: (id: string) =>
      id === "cs_known"
        ? {
            preview: async () => ({
              url: `http://127.0.0.1:${options.boxPort}`,
              headers: { authorization: "Bearer preview" },
            }),
            headers: { "x-crate-box-credential": "box-secret" },
          }
        : undefined,
  };
  const scope = Effect.runSync(Scope.make());
  closers.push(() =>
    Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never)),
  );
  const layer = BoxGatewayMount.layer.pipe(
    Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth as never)),
    Layer.provide(Layer.succeed(CloudSessions.CloudSessions, sessions as never)),
  );
  // The layer installs into the module holder; copy it so this test's server sees it.
  await Effect.runPromise(Layer.buildWithScope(layer, scope));
  holder.current = BoxGatewayMount.boxGatewayHolder.current;
  return { port, holder };
}

const get = (port: number, path: string, cookie?: string, method = "GET", extra = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...extra },
  });

describe("BoxGatewayMount", () => {
  it("leaves every other path to the host's own router", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [AuthOrchestrationOperateScope], boxPort: box.port });
    expect(await (await get(host.port, "/api/anything")).text()).toBe("host");
    expect(box.seen).toHaveLength(0);
  });

  it("refuses a /box/ request without a session, and never reaches the Box", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [AuthOrchestrationOperateScope], boxPort: box.port });
    expect((await get(host.port, "/box/cs_known/")).status).toBe(401);
    expect((await get(host.port, "/box/cs_known/", "crate_session=bad")).status).toBe(401);
    expect(box.seen).toHaveLength(0);
  });

  it("refuses a session that lacks the operate scope", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [], boxPort: box.port });
    expect((await get(host.port, "/box/cs_known/", "crate_session=good")).status).toBe(401);
    expect(box.seen).toHaveLength(0);
  });

  it("answers 404 for a box id this server did not start, after the session check", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [AuthOrchestrationOperateScope], boxPort: box.port });
    expect((await get(host.port, "/box/cs_other/", "crate_session=good")).status).toBe(404);
    expect(box.seen).toHaveLength(0);
  });

  it("proxies a signed-in request with the Box credential and without the browser's cookie", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [AuthOrchestrationOperateScope], boxPort: box.port });
    const reply = await get(host.port, "/box/cs_known/hello", "crate_session=good");
    expect(reply.status).toBe(200);
    expect(await reply.text()).toBe("from the box");
    expect(box.seen).toHaveLength(1);
    expect(box.seen[0]?.["x-crate-box-credential"]).toBe("box-secret");
    expect(box.seen[0]?.cookie).toBeUndefined();
  });

  it("refuses a cross-site state-changing request before the session check", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [AuthOrchestrationOperateScope], boxPort: box.port });
    const reply = await get(host.port, "/box/cs_known/x", "crate_session=good", "POST", {
      origin: "https://evil.example",
    });
    expect(reply.status).toBe(403);
    expect(box.seen).toHaveLength(0);
  });

  it("falls through to the router while no gateway is installed", async () => {
    const holder: BoxGatewayMount.BoxGatewayHolder = { current: undefined };
    const server = BoxGatewayMount.routeBoxGateway(
      Http.createServer((_req, res) => void res.writeHead(200).end("host")),
      holder,
    );
    const port = await listen(server);
    expect(await (await get(port, "/box/cs_known/")).text()).toBe("host");
  });

  it("refuses a WebSocket upgrade without a session, and never reaches the Box", async () => {
    const box = await startBox();
    const host = await startHost({ scopes: [AuthOrchestrationOperateScope], boxPort: box.port });
    const outcome = await new Promise<string>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${host.port}/box/cs_known/ws`);
      socket.on("unexpected-response", (_request, response) => {
        resolve(String(response.statusCode));
        response.resume();
      });
      socket.on("open", () => resolve("open"));
      socket.on("error", () => undefined);
    });
    expect(outcome).toBe("401");
    expect(box.seen).toHaveLength(0);
  });
});
