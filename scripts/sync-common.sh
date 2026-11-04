#!/usr/bin/env bash
# Copia common/ a cada chaincode. Con --check solo verifica (lo usa el CI).
set -euo pipefail
cd "$(dirname "$0")/.."
rc=0
for cc in elections candidates voters voting; do
  for pair in "common/util.js:chaincodes/$cc/util.js" "common/test-helpers.js:chaincodes/$cc/test/helpers.js"; do
    src=${pair%%:*}; dst=${pair##*:}
    if [ "${1:-}" = "--check" ]; then
      cmp -s "$src" "$dst" || { echo "DESINCRONIZADO: $dst (ejecute scripts/sync-common.sh)"; rc=1; }
    else
      mkdir -p "$(dirname "$dst")"; cp "$src" "$dst"
    fi
  done
done
exit $rc
