#!/usr/bin/env bash
# Format edited files with Biome. Always exits 0 so the agent is not blocked.
trap 'echo "{}"' EXIT
set +e

root="$(cd "$(dirname "$0")/../.." && pwd)"
payload="$(cat)"
file="$(printf '%s' "$payload" | jq -r '.file_path // .path // .toolCall.args.TargetFile // .tool_input.file_path // empty' 2>/dev/null)"

[ -n "$file" ] || exit 0
case "$file" in
  /*) ;;
  *) file="$root/$file" ;;
esac
case "$file" in
  "$root"/*) ;;
  *) exit 0 ;;
esac
[ -f "$file" ] || exit 0

case "$file" in
  *.ts|*.tsx|*.js|*.jsx|*.json|*.css)
    (cd "$root" && npx @biomejs/biome check --write --no-errors-on-unmatched "$file") >/dev/null 2>&1
    ;;
esac
exit 0
