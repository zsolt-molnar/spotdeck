---
name: api-ws-contract-sync
description: Keeps SpotDeck Fastify routes, shared Zod schemas, WebSocket events, React Query hooks and auth/origin guards aligned. Use when adding or changing an endpoint, request or response field, or WebSocket event.
metadata:
  triggers: "new endpoint, API route, Zod schema, WebSocket event, React Query, UI_AUTH_TOKEN, origin"
---

# API and WS contract sync

Start in `packages/shared`; server and web must both import from it.

## REST

1. Type in `packages/shared/src/domain.ts`, and request schema in `api.schemas.ts`. Money is a string (`decimalString`), never `z.number()`.
2. Route in `apps/server/src/api/routes.ts`. Parse `req.body` or `req.query` with the schema first. A `ZodError` becomes a 400 automatically.
3. Throw expected errors with a `statusCode`: 403 not confirmed, 404 missing, 409 wrong state, 422 risk rejected.
4. Hook in `apps/web/src/hooks/useBotApi.ts`. Update or invalidate every query the change affects.

## WebSocket

1. Add the name to `WsEventType`, and the interface to the `SpotDeckWsEvent` union, in `packages/shared/src/ws.events.ts`.
2. Emit it through `EventBus`. If a new client needs it at once, also send it on connect in `ws.handler.ts`.
3. Handle it in `apps/web/src/hooks/useBotSocket.ts`: `setQueryData` for a full snapshot, `invalidateQueries` for a change notice.
4. Events are missed while disconnected, so add its query key to the refetch in `onopen`.

Current query keys: `state`, `balances`, `orders`, `strategy`, `pairs`, `['ticks', pair]`, `['ticker', pair]`.

## Guards

- HTTP routes under `/api` are covered by the `preHandler` hook (`assertUiAuth`). `/ws` also checks the origin and token in `ws.handler.ts`. Keep both in step; do not add a route outside these prefixes.
- Any action that can place a live order must require `confirmLiveTrading`, checked on the server.
- Never return or emit keys, PEM contents, key paths, tokens or raw exchange errors that may contain them.
- **Known gap:** the web client does not send `UI_AUTH_TOKEN`. With a token set, the UI gets 401 unless a proxy adds the `X-UI-Token` header. Never fix this by building the token into the web bundle.

## Verify

Add cases to `apps/server/tests/engine-api.test.ts`: success, invalid body, wrong token, foreign origin, and live mode without confirmation if it applies. Then run `npm run typecheck`, which catches mismatches between the packages, and `daily-gate`.

Prefer adding optional fields. When renaming or removing one, change server and web in the same commit.
