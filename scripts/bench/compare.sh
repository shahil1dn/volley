#!/usr/bin/env bash
# Two versions taking turns on the same machines, about three hours. Runs ON the phones machine, once prepare.sh has
# built both. Whichever went first goes second in the next round, so a slow hour can't favour one of them.
#   nohup bash scripts/bench/compare.sh <old label> <new label> > ~/compare.log &
set -uo pipefail
old=$1 new=$2
cd "$(dirname "$0")"
for round in 1 2 3; do
	[ $round = 2 ] && order="$new $old" || order="$old $new"
	for label in $order; do
		echo "##### round $round: $label"
		RUNS=$round CROWDS=2000 bash run-all.sh "$label" same answers open crowd
	done
done
for label in $old $new; do echo "##### other room sizes: $label"; bash run-all.sh "$label" slides; done
echo "=== $(date -u +%T) compared"
