#!/usr/bin/env bash
#
# ACS-15 JPOS Web Tool - local launcher for Debian / Ubuntu / Linux Mint (and macOS).
#
# Web Serial requires a secure context, so the page has to be served over
# http://localhost. This script starts the bundled static server and opens
# Chrome/Chromium on the right URL.
#
#   ./start.sh              # port 8080
#   PORT=9000 ./start.sh
#
set -u
cd "$(dirname "$0")" || exit 1

PORT="${PORT:-8080}"
URL="http://localhost:${PORT}/"

echo
echo "  ACS-15 JPOS Web Tool"
echo "  Address : ${URL}"
echo "  Demo    : ${URL}?demo=1"
echo "  Stop    : Ctrl+C"
echo

open_browser() {
  (
    sleep 2
    for browser in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge; do
      if command -v "$browser" >/dev/null 2>&1; then
        "$browser" "$URL" >/dev/null 2>&1 &
        exit 0
      fi
    done
    if command -v xdg-open >/dev/null 2>&1; then
      xdg-open "$URL" >/dev/null 2>&1 &
    elif command -v open >/dev/null 2>&1; then   # macOS
      open "$URL" >/dev/null 2>&1 &
    else
      echo "  Open ${URL} in Chrome or Chromium manually."
    fi
  ) &
}

if command -v node >/dev/null 2>&1; then
  node server.mjs --port "$PORT" --open
elif command -v python3 >/dev/null 2>&1; then
  open_browser
  python3 -m http.server "$PORT" --bind 127.0.0.1
elif command -v python >/dev/null 2>&1; then
  open_browser
  python -m http.server "$PORT" --bind 127.0.0.1
else
  echo "  ERROR: neither Node.js nor Python 3 was found."
  echo "  Install one of them:"
  echo "      sudo apt install nodejs        # or: sudo apt install python3"
  exit 1
fi
