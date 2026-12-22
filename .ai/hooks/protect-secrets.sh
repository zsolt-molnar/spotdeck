#!/usr/bin/env bash
# Block reading *.pem / .env (allow .env.example) and destructive rm -rf.
# Cursor beforeReadFile / beforeShellExecution style: exit 2 to deny.
set +e

payload="$(cat)"
file="$(printf '%s' "$payload" | jq -r '.file_path // .path // .toolCall.args.TargetFile // .tool_input.file_path // empty' 2>/dev/null)"
cmd="$(printf '%s' "$payload" | jq -r '.command // .toolCall.args.command // .tool_input.command // empty' 2>/dev/null)"

deny() {
  printf '%s\n' "{\"permission\":\"deny\",\"user_message\":\"$1\"}"
  exit 2
}

if [ -n "$file" ]; then
  base="$(basename "$file")"
  case "$file" in
    *.pem)
      deny "Blocked read of PEM secret file"
      ;;
  esac
  case "$base" in
    .env|.env.*)
      if [ "$base" != ".env.example" ]; then
        deny "Blocked read of environment secret file"
      fi
      ;;
  esac
fi

if [ -n "$cmd" ]; then
  if printf '%s' "$cmd" | grep -Eq '(^|[[:space:];|&])rm[[:space:]]+(-[a-zA-Z]*r[a-zA-Z]*f|-rf|-fr)([[:space:]]|$)'; then
    deny "Blocked destructive rm -rf"
  fi
  cmd_without_example="$(printf '%s' "$cmd" | sed -E "s/(^|[[:space:]\/\"'])\.env\.example([[:space:]\"'|;&]|$)/\1SAFE_EXAMPLE\2/g")"
  if printf '%s' "$cmd_without_example" | grep -Eq "(^|[[:space:];|&(])(cat|less|more|head|tail|grep|rg|awk|sed|base64|openssl|cp|mv)[[:space:]].*(\.env(\.|[[:space:]\"'|;&]|$)|\.pem([[:space:]\"'|;&]|$))"; then
    deny "Blocked shell access to secret .env or .pem file"
  fi
fi

echo "{}"
exit 0
