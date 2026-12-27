#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CI=true

# Keep the other checks in this suite running after an assertion fails.
status=0
check() {
  printf '\n> %s\n' "$*"
  "$@" || status=1
}

case "${1:-}" in
  bridge)
    check node --test --test-concurrency=2 bridge/*.test.mjs
    ;;
  manga)
    check npm --prefix extensions/manga test -- --maxWorkers=3
    check extensions/manga/node_modules/.bin/tsx scripts/verify-fast-inpaint.ts
    check extensions/manga/node_modules/.bin/tsx scripts/verify-inpaint-latency.ts
    ;;
  web)
    # This DOM test uses the web project's jsdom installation.
    check node --test bridge/ui/*.test.cjs
    cd extensions/web
    export NODE_PATH="$PWD/node_modules/.pnpm/node_modules"
    export REACT_APP_NAME='KISS Translator'
    REACT_APP_VERSION=$(node -p "require('./package.json').version")
    export REACT_APP_VERSION
    check npm test -- --watchAll=false --maxWorkers=3
    check npm run test:subtitle-segmentation
    ;;
  *)
    echo 'Usage: bash scripts/ci-tests.sh bridge|manga|web' >&2
    exit 2
    ;;
esac

exit "$status"
