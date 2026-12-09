#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p ../../data/modules/figure-line
if [ -f run.pid ] && kill -0 "$(cat run.pid)" 2>/dev/null; then echo "已在运行 (pid $(cat run.pid))"; exit 0; fi
nohup /usr/local/bin/node server.mjs >> module.log 2>&1 &
echo $! > run.pid
echo "pid: $(cat run.pid)，日志 module.log，健康检查: curl http://127.0.0.1:8791/health"
