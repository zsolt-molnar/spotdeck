---
description: Audit Ed25519, Decimal usage, PEM 0o600, clientOrderId, UI secret boundaries
---

# /security-audit

Checklist:

- [ ] Ed25519 concat formula and single body stringify
- [ ] All money math via Decimal / strings
- [ ] PEM mode `0o600` for live
- [ ] UUID v4 `clientOrderId` + lost-reply guard
- [ ] No secrets in web, logs, REST, WS
- [ ] Live requires `confirmLiveTrading`

Use agent `exchange-security-auditor` for the review pass.
