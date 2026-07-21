#!/usr/bin/env bash
set -euo pipefail

# Remove the legacy project-specific firewall chain. Docker's own forwarding
# and NAT chains must remain in place for published container ports to work.
CHAIN="SPP-AUTOMATION-QT"

while iptables -C DOCKER-USER -j "$CHAIN" 2>/dev/null; do
  iptables -D DOCKER-USER -j "$CHAIN"
done

if iptables -L "$CHAIN" >/dev/null 2>&1; then
  iptables -F "$CHAIN"
  iptables -X "$CHAIN"
fi

echo "Finfast firewall restrictions are removed"
