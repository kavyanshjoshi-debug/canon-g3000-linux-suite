#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
QUEUE="${1:-G3000}"

install -m 0755 "$DIR/rastertocanonij-enhanced" /usr/lib64/cups/filter/rastertocanonij-enhanced
install -m 0755 "$DIR/rastertocanonij-enhanced" /usr/lib/cups/filter/rastertocanonij-enhanced
install -m 0644 "$DIR/canong3000-enhanced.ppd" /usr/share/cups/model/canong3000-enhanced.ppd
mkdir -p /var/tmp/canon-g3000-duplex
chmod 1777 /var/tmp/canon-g3000-duplex

lpadmin -p "$QUEUE" -P /usr/share/cups/model/canong3000-enhanced.ppd -E
echo "Installed Canon G3000 Enhanced filter and updated queue '$QUEUE'."
