---
name: add-exchange-provider
description: Step-by-step guide to add Binance, Kraken, or Coinbase under SpotDeck IExchangeProvider with contract tests.
---

# Add exchange provider

1. Create `apps/server/src/providers/<name>/` with client, types, auth, provider.
2. Implement `IExchangeProvider` from `core/exchange.interface.ts`.
3. Register in `provider.factory.ts`.
4. Keep provider types out of shared and other packages.
5. Add Vitest contract tests: balances, ticker, market and post-only limit orders, cancel, order lookup (mocked fetch), lost-reply.
6. Run `/security-audit` workflow.
7. Document env vars in `.env.example` and `.ai/skills/`.
