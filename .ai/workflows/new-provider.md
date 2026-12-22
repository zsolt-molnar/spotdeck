---
description: Guided workflow to add a new IExchangeProvider adapter
---

# /new-provider

1. Read skill `add-exchange-provider`
2. Implement adapter under `apps/server/src/providers/<name>/`
3. Register in factory; keep types local
4. Add contract Vitest tests
5. Run `/security-audit`
