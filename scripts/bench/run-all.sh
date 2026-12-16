#!/usr/bin/env bash
# The whole benchmark of one version, about three hours. Runs ON the phones machine, which starts a fresh
# server and database for every run, so nothing is left over from the one before.
#   nohup bash scripts/bench/run-all.sh <label> [part ...] > run.log &      parts: same slides wifi answers open crowd cost ceiling
# BENCH_TALK names the talk folder to upload (default talks/template).
# RUNS=2 does only the second of the three runs, and CROWDS=2000 only that size: compare.sh uses both.
set -uo pipefail
label=$1; shift
parts=${*:-same answers open slides wifi crowd cost ceiling}
cd ~/volley
export NODE_EXTRA_CA_CERTS=$HOME/ca.crt VOLLEY_HOME=$HOME/state
out=$HOME/results/$label; mkdir -p "$out"
on() { ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes 10.0.0.4 "$@"; }
serve() { on "bash bench/deploy.sh run $label ${1:-22}" 2>&1 | tail -1; sleep 5; }
wifi() { sudo tc qdisc del dev eth0 root 2>/dev/null; [ $# = 0 ] || sudo tc qdisc add dev eth0 root netem "$@"; }
# How busy both machines were, kept beside each result, so a disturbed run can be seen.
step() { # name, command...
	local name=$1; shift
	echo "=== $(date -u +%T) $name"
	on "sar -u -o /tmp/sar.bin 5 > /tmp/sar.txt 2>&1 & echo \$! > /tmp/sar.pid" ; sar -u 5 > "$out/$name.phones-cpu.txt" 2>&1 & local own=$!
	"$@" > "$out/$name.txt" 2>&1; echo "exit $?"
	kill $own; on 'kill $(cat /tmp/sar.pid); cat /tmp/sar.txt' > "$out/$name.server-cpu.txt" 2>&1
	grep -E '^(slides|answers|open|[0-9]+ phones)|total|outcomes|slowedDown' "$out/$name.txt" | cut -c1-110
}
delays() { node scripts/bench/delays.ts "$@"; }
trap wifi EXIT
wifi
for part in $parts; do case $part in
same) for n in ${RUNS:-1 2 3}; do serve 22; step "slides-room15-$n" delays slides --out "$out/slides-room15-$n.json"; done ;;
answers) for n in ${RUNS:-1 2 3}; do serve 22; step "answers-room15-$n" delays answers --out "$out/answers-room15-$n.json"; done ;;
open) for n in ${RUNS:-1 2 3}; do serve 22; step "open-room15-$n" delays open --out "$out/open-room15-$n.json"; done ;;
slides)
	serve 1; step slides-one-copy delays slides --out "$out/slides-one-copy.json"
	for crowd in 50 200; do serve 22; step "slides-room$crowd" delays slides --crowd $crowd --out "$out/slides-room$crowd.json"; done
	serve 22; step slides-room0 delays slides --crowd 0 --steps 10 --out "$out/slides-room0.json" ;;
wifi)
	serve 22; wifi delay 20ms 10ms; step slides-good-wifi delays slides --out "$out/slides-good-wifi.json"; wifi
	serve 22; wifi delay 150ms 50ms loss 2%; step slides-poor-wifi delays slides --out "$out/slides-poor-wifi.json"; wifi ;;
crowd) for phones in ${CROWDS:-200 500 1000 2000}; do for n in ${RUNS:-1 2 3}; do
		serve 22; step "crowd-$phones-$n" node scripts/bench/crowd.ts --phones $phones --seed $n --out "$out/crowd-$phones-$n.json"; done; done ;;
cost) for n in ${RUNS:-1 2 3}; do
		serve 22
		code=$(node scripts/talk/volley.ts upload "${BENCH_TALK:-talks/template}" --json --no-open | grep -oE '"code": "[A-Z0-9]{5}"' | cut -d'"' -f4)
		node scripts/talk/volley.ts start "$code" --json >/dev/null
		step "cost-$n" on "cd versions/$label && NODE_EXTRA_CA_CERTS=\$HOME/tls/ca.crt node --env-file=.env scripts/bench/cost.ts --code $code --out /tmp/cost.json"
		on cat /tmp/cost.json > "$out/cost-$n.json"; done ;;
ceiling) serve 22; step ceiling on 'bash bench/ceiling.sh 15 3 /tmp/ceiling.csv'; on cat /tmp/ceiling.csv > "$out/ceiling.csv" ;;
esac; done
echo "=== $(date -u +%T) all done"
