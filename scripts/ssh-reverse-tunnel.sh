#!/bin/bash
# Open a reverse SSH tunnel so a remote macOS agent can reach the local MacBridge server.
# Usage: scripts/ssh-reverse-tunnel.sh user@remote-host [port]
set -euo pipefail
target="${1:-${MACBRIDGE_SSH_TARGET:-}}"
port="${2:-${MACBRIDGE_PORT:-47833}}"
if [ -z "$target" ]; then
  echo "用法：$0 <user@remote-host> [port]" >&2
  exit 2
fi
echo "正在建立反向隧道：远端 127.0.0.1:${port} -> 本机 127.0.0.1:${port}（Ctrl-C 结束）"
exec ssh -N -T \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -R "127.0.0.1:${port}:127.0.0.1:${port}" \
  "$target"
