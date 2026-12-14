#!/usr/bin/env bash
# Muse Hook 用ポーリングスクリプトの雛形（Discord Wake API 用）。
#
# 使い方:
#   1. このファイルを ~/hooks/scripts/discord-wake.sh にコピーする。
#   2. WAKE_API_HOST を Wake API を動かすホスト（home-server）の Tailscale IP に書き換える。
#   3. hook として登録する（poll_interval_secs は 10〜30 程度、dry_run で確認してから enable）。
#
# 作法: 毎回の実行は silent か wake のどちらか1回で終わる。
# エンドポイントに届かないときも silent（メール経路が予備として残るため）。
# このスクリプトに秘密情報は置かない（返すのはメッセージ ID だけという前提）。
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"

WAKE_API_HOST="<home-server-tailscale-ip>"
WAKE_API_PORT="8787"
STATE_FILE="${HOME}/hooks/state/discord-wake-last-id"

# Tailscale トンネルプロキシ経由で叩く。プロキシの導出は ts-proxy.sh と同じ方式
# （$HTTPS_PROXY からホストを取り、ポートを 3130 に替える）。
# プロキシ資格情報は $HTTPS_PROXY の userinfo（user:token）をそのまま使う。
# ユーザー名だけを渡すと curl がパスワードの対話プロンプトで止まってしまうため、
# @ が無い（userinfo が無い）場合は --proxy-user 自体を付けない。
# 値そのものはスクリプトに書かず、実行時に環境変数から導出するだけ。
proxy_host=$(printf '%s' "${HTTPS_PROXY:-}" | sed -E 's#^(https?://)([^@/]+@)?([^:/]+):[0-9]+.*#\3#')
proxy_user=""
if [[ "${HTTPS_PROXY:-}" == *"@"* ]]; then
  proxy_user=$(printf '%s' "${HTTPS_PROXY}" | sed -E 's#^https?://([^@/]+)@.*#\1#')
fi

latest=""
if [ -n "$proxy_host" ]; then
  curl_args=(--fail --silent --show-error --max-time 10 --proxytunnel
    --proxy "http://${proxy_host}:3130")
  if [ -n "$proxy_user" ]; then
    curl_args+=(--proxy-user "$proxy_user")
  fi
  latest=$(curl "${curl_args[@]}" "http://${WAKE_API_HOST}:${WAKE_API_PORT}/latest" 2>/dev/null </dev/null) || latest=""
fi

if [ -z "$latest" ]; then
  log "wake-api unreachable" '{}'
  silent "wake-api unreachable" '{}'
  exit 0
fi

message_id=$(printf '%s' "$latest" | jq -r '.message_id // empty')
channel_id=$(printf '%s' "$latest" | jq -r '.channel_id // empty')
if [ -z "$message_id" ]; then
  silent "no messages yet" '{}'
  exit 0
fi

last_id=""
if [ -f "$STATE_FILE" ]; then
  last_id=$(cat "$STATE_FILE")
fi
if [ "$message_id" = "$last_id" ]; then
  silent "no new message" '{}'
  exit 0
fi

# 初回は基準の記録だけして起こさない（過去分で誤爆しないため）。
if [ "${HATCH_HOOK_DRY_RUN:-0}" != "1" ]; then
  mkdir -p "$(dirname "$STATE_FILE")"
  printf '%s' "$message_id" > "$STATE_FILE"
fi
if [ -z "$last_id" ]; then
  silent "baseline recorded" '{}'
  exit 0
fi

wake "new discord message" "{\"message_id\":\"${message_id}\",\"channel_id\":\"${channel_id}\"}"
