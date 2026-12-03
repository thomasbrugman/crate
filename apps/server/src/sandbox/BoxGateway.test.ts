// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
import * as Http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";
import { buildUpstreamUrl, makeBoxGateway, parseGatewayPath } from "./BoxGateway.ts";

const TOKEN = "upstream-secret-token";
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const listen = (server: Http.Server): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      closers.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
      resolve((server.address() as AddressInfo).port);
    });
  });

/** Fake Box: requires the bearer header on HTTP and WebSocket, echoes frames. */
async function startFakeBox(options: { rejectFirst?: boolean } = {}) {
  const seen: Array<Http.IncomingHttpHeaders> = [];
  let rejects = options.rejectFirst ? 1 : 0;
  const wss = new WebSocketServer({ noServer: true });
  const server = Http.createServer((req, res) => {
    seen.push(req.headers);
    if (rejects > 0) { rejects -= 1; res.writeHead(401).end(); return; }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401).end(); return; }
    if (req.url === "/redirect") { res.writeHead(302, { location: "/elsewhere" }).end(); return; }
    res.writeHead(200, { "content-type": "text/plain" }).end(`hello ${req.method} ${req.url}`);
  });
  server.on("upgrade", (req, socket, head) => {
    seen.push(req.headers);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n"); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => ws.on("message", (d, bin) => ws.send(d, { binary: bin })));
  });
  const port = await listen(server);
  return { port, seen };
}

async function startGateway(boxPort: number, opts: { authorized?: boolean; known?: boolean; previews?: { count: number } } = {}) {
  const previews = opts.previews ?? { count: 0 };
  const gateway = makeBoxGateway({
    authorize: () => opts.authorized ?? true,
    resolveBox: (id) =>
      id === "box1" && (opts.known ?? true)
        ? { preview: async () => { previews.count += 1; return { url: `http://127.0.0.1:${boxPort}`, headers: { authorization: `Bearer ${TOKEN}` } }; } }
        : undefined,
  });
  const server = Http.createServer(async (req, res) => { if (!(await gateway.handleHttp(req, res))) res.writeHead(404).end("outside"); });
  server.on("upgrade", (req, socket, head) => { void gateway.handleUpgrade(req, socket, head); });
  return { port: await listen(server), previews };
}

describe("parseGatewayPath", () => {
  it("accepts clean paths and keeps the query", () => {
    expect(parseGatewayPath("/box/abc/api/x?y=1", "/box/")).toEqual({ id: "abc", rest: "/api/x?y=1" });
    expect(parseGatewayPath("/box/abc", "/box/")).toEqual({ id: "abc", rest: "/" });
  });
  it("rejects traversal, double slash, bad ids and backslashes", () => {
    for (const url of ["/box/abc/../x", "/box/abc/%2e%2e/x", "/box/abc//evil.com", "/box/a b/x", "/box//x", "/box/abc/a\\b", "/box/abc/%zz"]) {
      expect(parseGatewayPath(url, "/box/")).toBeUndefined();
    }
  });
});

describe("buildUpstreamUrl", () => {
  it("stays on the base origin and path", () => {
    expect(buildUpstreamUrl("https://box.example/p/", "/a?b=1")?.href).toBe("https://box.example/p/a?b=1");
    expect(buildUpstreamUrl("https://box.example", "@evil.com/x")).toBeUndefined();
  });
});

describe("BoxGateway", () => {
  it("adds the bearer, strips client credentials, and a direct call gets 401", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const direct = await fetch(`http://127.0.0.1:${box.port}/x`);
    expect(direct.status).toBe(401);
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/api/ping?a=1`, { headers: { authorization: "Bearer client-attempt", cookie: "session=1" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello GET /api/ping?a=1");
    const last = box.seen.at(-1)!;
    expect(last.authorization).toBe(`Bearer ${TOKEN}`);
    expect(last.cookie).toBeUndefined();
  });

  it("rejects unauthenticated and unknown boxes without contacting upstream", async () => {
    const box = await startFakeBox();
    const denied = await startGateway(box.port, { authorized: false });
    expect((await fetch(`http://127.0.0.1:${denied.port}/box/box1/x`)).status).toBe(401);
    const unknown = await startGateway(box.port, { known: false });
    expect((await fetch(`http://127.0.0.1:${unknown.port}/box/box1/x`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${unknown.port}/box/other/x`)).status).toBe(404);
    expect(box.seen.length).toBe(0);
  });

  it("ignores paths outside the prefix", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const res = await fetch(`http://127.0.0.1:${gw.port}/other`);
    expect(await res.text()).toBe("outside");
  });

  it("refreshes the preview once after an upstream 401", async () => {
    const box = await startFakeBox({ rejectFirst: true });
    const gw = await startGateway(box.port);
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/x`);
    expect(res.status).toBe(200);
    expect(gw.previews.count).toBe(2);
  });

  it("keeps redirects inside the gateway", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/redirect`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/elsewhere");
  });

  it("proxies websocket frames both ways and propagates close", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/box/box1/ws`);
    const echoed = await new Promise<string>((resolve, reject) => {
      ws.on("open", () => ws.send("ping"));
      ws.on("message", (d) => resolve(d.toString()));
      ws.on("error", reject);
    });
    expect(echoed).toBe("ping");
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.close(1000);
    expect(await closed).toBe(1000);
    expect(box.seen.at(-1)!.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("refuses websocket upgrades for unauthenticated clients and unknown boxes", async () => {
    const box = await startFakeBox();
    const denied = await startGateway(box.port, { authorized: false });
    const unknown = await startGateway(box.port, { known: false });
    for (const port of [denied.port, unknown.port]) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/box/box1/ws`);
      const status = await new Promise<number>((resolve) => {
        ws.on("unexpected-response", (_r, res) => resolve(res.statusCode ?? 0));
        ws.on("error", () => resolve(0));
      });
      expect([401, 404]).toContain(status);
    }
    expect(box.seen.length).toBe(0);
  });
});
