#!/bin/sh
# Build and flash at 460800 (worked 11/11 in the probe). Usage: tools/flash.sh [port]
set -eu
PORT="${1:-/dev/cu.usbserial-110}"
cd "$(dirname "$0")/.."
export PATH="$HOME/esp/pybin:$PATH"
. ~/esp/esp-idf/export.sh >/dev/null 2>&1
idf.py -p "$PORT" -b 460800 flash
