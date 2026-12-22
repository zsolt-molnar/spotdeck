---
name: deploy-hardening
description: Prepares a safe SpotDeck deployment with systemd or Docker, SQLite backups, 0o600 PEM mounts, UI_AUTH_TOKEN and DRY_RUN boot checks. Use when hosting SpotDeck on a server, writing a service file or Dockerfile, or exposing the UI beyond localhost.
metadata:
  triggers: "deploy, systemd, Docker, VPS, reverse proxy, UI_AUTH_TOKEN, PEM permissions, production"
---

# Deploy hardening

The repo has no service file, Dockerfile or proxy config yet. Create them for the user's host; do not assume they exist. Deploy in paper mode first.

## Process

- Build with `npm ci && npm run build`, and start with `npm run start`.
- **Check first that the build created `apps/server/dist/index.js`.** With `rootDir: "."` in `apps/server/tsconfig.json` it lands in `dist/src/` instead, and `npm run start` fails. Fix the build layout. Do not start `dist/src/index.js` directly: it resolves the repo root wrongly, so it misses `.env` and uses another database path.
- Set `NODE_ENV=production` for JSON logs, and keep stdout (journald or a log driver).
- Run as a non-root user that can write only to `data/`.
- Run **one** instance per database and exchange account. Two would both trade.
- Stop with `SIGTERM` and allow at least 30 seconds. Shutdown cancels strategy orders and closes the database.
- **The engine is always stopped after a restart.** Open positions then have no stop-loss until someone starts it. Alert on restarts, and do not auto-start live trading.
- Docker: use a Debian-based Node 22 image, since `better-sqlite3` is a native module. Keep `data/` on a local volume, not a network share. Never copy `.env` or `secrets/` into the image; add both to `.dockerignore`.

## Secrets

- Mount the PEM read-only, owned by the service user, with mode `0o600` or `0o400`. Live mode refuses looser modes.
- Pass settings through the environment. Existing variables override `.env`.
- The user enters secrets. Do not read, print or generate them in chat.

## Network

- Keep `HOST=127.0.0.1` and reach the UI through a VPN or SSH tunnel. In Docker, set `HOST=0.0.0.0` inside, but publish only `127.0.0.1:3001:3001`.
- Behind a proxy, use TLS, add the public origin to `ALLOWED_ORIGINS`, set `UI_AUTH_TOKEN`, and require a login at the proxy.
- The web client does not send the token, so the proxy must add `X-UI-Token` to `/api` and `/ws` after login. Without a login, that would open the bot to everyone.
- `/api/health` also needs the token. Avoid `?token=` in URLs; proxies log them.

## Boot checks

1. **`DRY_RUN` must be spelled exactly.** Only `1`, `true`, `yes` and `on` mean paper. An empty value or a typo means **live**.
2. `GET /api/health` returns `ok: true`.
3. `GET /api/state` shows the expected `mode` (`dry_run` or `live`) and `engine: stopped`.
4. A request without the token gets 401, and one with a foreign `Origin` gets 403.
5. `db-check.sh` reports a healthy database.

Going live is the user's decision. Never set `DRY_RUN=false` for them.

## Backups

Schedule `.ai/skills/db-hygiene/scripts/db-check.sh --backup` daily and before every deploy. Set `SPOTDECK_BACKUP_DIR` to another disk, copy backups off the host, delete old ones, and test a restore. Do not copy the live `.sqlite` file directly; recent writes may still be in `-wal`.

For rollback, see `secrets-and-rollback`.
