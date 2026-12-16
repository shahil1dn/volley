#!/usr/bin/env bash
# The two benchmark machines on Azure: one runs Volley, the other only pretends to be phones.
#   scripts/bench/azure.sh up       create both (SSH allowed from this computer's address only)
#   scripts/bench/azure.sh down     delete the whole resource group, disks and addresses included
#   scripts/bench/azure.sh start    switch both back on after a nightly stop
#   scripts/bench/azure.sh status   what exists
# Needs AZ_SUBSCRIPTION (never the CLI's default: a university login can also see the
# university's own subscriptions). Sizes fit an Azure for Students limit of 6 cores.
set -euo pipefail
: "${AZ_SUBSCRIPTION:?Set AZ_SUBSCRIPTION to your own subscription id}"
export PYTHONWARNINGS=ignore
GROUP=volley-bench
REGION=${REGION:-belgiumcentral}
SERVER_SIZE=${SERVER_SIZE:-Standard_D4s_v4}
PHONES_SIZE=${PHONES_SIZE:-Standard_D2ds_v4}
IMAGE=Canonical:ubuntu-24_04-lts:server:latest
STATE=${BENCH_HOME:-$HOME/.volley/bench}
KEY=$STATE/key
az() { command az "$@" --subscription "$AZ_SUBSCRIPTION" 2> >(grep -v -E 'SyntaxWarning|excludedActions' >&2); }

vm() { # name, size, private address
	az vm create -g $GROUP -n "$1" --image $IMAGE --size "$2" --admin-username bench --ssh-key-values "$KEY.pub" \
		--vnet-name net --subnet default --private-ip-address "$3" --nsg ssh-only --public-ip-address "$1-ip" --public-ip-sku Standard \
		--storage-sku Premium_LRS --os-disk-size-gb 64 --query '{ip:publicIpAddress,state:powerState}' -o json
	# Azure's own auto-shutdown isn't offered in every region, so each machine may stop the machines of this
	# group (and nothing else), and does so every night: nightly-stop.sh. Switched off from the inside alone,
	# a machine keeps costing money.
	az vm identity assign -g $GROUP -n "$1" --role 'Virtual Machine Contributor' \
		--scope "/subscriptions/$AZ_SUBSCRIPTION/resourceGroups/$GROUP" -o none
}

case "${1:-}" in
up)
	mkdir -p "$STATE" && chmod 700 "$STATE"
	[ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -f "$KEY" -C volley-bench
	me=$(curl -fsS https://api.ipify.org)
	az group create -n $GROUP -l "$REGION" --tags purpose=volley-benchmark -o none
	az network nsg create -g $GROUP -n ssh-only -o none
	az network nsg rule create -g $GROUP --nsg-name ssh-only -n ssh --priority 100 --access Allow --protocol Tcp \
		--source-address-prefixes "$me/32" --destination-port-ranges 22 -o none
	az network vnet create -g $GROUP -n net --address-prefix 10.0.0.0/24 --subnet-name default --subnet-prefix 10.0.0.0/24 -o none
	vm server "$SERVER_SIZE" 10.0.0.4
	vm phones "$PHONES_SIZE" 10.0.0.5
	{
		for name in server phones; do
			echo "Host volley-bench-$name"
			echo "  HostName $(az network public-ip show -g $GROUP -n $name-ip --query ipAddress -o tsv)"
			echo "  User bench"
			echo "  IdentityFile $KEY"
			echo "  IdentitiesOnly yes"
			echo "  UserKnownHostsFile $STATE/known_hosts"
			echo "  StrictHostKeyChecking accept-new"
			echo "  ServerAliveInterval 30"
		done
	} > "$STATE/ssh_config"
	echo "Ready. ssh -F $STATE/ssh_config volley-bench-server"
	;;
down)
	az group delete -n $GROUP --yes
	echo "Deleted $GROUP: $(az group exists -n $GROUP)"
	;;
start) az vm start -g $GROUP -n server -o none; az vm start -g $GROUP -n phones -o none; az vm list -g $GROUP -d --query '[].{name:name,power:powerState}' -o table ;;
status) az vm list -g $GROUP -d --query '[].{name:name,power:powerState}' -o table; az resource list -g $GROUP --query '[].{name:name,type:type}' -o table ;;
*) sed -n 2,9p "$0"; exit 1 ;;
esac
