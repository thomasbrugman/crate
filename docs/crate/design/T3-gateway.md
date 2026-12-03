# T3 step 3: host gateway to a Box (design)

## Problem
The crate server in a Box is reachable at an Upstash preview URL. Every request needs `Authorization: Bearer <token>` (measured: 401 without it). A browser WebSocket cannot set that header, and a query-string token is rejected. So the web UI cannot connect to a Box directly. Also the bearer token is a credential and must not reach the browser.

## Design
The host crate server (the one the user runs on their laptop or server) runs a small gateway:

- Route: `/box/<environmentId>/...` on the host. HTTP and WebSocket upgrade.
- The host registers the Box as a remote environment whose base URL is the gateway route, not the preview URL. The existing environment code, pairing and UI then work unchanged.
- On each request the gateway checks the user's normal host session, looks up the Box by id, and forwards the request to the preview URL with the Box's bearer header added. WebSocket upgrades use a Node `ws` client that sets the header; frames are piped both ways.
- The Box's crate server keeps its own T3 auth (pairing credential). The host holds both secrets (Upstash bearer, crate pairing credential) in memory and in the host credential store (T4). Neither is ever sent to the browser.
- Idle: the gateway only holds a Box connection while a browser tab is attached. No attached tab means no upstream connection (guardrail 1 from the design discussion). Box auto-stop is T6.

## Credentials on the wire (revised after review)
Three different credentials meet at the gateway. They must not share a header or a cookie.
1. The user's session with the host (cookie or `Authorization` from the browser). Checked by the host. The gateway never forwards the browser's `Authorization`, `Cookie`, `Origin`, `Referer` or any `X-Forwarded-*` to the Box.
2. The Upstash preview bearer. Sent as `Authorization: Bearer ...`, added by the gateway, consumed by the Upstash edge.
3. The Box crate server's own pairing credential (T4 stores it). Sent as `X-Crate-Box-Credential`, a custom header the gateway adds from the host's box record (`GatewayBox.headers`), for HTTP and for the upstream WebSocket handshake. The Box's crate server must read this header, not `Authorization` and not cookies, when it runs behind a gateway. That is a small server change in T4.
Responses from the Box are filtered: `Set-Cookie`, `WWW-Authenticate` and `Access-Control-*` are dropped, so the Box cannot plant cookies on the host origin or loosen CORS. Redirects are resolved and must stay on the Box origin and base path, then are rewritten to `/box/<id>/...`; any other redirect becomes a 502.

## Same-origin decision (open for T4; see also T20 in TICKETS.md for CSRF and proxy Origin items)
Box pages are served from the host origin under `/box/<id>/`. Script served by a Box could call the host's own API with the user's session. Options: (a) one subdomain per box (`<id>.host`), cleanest, needs wildcard DNS and TLS; (b) keep one origin and treat the Box crate server as trusted, because it is the user's own build running the user's own code. For now (b). The gateway already adds `X-Content-Type-Options: nosniff`. T4 adds: host session cookie `HttpOnly; SameSite=Strict`, and the host API refusing requests whose `Sec-Fetch-Site` is not `same-origin`/`none` for state-changing calls. T4 must decide before any hosted or multi-user setup. This is a decision for the owner when T4 starts, not a blocker for the gateway module.

## Per-box authorization (T4)
`authorize(request, boxId)` receives the box id so T4 can check that this session owns this box. Today's single-user host allows any logged-in session.

## Limits
Request body 10 MiB, upstream request and WebSocket handshake timeout 30 s, WebSocket message size 16 MiB each way. WebSocket backpressure: the sender is paused while 4 MiB is queued towards the slow side and resumed at half that. The browser WebSocket upgrade requires `Origin` to be absent or equal to the `Host` header.

## Why this is safe
- Two independent layers protect the Box server: the Upstash bearer and the crate pairing credential. The preview URL alone gives nothing.
- The gateway is only reachable through the host's own authentication, same as the rest of the host UI.
- The gateway proxies only to Boxes the host created (lookup by id in its own registry), never to a URL the client supplies. No open proxy.
- Logs and errors must not print headers. Covered by T13.

## Decisions
None needed from the owner. Choices made: gateway lives in the host server (not a separate service), route prefix `/box/`, one upstream connection per attached tab.

## Risks to check in review
- Open-redirect or SSRF via the Box id lookup (must be registry-only).
- WebSocket backpressure and close propagation in both directions.
- The preview bearer may expire (SDK Preview has `expiresAt`); the gateway must re-request the preview and retry once.

## Tests
- Unit: gateway rejects unknown ids and unauthenticated requests; adds the header; strips client Authorization.
- Fake upstream server that requires the header: HTTP request and WebSocket echo pass through; a direct request without the gateway gets 401.
- Real Box check (flag-gated, manual): the same echo server used in the prototype.
