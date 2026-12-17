#!/bin/sh
# 前台常驻：异常退出会退避拉起；正常退出（Ctrl+C / SIGTERM，退出码 0）或配置错误（退出码 2）不再拉起。
set -u
cd "$(dirname "$0")/.." || exit 2
backoff=5
while true; do
  node src/main.js "$@"
  code=$?
  if [ "$code" -eq 0 ] || [ "$code" -eq 2 ]; then
    exit "$code"
  fi
  echo "进程退出 code=$code，${backoff}s 后拉起" >&2
  sleep "$backoff" || exit 0
  if [ "$backoff" -lt 60 ]; then
    backoff=$((backoff * 2))
  fi
done
