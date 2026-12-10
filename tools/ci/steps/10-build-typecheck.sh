#!/usr/bin/env bash
# ci-title: build workspaces and run strict TypeScript typecheck
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

npm run build
npx tsc --noEmit -p packages/core/tsconfig.json
npx tsc --noEmit -p packages/mcp/tsconfig.json

ci_summary "tsc build + --noEmit clean across @qulib/core and @qulib/mcp"
