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
