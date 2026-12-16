#!/usr/bin/env bash
# Runs on your own computer, after azure.sh up: sets both machines up and builds one version of Volley on them.
# Run it again with another commit and label to add a second version beside the first.
#   scripts/bench/prepare.sh <commit> <label>
# Only committed files are copied, so no settings file or password leaves this computer.
set -euo pipefail
commit=${1:?commit} label=${2:?label}
config=${BENCH_HOME:-$HOME/.volley/bench}/ssh_config
server() { ssh -F "$config" volley-bench-server "$@"; }
phones() { ssh -F "$config" volley-bench-phones "$@"; }
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
git archive -o "$work/$label.tar" "$commit"
for name in server phones; do
	ssh -F "$config" volley-bench-$name 'mkdir -p ~/bench ~/versions ~/results ~/state'
	scp -q -F "$config" "$here"/* volley-bench-$name:bench/
	ssh -F "$config" volley-bench-$name "[ -f ~/ready ] || { bash ~/bench/machine-setup.sh $name && bash ~/bench/nightly-stop.sh install && touch ~/ready; }"
done
scp -q -F "$config" "$work/$label.tar" volley-bench-server:
server "bash ~/bench/deploy.sh build $label ~/$label.tar"

# The phones machine keeps the benchmark's own scripts, whichever version it is measuring.
git archive -o "$work/tools.tar" HEAD
scp -q -F "$config" "$work/tools.tar" volley-bench-phones:
server 'cat ~/tls/ca.crt' | phones 'cat > ~/ca.crt'
phones '[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519; cat ~/.ssh/id_ed25519.pub' | server 'read -r key; grep -qF "$key" ~/.ssh/authorized_keys || echo "$key" >> ~/.ssh/authorized_keys'
phones 'mkdir -p ~/volley && tar -xf ~/tools.tar -C ~/volley && cp ~/bench/* ~/volley/scripts/bench/ && cd ~/volley && npm ci --no-audit --no-fund >/dev/null && sudo env PATH="$PATH" npx playwright install-deps chromium >/dev/null 2>&1 && npx playwright install chromium >/dev/null 2>&1'
echo "Ready: $label is built. On the phones machine: bash ~/volley/scripts/bench/run-all.sh $label"
