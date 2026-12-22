---
name: alerts-and-webhooks
description: Adds outbound SpotDeck alerts to Telegram, Discord or Home Assistant for risk rejection streaks, stop-losses, connection drops and database errors. Use when building or changing notifications, webhooks or uptime monitoring.
metadata:
  triggers: "alert, notification, webhook, Telegram, Discord, Home Assistant, monitoring, stop-loss alert"
---

# Alerts and webhooks

**No alert sender exists yet.** Build it on the server as an `EventBus` subscriber, for example in `apps/server/src/alerts/`, and register it in `apps/server/src/index.ts`. Never send alerts from the web app.

## Events

| Alert | Source |
| --- | --- |
| Stop-loss | `ORDER_EVENT` with `reason: 'stop_loss'`; alert once when it fills and again if it is rejected |
| Risk rejection streak | Several `RISK_REJECTED` for one pair within a time window |
| Outcome unknown, failed cancel, failed tick | `LOG` with level `error` |
| No price data | Repeated `LOG` warnings containing `no fresh price` |
| Positions without a stop-loss | `LOG` warning containing `have no stop-loss` |

Two sources need extra work:

- **Rejections:** the same strategy rejection is sent at most once per 60 seconds. Measure a streak over minutes, not ticks.
- **Database errors:** there is no dedicated event. A failed tick insert is reported as `no fresh price`, and a failed rejection insert goes only to Pino. Add an explicit event if this alert must be reliable.

**WebSocket drops** only mean that a browser disconnected; prices are polled over HTTP. Alert on missing prices instead.

The bot cannot report its own crash. Have Home Assistant or another external monitor poll `/api/health`, with the `X-UI-Token` header if a token is set.

## Rules

- **Never block or break trading.** `EventBus` calls handlers synchronously, so an exception reaches the trading code. Catch everything, only queue inside the handler, and send outside it.
- Set a request timeout, limit retries, honour 429 and cap the queue. Drop old alerts rather than grow without limit.
- Deduplicate by type and pair with a cooldown. Send a recovery message when a problem clears.
- Alerts are one-way. Do not accept trading commands from a chat.
- Label each message `PAPER` or `LIVE`, and include pair, side, reason and `clientOrderId`.
- Leave out balances unless the user asks for them. Never forward raw errors or `LOG` context.
- Webhook URLs and bot tokens are secrets. Add them to `config/env.ts` and `.env.example` (empty), add them to the Pino `redact` list, and never log a request URL.
- Off by default when not configured.

## Tests

Use a mocked `fetch`: one alert per event, deduplication, a timeout or 500 that does not affect the engine, no secrets in the payload or logs, and nothing sent when unconfigured. Send a real test message only after the user agrees.
