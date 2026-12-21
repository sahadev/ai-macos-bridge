#!/bin/bash
# MacBridge AI polling agent for macOS.
# Generated per pairing session; it embeds the internal token, so keep it private.
set -u

BASE_URL='__BASE_URL__'
TOKEN='__TOKEN__'

POLL_SECONDS="${MACBRIDGE_AGENT_POLL_SECONDS:-2}"
PROGRESS_SECONDS=3
STATE_DIR="${MACBRIDGE_AGENT_STATE_DIR:-$HOME/Library/Application Support/MacBridge/state}"
AGENT_ID_FILE="$STATE_DIR/agent-id"
WORK_DIR="${TMPDIR:-/tmp}/macbridge-agent-$(id -u)"
mkdir -p "$STATE_DIR" "$WORK_DIR"
cd "$HOME" || true

export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin:$HOME/.dotnet/tools:$PATH"
if [ "$(uname -s)" != "Darwin" ]; then
  echo "MacBridge Agent 只支持 macOS。" >&2
  exit 1
fi

b64() { printf '%s' "$1" | /usr/bin/base64 | tr -d '\r\n'; }
b64dec() { printf '%s' "$1" | /usr/bin/base64 -D 2>/dev/null; }
log_line() { printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }

if [ -s "$AGENT_ID_FILE" ]; then
  AGENT_ID=$(cat "$AGENT_ID_FILE")
else
  short_host=$(hostname -s 2>/dev/null | tr -cd 'A-Za-z0-9_.-')
  short_user=$(id -un 2>/dev/null | tr -cd 'A-Za-z0-9_.-')
  AGENT_ID="${short_host:-mac}-${short_user:-user}-$(uuidgen | tr 'A-Z' 'a-z' | tr -d '-')"
  printf '%s\n' "$AGENT_ID" > "$AGENT_ID_FILE"
fi

auth_args=(-H "X-MacBridge-Token: $TOKEN")

post_json() {
  local endpoint="$1"
  local body="$2"
  printf '%s' "$body" | /usr/bin/curl --silent --show-error --connect-timeout 10 --max-time 30 \
    --request POST "${auth_args[@]}" --header 'Content-Type: application/json' --data-binary @- \
    "$BASE_URL$endpoint" 2>/dev/null
}

register_agent() {
  local body
  body="{\"agentId\":\"$AGENT_ID\""
  body="$body,\"usernameBase64\":\"$(b64 "$(id -un)")\""
  body="$body,\"computerNameBase64\":\"$(b64 "$(scutil --get ComputerName 2>/dev/null || hostname)")\""
  body="$body,\"osVersionBase64\":\"$(b64 "$(sw_vers -productVersion 2>/dev/null)")\""
  body="$body,\"archBase64\":\"$(b64 "$(uname -m)")\""
  body="$body,\"baseUrl\":\"$BASE_URL\""
  body="$body,\"startedAt\":\"$(date -u '+%Y-%m-%dT%H:%M:%SZ')\"}"
  /usr/bin/curl --fail --silent --show-error --connect-timeout 10 --max-time 30 \
    --request POST "${auth_args[@]}" --header 'Content-Type: application/json' \
    --data-binary "$body" "$BASE_URL/api/agent/register" >/dev/null 2>&1
}

log_snapshot() {
  local out_path="$1" err_path="$2"
  {
    if [ -s "$out_path" ]; then tail -c 200000 "$out_path"; fi
    if [ -s "$err_path" ]; then printf '\n'; tail -c 200000 "$err_path"; fi
  } | tail -c 200000
}

terminate_group() {
  local pid="$1"
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  local i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 10 ]; do
    sleep 0.2
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
  fi
}

run_job() {
  local job_id="$1" title="$2" timeout_ms="$3" script_b64="$4"
  local script_path="$WORK_DIR/job-$job_id.sh"
  local out_path="$WORK_DIR/job-$job_id.out"
  local err_path="$WORK_DIR/job-$job_id.err"
  b64dec "$script_b64" > "$script_path"
  : > "$out_path"
  : > "$err_path"
  log_line "开始任务 ${job_id}：${title}"
  local timeout_s=$(( timeout_ms / 1000 ))
  if [ "$timeout_s" -lt 1 ]; then timeout_s=600; fi
  local start_ts
  start_ts=$(date +%s)
  local next_progress=$((start_ts + PROGRESS_SECONDS))
  set -m
  /bin/zsh -l "$script_path" >"$out_path" 2>"$err_path" &
  local child=$!
  set +m
  local exit_code=0 cancelled=0 timed_out=0
  while kill -0 "$child" 2>/dev/null; do
    sleep 1
    local now
    now=$(date +%s)
    if [ $((now - start_ts)) -ge "$timeout_s" ]; then
      timed_out=1
      exit_code=124
      terminate_group "$child"
      break
    fi
    if [ "$now" -ge "$next_progress" ]; then
      next_progress=$((now + PROGRESS_SECONDS))
      local snapshot reply
      snapshot=$(log_snapshot "$out_path" "$err_path")
      reply=$(post_json "/api/agent/progress" "{\"agentId\":\"$AGENT_ID\",\"commandId\":\"$job_id\",\"logBase64\":\"$(b64 "$snapshot")\"}")
      case "$reply" in
        *'"cancel":true'*|*'"cancel": true'*)
          cancelled=1
          exit_code=130
          terminate_group "$child"
          break
          ;;
      esac
    fi
  done
  wait "$child" 2>/dev/null
  local waited=$?
  if [ "$cancelled" -eq 0 ] && [ "$timed_out" -eq 0 ]; then
    exit_code=$waited
  fi
  local final_log suffix=''
  final_log=$(log_snapshot "$out_path" "$err_path")
  if [ "$cancelled" -eq 1 ]; then
    suffix='MacBridge AI 命令已取消。'
  elif [ "$timed_out" -eq 1 ]; then
    suffix="MacBridge AI 命令在 ${timeout_s} 秒后超时。"
  fi
  if [ -n "$suffix" ]; then
    if [ -n "$final_log" ]; then final_log="$final_log"$'\n'"$suffix"; else final_log="$suffix"; fi
  fi
  post_json "/api/agent/result" "{\"agentId\":\"$AGENT_ID\",\"commandId\":\"$job_id\",\"exitCode\":$exit_code,\"logBase64\":\"$(b64 "$final_log")\"}" >/dev/null
  log_line "任务结束 ${job_id}：exit=$exit_code"
  rm -f "$script_path" "$out_path" "$err_path"
}

log_line "MacBridge Agent 启动：$AGENT_ID -> $BASE_URL"
while true; do
  if register_agent; then
    break
  fi
  log_line "连接控制面失败，稍后重试。"
  sleep "$POLL_SECONDS"
done
log_line "已连接控制面。"

while true; do
  response=$(/usr/bin/curl --fail --silent --show-error --connect-timeout 10 --max-time 35 \
    "${auth_args[@]}" "$BASE_URL/api/agent/next?agentId=$AGENT_ID&format=shell" 2>/dev/null)
  curl_status=$?
  if [ "$curl_status" -ne 0 ]; then
    sleep "$POLL_SECONDS"
    continue
  fi
  if [ -z "$response" ]; then
    sleep "$POLL_SECONDS"
    continue
  fi
  job_id=''
  job_title=''
  job_timeout=600000
  job_script_b64=''
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    key="${line%%=*}"
    value="${line#*=}"
    case "$key" in
      JOB_ID) job_id="$value" ;;
      JOB_TITLE_B64) job_title="$(b64dec "$value")" ;;
      JOB_TIMEOUT_MS) job_timeout="$value" ;;
      JOB_SCRIPT_B64) job_script_b64="$value" ;;
    esac
  done <<< "$response"
  if [ -n "$job_id" ]; then
    run_job "$job_id" "${job_title:-未命名任务}" "$job_timeout" "$job_script_b64"
  fi
done
