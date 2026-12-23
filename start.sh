#!/usr/bin/env bash
# Light Table launcher for Linux and macOS: installs on first run, then starts the app and opens your browser.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install the LTS version from https://nodejs.org, then run this again."
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>20||(a===20&&b>=9)?0:1)'; then
  echo "Light Table needs Node.js 20.9 or newer. You have $(node -v). Update from https://nodejs.org."
  exit 1
fi
if [ ! -d node_modules/sharp ]; then
  echo "First run: installing Light Table (needs the internet this once)..."
  npm ci --no-audit --no-fund
fi
exec node server.js --open
