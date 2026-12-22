---
name: testing-and-verification
description: Ephemeral Ed25519 key testing, fetch mocking, RiskManager matrices, and SpotDeck QA gates.
---

# Testing and verification

- Generate ephemeral keys with `crypto.generateKeyPairSync('ed25519')` in unit tests — never commit real PEMs.
- Mock `fetch` at the boundary; assert signed headers and body string identity.
- RiskManager matrix: notional, spread, balance, per-pair cooldown, open positions, duplicate base, daily loss, exits.
- Engine and order tests: use `apps/server/tests/helpers/harness.ts` with an in-memory database.
- Phase gates: `ai:check`, biome, typecheck, vitest, build.
- Smoke: boot server with `DRY_RUN=true` and blank keys.
