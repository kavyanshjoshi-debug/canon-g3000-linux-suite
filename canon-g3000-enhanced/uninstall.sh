#!/usr/bin/env bash
set -euo pipefail

QUEUE="${1:-G3000}"

lpadmin -p "$QUEUE" -P /usr/share/cups/model/canong3000.ppd -E
rm -f /usr/lib64/cups/filter/rastertocanonij-enhanced
rm -f /usr/lib/cups/filter/rastertocanonij-enhanced
rm -f /usr/share/cups/model/canong3000-enhanced.ppd
echo "Restored official Canon G3000 PPD on queue '$QUEUE' and removed enhanced filter."
