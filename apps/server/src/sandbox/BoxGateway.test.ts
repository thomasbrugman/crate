// @effect-diagnostics nodeBuiltinImport:off globalFetch:off globalTimers:off
import * as Http from "node:http";
import * as Net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";
import {
  assertSafeGatewayBoxHeaders,
  buildUpstreamUrl,
  makeBoxGateway,
  parseGatewayPath,
  rewriteRedirect,
  safeCloseCode,
  type BoxGatewayOptions,
} from "./BoxGateway.ts";

const TOKEN = "upstream-secret-token";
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface FakeBoxOptions {
  rejectFirst?: boolean;
  rejectFirstWs?: boolean;
  upgradeDelayMs?: number;
  streamDelayMs?: number;
}

/** Fake Box: requires the bearer header on HTTP and WebSocket, echoes frames. */
async function startFakeBox(options: FakeBoxOptions = {}) {
  const seen: Array<Http.IncomingHttpHeaders> = [];
  const bodies: string[] = [];
  const state = { openSockets: 0, port: 0 };
  let rejects = options.rejectFirst ? 1 : 0;
  let wsRejects = options.rejectFirstWs ? 1 : 0;
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (offered) => (offered.has("crate.v1") ? "crate.v1" : false),
  });
  const server = Http.createServer((req, res) => {
    seen.push(req.headers);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString());
      if (rejects > 0) {
        rejects -= 1;
        res.writeHead(401).end();
        return;
      }
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      const leak = {
        "set-cookie": "host=hijacked",
        "www-authenticate": "Basic realm=x",
        "access-control-allow-origin": "*",
        "access-control-allow-credentials": "true",
      };
      switch (req.url) {
        case "/redirect-relative":
          res.writeHead(302, { location: "/elsewhere" }).end();
          return;
        case "/redirect-foreign":
          res.writeHead(302, { location: "http://evil.example/x" }).end();
          return;
        case "/redirect-protocol-relative":
          res.writeHead(302, { location: "//evil.example/x" }).end();
          return;
        case "/redirect-lookalike":
          // Same text prefix as the box origin but a different port.
          res.writeHead(302, { location: `http://127.0.0.1:${state.port}0/x` }).end();
          return;
        case "/redirect-absolute-same":
          res.writeHead(302, { location: `http://127.0.0.1:${state.port}/inside?q=1` }).end();
          return;
        case "/leaky":
          res
            .writeHead(200, {
              ...leak,
              "service-worker-allowed": "/",
              "clear-site-data": '"cookies"',
              refresh: "0; url=http://evil.example",
            })
            .end("ok");
          return;
        case "/stream":
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("first;");
          setTimeout(() => res.end("second"), options.streamDelayMs ?? 0);
          return;
        default:
          res
            .writeHead(200, { "content-type": "text/plain" })
            .end(`hello ${req.method} ${req.url}`);
      }
    });
  });
  server.on("upgrade", (req, socket, head) => {
    seen.push(req.headers);
    if (req.headers.authorization !== `Bearer ${TOKEN}` || wsRejects > 0) {
      wsRejects = Math.max(0, wsRejects - 1);
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = () =>
      wss.handleUpgrade(req, socket, head, (ws) => {
        state.openSockets += 1;
        ws.on("close", () => {
          state.openSockets -= 1;
        });
        ws.on("message", (d, bin) => ws.send(d, { binary: bin }));
      });
    if (options.upgradeDelayMs) setTimeout(accept, options.upgradeDelayMs);
    else accept();
  });
  state.port = await listen(server);
  return { port: state.port, seen, bodies, state };
}

type Overrides = Partial<BoxGatewayOptions> & {
  previewDelayMs?: number;
  authorized?: boolean;
  known?: boolean;
  previews?: { count: number };
  boxHeaders?: Record<string, string>;
};

async function startGateway(boxPort: number, opts: Overrides = {}) {
  const previews = opts.previews ?? { count: 0 };
  const authorizedIds: string[] = [];
  const gateway = makeBoxGateway({
    authorize: (_req, id) => {
      authorizedIds.push(id);
      return opts.authorized ?? true;
    },
    resolveBox: (id) =>
      id === "box1" && (opts.known ?? true)
        ? {
            ...(opts.boxHeaders ? { headers: opts.boxHeaders } : {}),
            preview: async () => {
              previews.count += 1;
              if (opts.previewDelayMs) await sleep(opts.previewDelayMs);
              return {
                url: `http://127.0.0.1:${boxPort}`,
                headers: { authorization: `Bearer ${TOKEN}` },
              };
            },
          }
        : undefined,
    ...(opts.requestTimeoutMs !== undefined ? { requestTimeoutMs: opts.requestTimeoutMs } : {}),
    ...(opts.maxBodyBytes !== undefined ? { maxBodyBytes: opts.maxBodyBytes } : {}),
    ...(opts.maxPayloadBytes !== undefined ? { maxPayloadBytes: opts.maxPayloadBytes } : {}),
    ...(opts.highWaterBytes !== undefined ? { highWaterBytes: opts.highWaterBytes } : {}),
    ...(opts.isOriginAllowed ? { isOriginAllowed: opts.isOriginAllowed } : {}),
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
  const server = Http.createServer(async (req, res) => {
    if (!(await gateway.handleHttp(req, res))) res.writeHead(404).end("outside");
  });
  server.on("upgrade", (req, socket, head) => {
    void gateway.handleUpgrade(req, socket, head);
  });
  return { port: await listen(server), previews, authorizedIds };
}

const wsStatus = (url: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("unexpected-response", (_r, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => {
      ws.close();
      resolve(101);
    });
    ws.on("error", () => resolve(0));
  });

describe("parseGatewayPath", () => {
  it("accepts clean paths and keeps the query", () => {
    expect(parseGatewayPath("/box/abc/api/x?y=1", "/box/")).toEqual({
      id: "abc",
      rest: "/api/x?y=1",
    });
    expect(parseGatewayPath("/box/abc", "/box/")).toEqual({ id: "abc", rest: "/" });
  });
  it("rejects traversal, double slash, bad ids and backslashes", () => {
    for (const url of [
      "/box/abc/../x",
      "/box/abc/%2e%2e/x",
      "/box/abc//evil.com",
      "/box/a b/x",
      "/box//x",
      "/box/abc/a\\b",
      "/box/abc/%zz",
    ]) {
      expect(parseGatewayPath(url, "/box/")).toBeUndefined();
    }
  });
});

describe("buildUpstreamUrl", () => {
  it("stays on the base origin and path", () => {
    expect(buildUpstreamUrl("https://box.example/p/", "/a?b=1")?.href).toBe(
      "https://box.example/p/a?b=1",
    );
    expect(buildUpstreamUrl("https://box.example", "@evil.com/x")).toBeUndefined();
  });
});

describe("rewriteRedirect", () => {
  const request = new URL("https://box.example/p/dir/page");
  const rw = (loc: string) => rewriteRedirect(loc, request, "https://box.example/p", "/box/", "b1");
  it("keeps same-origin targets inside the gateway", () => {
    expect(rw("/p/next?a=1#h")).toBe("/box/b1/next?a=1#h");
    expect(rw("other")).toBe("/box/b1/dir/other");
    expect(rw("https://box.example/p")).toBe("/box/b1/");
  });
  it("refuses foreign hosts, lookalike hosts, other ports, other paths and protocol-relative targets", () => {
    for (const loc of [
      "https://evil.example/x",
      "https://box.example.evil.com/p/x",
      "https://box.example:8443/p/x",
      "http://box.example/p/x",
      "//evil.example/p/x",
      "/other/x",
      "/p/../other",
    ]) {
      expect(rw(loc)).toBeUndefined();
    }
  });
});

describe("safeCloseCode", () => {
  it("maps codes that cannot be sent", () => {
    expect(safeCloseCode(1005)).toBe(1000);
    expect(safeCloseCode(1006)).toBe(1000);
    expect(safeCloseCode(1015)).toBe(1000);
    expect(safeCloseCode(1001)).toBe(1001);
    expect(safeCloseCode(4001)).toBe(4001);
    expect(safeCloseCode(999)).toBe(1011);
    expect(safeCloseCode(5000)).toBe(1011);
  });
});

describe("BoxGateway HTTP", () => {
  it("adds the bearer, strips client credentials and identity headers, and a direct call gets 401", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port, {
      boxHeaders: { "x-crate-box-credential": "pairing-1" },
    });
    expect((await fetch(`http://127.0.0.1:${box.port}/x`)).status).toBe(401);
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/api/ping?a=1`, {
      headers: {
        authorization: "Bearer client-attempt",
        cookie: "session=1",
        origin: "http://host.example",
        referer: "http://host.example/page",
        forwarded: "for=1.2.3.4",
        "x-forwarded-for": "1.2.3.4",
        "x-forwarded-host": "host.example",
        "x-forwarded-proto": "https",
        "x-real-ip": "1.2.3.4",
        "x-crate-box-credential": "client-forged",
      },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello GET /api/ping?a=1");
    const last = box.seen.at(-1)!;
    expect(last.authorization).toBe(`Bearer ${TOKEN}`);
    expect(last["x-crate-box-credential"]).toBe("pairing-1");
    for (const name of [
      "cookie",
      "origin",
      "referer",
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-host",
      "x-forwarded-proto",
      "x-real-ip",
    ]) {
      expect(last[name]).toBeUndefined();
    }
    expect(last.host).toBe(`127.0.0.1:${box.port}`);
    expect(gw.authorizedIds).toContain("box1");
  });

  it("forwards POST bodies", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/submit`, {
      method: "POST",
      body: "payload-123",
      headers: { "content-type": "text/plain" },
    });
    expect(await res.text()).toBe("hello POST /submit");
    expect(box.bodies.at(-1)).toBe("payload-123");
  });

  it("rejects bodies over the cap", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port, { maxBodyBytes: 10 });
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/submit`, {
      method: "POST",
      body: "x".repeat(100),
    });
    expect(res.status).toBe(413);
    expect(box.seen.length).toBe(0);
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
    expect(await (await fetch(`http://127.0.0.1:${gw.port}/other`)).text()).toBe("outside");
  });

  it("refreshes the preview once after an upstream 401", async () => {
    const box = await startFakeBox({ rejectFirst: true });
    const gw = await startGateway(box.port);
    expect((await fetch(`http://127.0.0.1:${gw.port}/box/box1/x`)).status).toBe(200);
    expect(gw.previews.count).toBe(2);
  });

  it("drops Set-Cookie, WWW-Authenticate and CORS headers from Box responses", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/leaky`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("service-worker-allowed")).toBeNull();
    expect(res.headers.get("clear-site-data")).toBeNull();
    expect(res.headers.get("refresh")).toBeNull();
  });

  it("does not cut off a streaming response after the request timeout", async () => {
    const box = await startFakeBox({ streamDelayMs: 400 });
    const gw = await startGateway(box.port, { requestTimeoutMs: 100 });
    const res = await fetch(`http://127.0.0.1:${gw.port}/box/box1/stream`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("first;second");
  });

  it("rewrites redirects into the gateway and refuses foreign ones", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const get = (path: string) =>
      fetch(`http://127.0.0.1:${gw.port}/box/box1${path}`, { redirect: "manual" });
    const relative = await get("/redirect-relative");
    expect(relative.status).toBe(302);
    expect(relative.headers.get("location")).toBe("/box/box1/elsewhere");
    const sameAbsolute = await get("/redirect-absolute-same");
    expect(sameAbsolute.headers.get("location")).toBe("/box/box1/inside?q=1");
    for (const path of [
      "/redirect-foreign",
      "/redirect-protocol-relative",
      "/redirect-lookalike",
    ]) {
      const res = await get(path);
      expect(res.status).toBe(502);
      expect(res.headers.get("location")).toBeNull();
    }
  });
});

describe("BoxGateway CSRF and origin config", () => {
  const post = (port: number, headers: Record<string, string>, method = "POST") =>
    fetch(`http://127.0.0.1:${port}/box/box1/submit`, { method, body: "x", headers });

  it("refuses unsafe methods from another site and lets same-origin and non-browser calls through", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const before = box.seen.length;
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect((await post(gw.port, { "sec-fetch-site": "cross-site" }, method)).status).toBe(403);
      expect((await post(gw.port, { "sec-fetch-site": "same-site" }, method)).status).toBe(403);
      expect((await post(gw.port, { origin: "http://evil.example" }, method)).status).toBe(403);
    }
    expect(box.seen.length).toBe(before);
    expect(
      (
        await post(gw.port, {
          "sec-fetch-site": "same-origin",
          origin: `http://127.0.0.1:${gw.port}`,
        })
      ).status,
    ).toBe(200);
    expect((await post(gw.port, { "sec-fetch-site": "none" })).status).toBe(200);
    expect((await post(gw.port, {})).status).toBe(200);
    // Safe methods are not CSRF-checked here.
    expect(
      (
        await fetch(`http://127.0.0.1:${gw.port}/box/box1/x`, {
          headers: { "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(200);
  });

  it("uses the configured host origin, so a proxy that rewrites Host still works", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port, { allowedOrigins: ["https://crate.example.com"] });
    expect(
      (
        await post(gw.port, {
          origin: "https://crate.example.com",
          "sec-fetch-site": "same-origin",
        })
      ).status,
    ).toBe(200);
    expect((await post(gw.port, { origin: "https://crate.example.com.evil.example" })).status).toBe(
      403,
    );
    expect((await post(gw.port, { origin: `http://127.0.0.1:${gw.port}` })).status).toBe(403);
    const url = `ws://127.0.0.1:${gw.port}/box/box1/ws`;
    expect(await wsStatus(url, { origin: "https://crate.example.com" })).toBe(101);
    expect(await wsStatus(url, { origin: "https://evil.example" })).toBe(403);
  });

  it("rejects Box credential headers that use authorization or cookie names", async () => {
    for (const name of [
      "authorization",
      "Authorization",
      "cookie",
      "Set-Cookie",
      "proxy-authorization",
      "host",
      "content-length",
      "upgrade",
    ]) {
      expect(() => assertSafeGatewayBoxHeaders({ [name]: "v" }), name).toThrow();
    }
    expect(() => assertSafeGatewayBoxHeaders({ "bad name": "v" })).toThrow();
    expect(() => assertSafeGatewayBoxHeaders({ "x-ok": "a\r\nx: y" })).toThrow();
    expect(() =>
      assertSafeGatewayBoxHeaders({ "x-crate-box-credential": "pairing-1" }),
    ).not.toThrow();
    expect(() => assertSafeGatewayBoxHeaders(undefined)).not.toThrow();
    const box = await startFakeBox();
    const gw = await startGateway(box.port, { boxHeaders: { cookie: "a=b" } });
    expect((await fetch(`http://127.0.0.1:${gw.port}/box/box1/x`)).status).toBe(502);
    expect(await wsStatus(`ws://127.0.0.1:${gw.port}/box/box1/ws`)).toBe(502);
    expect(box.seen.length).toBe(0);
  });
});

describe("BoxGateway WebSocket", () => {
  it("proxies frames both ways, keeps binary frames, propagates close and sends the bearer", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/box/box1/ws`);
    const [text, binary] = await new Promise<[string, Buffer]>((resolve, reject) => {
      const got: Array<{ data: Buffer; isBinary: boolean }> = [];
      ws.on("open", () => {
        ws.send("ping");
        ws.send(Buffer.from([1, 2, 3]));
      });
      ws.on("message", (data, isBinary) => {
        got.push({ data: data as Buffer, isBinary });
        if (got.length === 2) {
          expect(got[1]!.isBinary).toBe(true);
          resolve([got[0]!.data.toString(), got[1]!.data]);
        }
      });
      ws.on("error", reject);
    });
    expect(text).toBe("ping");
    expect([...binary]).toEqual([1, 2, 3]);
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.close(1000);
    expect(await closed).toBe(1000);
    expect(box.seen.at(-1)!.authorization).toBe(`Bearer ${TOKEN}`);
    await sleep(50);
    expect(box.state.openSockets).toBe(0);
  });

  it("returns the subprotocol the Box chose, not the first one offered", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/box/box1/ws`, ["other.v9", "crate.v1"]);
    const chosen = await new Promise<string>((resolve, reject) => {
      ws.on("open", () => resolve(ws.protocol));
      ws.on("error", reject);
    });
    expect(chosen).toBe("crate.v1");
    ws.close();
  });

  it("refreshes the preview once when the first websocket attempt gets a 401", async () => {
    const box = await startFakeBox({ rejectFirstWs: true });
    const gw = await startGateway(box.port);
    expect(await wsStatus(`ws://127.0.0.1:${gw.port}/box/box1/ws`)).toBe(101);
    expect(gw.previews.count).toBe(2);
  });

  it("refuses upgrades for unauthenticated clients and unknown boxes", async () => {
    const box = await startFakeBox();
    const denied = await startGateway(box.port, { authorized: false });
    const unknown = await startGateway(box.port, { known: false });
    expect(await wsStatus(`ws://127.0.0.1:${denied.port}/box/box1/ws`)).toBe(401);
    expect(await wsStatus(`ws://127.0.0.1:${unknown.port}/box/box1/ws`)).toBe(404);
    expect(box.seen.length).toBe(0);
  });

  it("checks Origin on upgrade: foreign origins are refused, same-host and missing are allowed", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port);
    const url = `ws://127.0.0.1:${gw.port}/box/box1/ws`;
    expect(await wsStatus(url, { origin: "http://evil.example" })).toBe(403);
    expect(await wsStatus(url, { origin: `http://127.0.0.1:${gw.port}` })).toBe(101);
    expect(await wsStatus(url)).toBe(101);
  });

  it("closes the Box side when the browser disconnects during the handshake", async () => {
    const box = await startFakeBox({ upgradeDelayMs: 150 });
    const gw = await startGateway(box.port);
    const raw = Net.connect(gw.port, "127.0.0.1");
    await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
    raw.write(
      `GET /box/box1/ws HTTP/1.1\r\nHost: 127.0.0.1:${gw.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    await sleep(40);
    raw.destroy();
    await sleep(500);
    expect(box.state.openSockets).toBe(0);
  });

  it("survives a socket reset while preview() is still pending", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port, { previewDelayMs: 300 });
    const raw = Net.connect(gw.port, "127.0.0.1");
    await new Promise<void>((resolve) => raw.once("connect", () => resolve()));
    raw.write(
      `GET /box/box1/ws HTTP/1.1\r\nHost: 127.0.0.1:${gw.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    await sleep(50);
    raw.resetAndDestroy();
    await sleep(600);
    expect(box.state.openSockets).toBe(0);
    // The gateway still serves requests afterwards.
    expect((await fetch(`http://127.0.0.1:${gw.port}/box/box1/x`)).status).toBe(200);
  });

  it("closes with 1009 when a message is over the payload cap", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port, { maxPayloadBytes: 1024 });
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/box/box1/ws`);
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    ws.send(Buffer.alloc(4096));
    expect(await closed).toBe(1009);
    await sleep(50);
    expect(box.state.openSockets).toBe(0);
  });

  it("delivers a burst of large frames in order with a tiny high-water mark (pause and resume)", async () => {
    const box = await startFakeBox();
    const gw = await startGateway(box.port, { highWaterBytes: 1024 });
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/box/box1/ws`);
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    const count = 40;
    const received: number[] = [];
    const done = new Promise<void>((resolve) => {
      ws.on("message", (d) => {
        received.push((d as Buffer)[0]!);
        if (received.length === count) resolve();
      });
    });
    for (let i = 0; i < count; i += 1) ws.send(Buffer.alloc(64 * 1024, i));
    await done;
    expect(received).toEqual(Array.from({ length: count }, (_, i) => i));
    ws.close();
  });
});
