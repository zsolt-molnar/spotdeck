#!/usr/bin/env bash
# Read-only health check, query and backup for the SpotDeck SQLite database.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: db-check.sh [--backup | --sql "SELECT ..."] [db-path]

  (default)     Integrity, WAL and file sizes, row counts, unfinished orders
  --backup      Write a verified copy to data/backups/ (or $SPOTDECK_BACKUP_DIR)
  --sql QUERY   Run one read-only query

The source database is never modified.
Database: db-path, else $SPOTDECK_DB_PATH, else data/spotdeck.sqlite.
Relative paths start at the repo root. .env is not read.
Exit codes: 0 healthy, 1 problem found, 2 usage error or missing sqlite3.
EOF
}

fail() {
  echo "ERROR: $1" >&2
  exit "${2:-1}"
}

# -P resolves the .cursor/skills and .agents/skills symlinks.
root="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
action=check
query=''
db=''
while [ $# -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --backup) action=backup ;;
    --sql)
      [ $# -ge 2 ] || fail '--sql needs a query' 2
      action=sql
      query="$2"
      shift
      ;;
    -*) fail "unknown option $1 (see --help)" 2 ;;
    *)
      [ -z "$db" ] || fail 'only one database path is allowed' 2
      db="$1"
      ;;
  esac
  shift
done

command -v sqlite3 >/dev/null || fail 'sqlite3 is not installed' 2
db="${db:-${SPOTDECK_DB_PATH:-data/spotdeck.sqlite}}"
case "$db" in
  /*) ;;
  *) db="$root/$db" ;;
esac
[ -f "$db" ] || fail "database not found: $db"

uri() {
  printf 'file:%s?%s' "$(printf '%s' "$1" | sed 's/%/%25/g; s/?/%3F/g; s/#/%23/g')" "$2"
}

# A cleanly closed WAL database has no -wal file, and a plain read-only open of it fails.
# Without a -wal file nothing is pending, so it is safe to open it as immutable.
if [ -e "$db-wal" ]; then
  source_uri="$(uri "$db" mode=ro)"
else
  source_uri="$(uri "$db" immutable=1)"
fi

run() {
  sqlite3 -readonly -bail -cmd '.timeout 5000' "$@"
}

size() {
  if [ -e "$1" ]; then
    wc -c <"$1" | tr -d ' '
  else
    echo 0
  fi
}

check_integrity() {
  local result
  result="$(run "$1" 'PRAGMA integrity_check;')" || fail "cannot read $2"
  [ "$result" = ok ] || fail "integrity check failed for $2: $result"
}

if [ "$action" = sql ]; then
  # -safe also blocks dot-commands and ATTACH, which could write other files.
  sqlite3 -safe -readonly -header -column "$source_uri" "$query"
  exit 0
fi

check_integrity "$source_uri" "$db"

if [ "$action" = backup ]; then
  dir="${SPOTDECK_BACKUP_DIR:-$root/data/backups}"
  dest="$dir/$(basename "$db" .sqlite)-$(date -u +%Y%m%dT%H%M%SZ).sqlite"
  case "$dest" in
    *\'*) fail 'backup path must not contain a single quote' 2 ;;
  esac
  umask 077
  mkdir -p "$dir"
  [ ! -e "$dest" ] || fail "backup already exists: $dest"
  run "$source_uri" ".backup '$dest'" || fail 'backup failed'
  check_integrity "$(uri "$dest" immutable=1)" "$dest"
  echo "Backup verified: $dest"
  exit 0
fi

echo "Database:   $db"
echo "Integrity:  ok"
# Read from the file header, because an immutable connection never reports WAL.
if [ "$(od -An -tu1 -j18 -N1 "$db" | tr -d ' ')" = 2 ]; then
  echo 'Journal:    wal'
else
  echo 'Journal:    not wal (the server switches it to WAL on start)'
fi
echo "Size:       $(size "$db") bytes (WAL: $(size "$db-wal") bytes)"
echo
run -header -column "$source_uri" "
  SELECT 'orders_log' AS table_name, count(*) AS row_count FROM orders_log
  UNION ALL SELECT 'risk_rejections', count(*) FROM risk_rejections
  UNION ALL SELECT 'price_ticks', count(*) FROM price_ticks
  UNION ALL SELECT 'strategy_positions', count(*) FROM strategy_positions;" ||
  fail 'not a SpotDeck database, or the schema is incomplete'
echo
echo 'Tick range (UTC):'
run "$source_uri" "SELECT coalesce(min(ts), 'none') || ' .. ' || coalesce(max(ts), 'none') FROM price_ticks;"
echo
echo 'Unfinished orders:'
unfinished="$(run -header -column "$source_uri" "
  SELECT mode, pair, side, status, client_order_id, created_at FROM orders_log
  WHERE status IN ('open', 'pending', 'partially_filled') ORDER BY id;")"
echo "${unfinished:-none}"
