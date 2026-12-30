#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ ! -d node_modules ]; then
  npm install
fi

npm test
npm run typecheck
npm run dist:linux

echo ""
echo "Built Linux packages in $ROOT/release:"
ls -lh "$ROOT/release"
