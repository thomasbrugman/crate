// @effect-diagnostics nodeBuiltinImport:off globalFetch:off extendsNativeError:off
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
  /**
   * Credential headers the host holds for the Box's own crate server (the pairing layer). They must
   * not use `authorization` or cookies: the first belongs to the preview transport and the browser's
   * own Authorization and Cookie are never forwarded.
   */
  readonly headers?: Record<string, string>;
}

export interface BoxGatewayOptions {
  /** Registry lookup. Must only return boxes the host created. */
  readonly resolveBox: (id: string) => GatewayBox | undefined;
  /** The host's session check, per box. Runs before the registry lookup. */
  readonly authorize: (request: Http.IncomingMessage, boxId: string) => boolean | Promise<boolean>;
  readonly prefix?: string;
  /** Request body cap in bytes. Default 10 MiB. */
  readonly maxBodyBytes?: number;
  /** Upstream request and websocket handshake timeout. Default 30 s. */
  readonly requestTimeoutMs?: number;
  /** Websocket message size cap, both directions. Default 16 MiB. */
  readonly maxPayloadBytes?: number;
  /** Pause the sending side when this many bytes are queued towards the other side. Default 4 MiB. */
  readonly highWaterBytes?: number;
  /**
   * The host's own origins (`https://crate.example.com`), from config. Use this behind a reverse
   * proxy that rewrites Host. When set, a request Origin must be one of these. When empty or
   * absent, the default is an Origin whose host equals the Host header.
   */
  readonly allowedOrigins?: ReadonlyArray<string>;
  /** Origin policy for WebSocket upgrades and unsafe HTTP methods. Overrides `allowedOrigins`. */
  readonly isOriginAllowed?: (origin: string | undefined, request: Http.IncomingMessage) => boolean;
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
const CLIENT_ONLY = new Set([
  "host",
  "authorization",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "origin",
  "referer",
  "content-length",
]);
/** Box responses must not set host credentials or loosen the host's cross-origin rules. */
const RESPONSE_DROP = new Set([
  "set-cookie",
  "set-cookie2",
  "www-authenticate",
  "service-worker-allowed",
  "clear-site-data",
  "refresh",
]);

/** Names a Box's own credential headers must never use. Auth and cookies belong to the host and the preview transport. */
const FORBIDDEN_BOX_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "host",
  "content-length",
  ...HOP_BY_HOP,
]);
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]+$/;

/** Throws when a Box registers headers that could carry host credentials or break the proxy. */
export function assertSafeGatewayBoxHeaders(headers: Record<string, string> | undefined): void {
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!HEADER_NAME_PATTERN.test(name) || FORBIDDEN_BOX_HEADERS.has(name.toLowerCase())) {
      throw new Error(`Box header "${name}" is not allowed on the gateway.`);
    }
    if (/[\r\n\u0000]/.test(value)) throw new Error(`Box header "${name}" has an invalid value.`);
  }
}

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Sec-Fetch-Site must be absent (non-browser client), same-origin, or none for state-changing calls. */
function fetchSiteAllowed(request: Http.IncomingMessage): boolean {
  const site = request.headers["sec-fetch-site"];
  if (site === undefined) return true;
  return site === "same-origin" || site === "none";
}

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
  if (decoded.split("/").some((segment) => segment === "..") || /[\\\u0000-\u001f]/.test(decoded))
    return undefined;
  if (path.startsWith("//")) return undefined;
  return { id, rest: path + query };
}

function basePathOf(base: URL): string {
  return base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
}

/** Joins the box base URL and the client path; refuses anything that leaves the base origin or path. */
export function buildUpstreamUrl(baseUrl: string, rest: string): URL | undefined {
  const base = new URL(baseUrl);
  const basePath = basePathOf(base);
  const url = new URL(`${base.origin}${basePath}${rest}`);
  if (url.origin !== base.origin) return undefined;
  if (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) return undefined;
  return url;
}

/**
 * Rewrites a Box redirect target into the gateway. The target is resolved against the request URL
 * and must have exactly the Box origin and sit under the Box base path. Anything else is refused.
 */
export function rewriteRedirect(
  location: string,
  requestUrl: URL,
  previewUrl: string,
  prefix: string,
  id: string,
): string | undefined {
  let target: URL;
  try {
    target = new URL(location, requestUrl);
  } catch {
    return undefined;
  }
  const base = new URL(previewUrl);
  const basePath = basePathOf(base);
  if (target.origin !== base.origin) return undefined;
  if (target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) return undefined;
  const below = target.pathname.slice(basePath.length) || "/";
  return `${prefix}${id}${below}${target.search}${target.hash}`;
}

export function safeCloseCode(code: number): number {
  if (code === 1005 || code === 1006 || code === 1015) return 1000;
  if ((code >= 1000 && code <= 1014) || (code >= 3000 && code <= 4999)) return code;
  return 1011;
}

function forwardHeaders(
  request: Http.IncomingMessage,
  box: GatewayBox,
  preview: CratePreview,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    const lower = name.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP.has(lower) ||
      CLIENT_ONLY.has(lower) ||
      lower.startsWith("sec-websocket-")
    )
      continue;
    headers[lower] = value;
  }
  for (const [name, value] of Object.entries(box.headers ?? {}))
    headers[name.toLowerCase()] = value;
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
  if (!socket.destroyed)
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function defaultOriginAllowed(origin: string | undefined, request: Http.IncomingMessage): boolean {
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

class BodyTooLarge extends Error {}

export function makeBoxGateway(options: BoxGatewayOptions): BoxGateway {
  const prefix = options.prefix ?? "/box/";
  const maxBody = options.maxBodyBytes ?? 10 * 1024 * 1024;
  const timeoutMs = options.requestTimeoutMs ?? 30_000;
  const maxPayload = options.maxPayloadBytes ?? 16 * 1024 * 1024;
  const highWater = options.highWaterBytes ?? 4 * 1024 * 1024;
  const allowedOrigins = new Set(
    (options.allowedOrigins ?? []).flatMap((origin) => {
      try {
        return [new URL(origin).origin];
      } catch {
        return [];
      }
    }),
  );
  const originAllowed =
    options.isOriginAllowed ??
    (allowedOrigins.size > 0
      ? (origin: string | undefined) => {
          if (origin === undefined) return true;
          try {
            return allowedOrigins.has(new URL(origin).origin);
          } catch {
            return false;
          }
        }
      : defaultOriginAllowed);

  const requestOnce = (
    upstream: URL,
    request: Http.IncomingMessage,
    box: GatewayBox,
    preview: CratePreview,
    body: Buffer,
  ): Promise<Http.IncomingMessage> =>
    new Promise((resolve, reject) => {
      const transport = upstream.protocol === "https:" ? Https : Http;
      const headers = forwardHeaders(request, box, preview);
      if (body.length > 0) headers["content-length"] = String(body.length);
      const outgoing = transport.request(upstream, { method: request.method, headers }, (reply) => {
        // The timeout guards connecting and waiting for headers. Streaming bodies (SSE, long-poll) may run longer.
        outgoing.setTimeout(0);
        resolve(reply);
      });
      outgoing.setTimeout(timeoutMs, () => outgoing.destroy(new Error("upstream timeout")));
      outgoing.on("error", reject);
      outgoing.end(body);
    });

  const readBody = (request: Http.IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const declared = Number(request.headers["content-length"] ?? 0);
      if (declared > maxBody) return reject(new BodyTooLarge());
      const chunks: Buffer[] = [];
      let size = 0;
      request.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBody) {
          request.pause();
          reject(new BodyTooLarge());
          return;
        }
        chunks.push(chunk);
      });
      request.on("end", () => resolve(Buffer.concat(chunks)));
      request.on("error", reject);
    });

  const handleHttp: BoxGateway["handleHttp"] = async (request, response) => {
    if (!request.url?.startsWith(prefix)) return false;
    try {
      const parsed = parseGatewayPath(request.url, prefix);
      if (!parsed) return (sendStatus(response, 400, "bad gateway path"), true);
      // CSRF: a state-changing call from another site is refused before anything else runs.
      if (UNSAFE_METHODS.has((request.method ?? "GET").toUpperCase())) {
        if (!fetchSiteAllowed(request) || !originAllowed(request.headers.origin, request)) {
          return (sendStatus(response, 403, "cross-site request refused"), true);
        }
      }
      if (!(await options.authorize(request, parsed.id)))
        return (sendStatus(response, 401, "unauthorized"), true);
      const box = options.resolveBox(parsed.id);
      if (!box) return (sendStatus(response, 404, "unknown box"), true);
      try {
        assertSafeGatewayBoxHeaders(box.headers);
      } catch {
        return (sendStatus(response, 502, "box misconfigured"), true);
      }
      const body = await readBody(request);
      let preview = await box.preview();
      let upstream = buildUpstreamUrl(preview.url, parsed.rest);
      if (!upstream) return (sendStatus(response, 400, "bad gateway path"), true);
      let reply = await requestOnce(upstream, request, box, preview, body);
      if (reply.statusCode === 401) {
        // The preview token may have expired. Ask for a fresh one and retry once.
        reply.resume();
        preview = await box.preview();
        upstream = buildUpstreamUrl(preview.url, parsed.rest);
        if (!upstream) return (sendStatus(response, 400, "bad gateway path"), true);
        reply = await requestOnce(upstream, request, box, preview, body);
      }
      const headers: Http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(reply.headers)) {
        if (
          value === undefined ||
          HOP_BY_HOP.has(name) ||
          RESPONSE_DROP.has(name) ||
          name.startsWith("access-control-")
        )
          continue;
        headers[name] = value;
      }
      headers["x-content-type-options"] = "nosniff";
      const location = reply.headers.location;
      if (location !== undefined) {
        const rewritten = rewriteRedirect(location, upstream, preview.url, prefix, parsed.id);
        if (rewritten === undefined) {
          reply.resume();
          return (sendStatus(response, 502, "unsafe redirect from box"), true);
        }
        headers.location = rewritten;
      }
      response.writeHead(reply.statusCode ?? 502, headers);
      reply.pipe(response);
      reply.on("error", () => response.destroy());
      response.on("close", () => reply.destroy());
    } catch (error) {
      // Error text never includes headers or upstream details.
      if (error instanceof BodyTooLarge) {
        sendStatus(response, 413, "request body too large");
        request.destroy();
      } else {
        sendStatus(response, 502, "box unreachable");
      }
    }
    return true;
  };

  const connectUpstream = (
    url: URL,
    box: GatewayBox,
    preview: CratePreview,
    protocols: string[],
  ): Promise<WebSocket | "unauthorized"> =>
    new Promise((resolve, reject) => {
      const wsUrl = new URL(url);
      wsUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(wsUrl, protocols, {
        headers: { ...(box.headers ?? {}), ...preview.headers },
        handshakeTimeout: timeoutMs,
        maxPayload,
      });
      socket.once("open", () => resolve(socket));
      socket.once("unexpected-response", (_req, res) => {
        res.resume();
        socket.terminate();
        if (res.statusCode === 401) resolve("unauthorized");
        else reject(new Error("upstream rejected websocket"));
      });
      socket.once("error", reject);
    });

  /** Copies frames one way. Pauses the source while the target has too much queued. */
  const pipe = (from: WebSocket, to: WebSocket): void => {
    let inFlight = 0;
    let paused = false;
    from.on("message", (data, isBinary) => {
      if (to.readyState !== WebSocket.OPEN) return;
      const size = Array.isArray(data)
        ? data.reduce((n, b) => n + b.length, 0)
        : (data as Buffer | ArrayBuffer).byteLength;
      inFlight += size;
      if (!paused && inFlight > highWater) {
        paused = true;
        from.pause();
      }
      to.send(data, { binary: isBinary }, () => {
        inFlight -= size;
        if (paused && inFlight <= highWater / 2) {
          paused = false;
          from.resume();
        }
      });
    });
    from.on("close", (code) => {
      if (to.readyState === WebSocket.OPEN || to.readyState === WebSocket.CONNECTING)
        to.close(safeCloseCode(code));
    });
    from.on("error", () => to.terminate());
  };

  const handleUpgrade: BoxGateway["handleUpgrade"] = async (request, socket, head) => {
    if (!request.url?.startsWith(prefix)) return false;
    let upstreamSocket: WebSocket | undefined;
    let clientGone = false;
    // A reset from the browser while we wait on preview() or the Box must not become an uncaught error.
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clientGone = true;
      // The browser went away before or during the handshake: never leave the Box side open.
      if (upstreamSocket && upstreamSocket.readyState !== WebSocket.CLOSED)
        upstreamSocket.terminate();
    });
    try {
      const parsed = parseGatewayPath(request.url, prefix);
      if (!parsed) return (rejectUpgrade(socket, 400, "Bad Request"), true);
      if (!originAllowed(request.headers.origin, request))
        return (rejectUpgrade(socket, 403, "Forbidden"), true);
      if (!(await options.authorize(request, parsed.id)))
        return (rejectUpgrade(socket, 401, "Unauthorized"), true);
      const box = options.resolveBox(parsed.id);
      if (!box) return (rejectUpgrade(socket, 404, "Not Found"), true);
      try {
        assertSafeGatewayBoxHeaders(box.headers);
      } catch {
        return (rejectUpgrade(socket, 502, "Bad Gateway"), true);
      }
      const protocols = String(request.headers["sec-websocket-protocol"] ?? "")
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      let preview = await box.preview();
      let url = buildUpstreamUrl(preview.url, parsed.rest);
      if (!url) return (rejectUpgrade(socket, 400, "Bad Request"), true);
      let upstream = await connectUpstream(url, box, preview, protocols);
      if (upstream === "unauthorized") {
        preview = await box.preview();
        url = buildUpstreamUrl(preview.url, parsed.rest);
        if (!url) return (rejectUpgrade(socket, 400, "Bad Request"), true);
        upstream = await connectUpstream(url, box, preview, protocols);
        if (upstream === "unauthorized") return (rejectUpgrade(socket, 502, "Bad Gateway"), true);
      }
      const connected = upstream;
      upstreamSocket = connected;
      if (clientGone || socket.destroyed) {
        connected.terminate();
        return true;
      }
      // The browser gets the subprotocol the Box chose, or none.
      const chosen = connected.protocol;
      const wss = new WebSocketServer({
        noServer: true,
        maxPayload,
        handleProtocols: (offered) => (chosen && offered.has(chosen) ? chosen : false),
      });
      connected.on("close", () => wss.close());
      try {
        wss.handleUpgrade(request, socket, head, (client) => {
          pipe(client, connected);
          pipe(connected, client);
          client.on("close", () => wss.close());
        });
      } catch {
        connected.terminate();
        rejectUpgrade(socket, 400, "Bad Request");
      }
    } catch {
      upstreamSocket?.terminate();
      rejectUpgrade(socket, 502, "Bad Gateway");
    }
    return true;
  };

  return { handleHttp, handleUpgrade };
}
