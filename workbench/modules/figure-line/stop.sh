#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [ -f run.pid ] && kill -0 "$(cat run.pid)" 2>/dev/null; then kill "$(cat run.pid)"; fi
rm -f run.pid
