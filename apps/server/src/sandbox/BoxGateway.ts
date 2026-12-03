// @effect-diagnostics nodeBuiltinImport:off globalFetch:off
/**
 * Ticket T16 (T3 step 3): host gateway to a Box (docs/crate/design/T3-gateway.md).
 *
 * `/box/<id>/...` on the host is proxied to the Box's preview URL with the preview headers (the
 * Upstash bearer) added. The browser never sees those headers. Only boxes found in the host's own
 * registry are reachable; the client never supplies a URL.
 */
import * as Http from "node:http";
import * as Https from "node:https";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import type { CratePreview } from "./SandboxProvider.ts";

export interface GatewayBox {
  /** Returns a fresh preview (URL plus required headers). Called again after an upstream 401. */
  preview(): Promise<CratePreview>;
}

export interface BoxGatewayOptions {
  /** Registry lookup. Must only return boxes the host created. */
  readonly resolveBox: (id: string) => GatewayBox | undefined;
  /** The host's normal session check. */
  readonly authorize: (request: Http.IncomingMessage) => boolean | Promise<boolean>;
  readonly prefix?: string;
  /** Close a websocket pair when one side has more than this many bytes queued. */
  readonly maxBufferedBytes?: number;
}

export interface BoxGateway {
  /** Returns false when the request is not under the gateway prefix. */
  handleHttp(request: Http.IncomingMessage, response: Http.ServerResponse): Promise<boolean>;
  /** Returns false when the request is not under the gateway prefix. */
  handleUpgrade(request: Http.IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean>;
}

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
/** Never forwarded from the client: the gateway supplies its own credentials. */
const CLIENT_ONLY = new Set(["host", "authorization", "cookie", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "origin", "content-length"]);

export interface ParsedGatewayPath {
  readonly id: string;
  /** Path below the box, always starts with "/", plus the query string. */
  readonly rest: string;
}

/** Splits `/box/<id>/rest?query`. Returns undefined for anything that is not a clean gateway path. */
export function parseGatewayPath(url: string, prefix: string): ParsedGatewayPath | undefined {
  if (!url.startsWith(prefix)) return undefined;
  const queryIndex = url.indexOf("?");
  const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : url.slice(queryIndex);
  const tail = pathname.slice(prefix.length);
  const slash = tail.indexOf("/");
  const id = slash === -1 ? tail : tail.slice(0, slash);
  const path = slash === -1 ? "/" : tail.slice(slash);
  if (!ID_PATTERN.test(id)) return undefined;
  if (/[\\\u0000-\u001f]/.test(path)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return undefined;
  }
  if (decoded.split("/").some((segment) => segment === "..") || /[\\\u0000-\u001f]/.test(decoded)) return undefined;
  if (path.startsWith("//")) return undefined;
  return { id, rest: path + query };
}

/** Joins the box base URL and the client path; refuses anything that leaves the base origin or path. */
export function buildUpstreamUrl(baseUrl: string, rest: string): URL | undefined {
  const base = new URL(baseUrl);
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  const url = new URL(`${base.origin}${basePath}${rest}`);
  if (url.origin !== base.origin) return undefined;
  if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return undefined;
  return url;
}

function forwardHeaders(request: Http.IncomingMessage, preview: CratePreview): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (value === undefined || HOP_BY_HOP.has(lower) || CLIENT_ONLY.has(lower) || lower.startsWith("sec-websocket-")) continue;
    headers[lower] = value;
  }
  for (const [name, value] of Object.entries(preview.headers)) headers[name.toLowerCase()] = value;
  return headers;
}

function sendStatus(response: Http.ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  response.end(message);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function safeCloseCode(code: number): number {
  if (code === 1005 || code === 1006 || code === 1015) return 1000;
  if ((code >= 1000 && code <= 1014) || (code >= 3000 && code <= 4999)) return code;
  return 1011;
}

export function makeBoxGateway(options: BoxGatewayOptions): BoxGateway {
  const prefix = options.prefix ?? "/box/";
  const maxBuffered = options.maxBufferedBytes ?? 4 * 1024 * 1024;
  const wss = new WebSocketServer({ noServer: true });

  const requestOnce = (
    upstream: URL,
    request: Http.IncomingMessage,
    preview: CratePreview,
    body: Buffer,
  ): Promise<Http.IncomingMessage> =>
    new Promise((resolve, reject) => {
      const transport = upstream.protocol === "https:" ? Https : Http;
      const headers = forwardHeaders(request, preview);
      if (body.length > 0) headers["content-length"] = String(body.length);
      const outgoing = transport.request(upstream, { method: request.method, headers }, resolve);
      outgoing.on("error", reject);
      outgoing.end(body);
    });

  const readBody = (request: Http.IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => resolve(Buffer.concat(chunks)));
      request.on("error", reject);
    });

  const handleHttp: BoxGateway["handleHttp"] = async (request, response) => {
    if (!request.url?.startsWith(prefix)) return false;
    try {
      if (!(await options.authorize(request))) return sendStatus(response, 401, "unauthorized"), true;
      const parsed = parseGatewayPath(request.url, prefix);
      if (!parsed) return sendStatus(response, 400, "bad gateway path"), true;
      const box = options.resolveBox(parsed.id);
      if (!box) return sendStatus(response, 404, "unknown box"), true;
      const body = await readBody(request);
      let preview = await box.preview();
      let upstream = buildUpstreamUrl(preview.url, parsed.rest);
      if (!upstream) return sendStatus(response, 400, "bad gateway path"), true;
      let reply = await requestOnce(upstream, request, preview, body);
      if (reply.statusCode === 401) {
        // The preview token may have expired. Ask for a fresh one and retry once.
        reply.resume();
        preview = await box.preview();
        upstream = buildUpstreamUrl(preview.url, parsed.rest);
        if (!upstream) return sendStatus(response, 400, "bad gateway path"), true;
        reply = await requestOnce(upstream, request, preview, body);
      }
      const headers: Http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(reply.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name)) continue;
        headers[name] = value;
      }
      // Keep redirects inside the gateway.
      const location = reply.headers.location;
      if (location) {
        const base = new URL(preview.url);
        if (location.startsWith(base.origin)) {
          headers.location = `${prefix}${parsed.id}${location.slice(base.origin.length + (base.pathname === "/" ? 0 : base.pathname.length))}`;
        } else if (/^[a-z][a-z0-9+.-]*:/i.test(location) || location.startsWith("//")) {
          delete headers.location;
        }
      }
      response.writeHead(reply.statusCode ?? 502, headers);
      reply.pipe(response);
      reply.on("error", () => response.destroy());
      response.on("close", () => reply.destroy());
    } catch {
      // Error text never includes headers or upstream details.
      sendStatus(response, 502, "box unreachable");
    }
    return true;
  };

  const connectUpstream = (url: URL, preview: CratePreview, protocols: string[]): Promise<WebSocket | "unauthorized"> =>
    new Promise((resolve, reject) => {
      const wsUrl = new URL(url);
      wsUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(wsUrl, protocols, { headers: preview.headers });
      socket.once("open", () => resolve(socket));
      socket.once("unexpected-response", (_req, res) => {
        res.resume();
        socket.terminate();
        if (res.statusCode === 401) resolve("unauthorized");
        else reject(new Error("upstream rejected websocket"));
      });
      socket.once("error", reject);
    });

  const pipe = (from: WebSocket, to: WebSocket): void => {
    from.on("message", (data, isBinary) => {
      if (to.readyState !== WebSocket.OPEN) return;
      if (to.bufferedAmount > maxBuffered) {
        // The other side is not draining. Close both instead of growing memory.
        to.close(1013, "overloaded");
        from.close(1013, "overloaded");
        return;
      }
      to.send(data, { binary: isBinary });
    });
    from.on("close", (code) => {
      if (to.readyState === WebSocket.OPEN || to.readyState === WebSocket.CONNECTING) to.close(safeCloseCode(code));
    });
    from.on("error", () => to.terminate());
  };

  const handleUpgrade: BoxGateway["handleUpgrade"] = async (request, socket, head) => {
    if (!request.url?.startsWith(prefix)) return false;
    try {
      if (!(await options.authorize(request))) return rejectUpgrade(socket, 401, "Unauthorized"), true;
      const parsed = parseGatewayPath(request.url, prefix);
      if (!parsed) return rejectUpgrade(socket, 400, "Bad Request"), true;
      const box = options.resolveBox(parsed.id);
      if (!box) return rejectUpgrade(socket, 404, "Not Found"), true;
      const protocols = String(request.headers["sec-websocket-protocol"] ?? "")
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      let preview = await box.preview();
      let url = buildUpstreamUrl(preview.url, parsed.rest);
      if (!url) return rejectUpgrade(socket, 400, "Bad Request"), true;
      let upstream = await connectUpstream(url, preview, protocols);
      if (upstream === "unauthorized") {
        preview = await box.preview();
        url = buildUpstreamUrl(preview.url, parsed.rest);
        if (!url) return rejectUpgrade(socket, 400, "Bad Request"), true;
        upstream = await connectUpstream(url, preview, protocols);
        if (upstream === "unauthorized") return rejectUpgrade(socket, 502, "Bad Gateway"), true;
      }
      const connected = upstream;
      // Accept the browser only after the box accepted us, so no frames need buffering.
      wss.handleUpgrade(request, socket, head, (client) => {
        pipe(client, connected);
        pipe(connected, client);
      });
    } catch {
      rejectUpgrade(socket, 502, "Bad Gateway");
    }
    return true;
  };

  return { handleHttp, handleUpgrade };
}
