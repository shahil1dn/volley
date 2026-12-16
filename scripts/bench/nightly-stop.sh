#!/usr/bin/env bash
# Runs ON a benchmark machine. `install`: every night at 03:00 UTC the machine releases itself, so a
# forgotten benchmark stops costing money. `now`: release it straight away.
set -euo pipefail
if [ "${1:-}" = install ]; then
	sudo install -m 755 "$0" /usr/local/bin/nightly-stop
	echo '0 3 * * * root /usr/local/bin/nightly-stop now' | sudo tee /etc/cron.d/nightly-stop >/dev/null
	exit
fi
meta=http://169.254.169.254/metadata
id=$(curl -fsS -H Metadata:true "$meta/instance/compute/resourceId?api-version=2021-02-01&format=text")
token=$(curl -fsS -H Metadata:true "$meta/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/" | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')
curl -fsS -X POST -H "Authorization: Bearer $token" -H 'Content-Length: 0' "https://management.azure.com$id/deallocate?api-version=2024-07-01"
