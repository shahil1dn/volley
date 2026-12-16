#!/usr/bin/env bash
# Runs ON the benchmark server: how many answers a second the database itself can take (pgbench calling
# submit_answer, no app in between).
#   rooms      200 rooms at once, each inside Volley's own limit of 60 answers a second
#   one-room   everyone in one room, votes spread over five options
#   one-option everyone in one room voting for the same option
#   one-word   everyone in one room sending the same word
# The one-room cases need Volley's own limits out of the way, so they run on a copy of submit_answer with those
# two numbers raised and nothing else changed; its real name and rules are put back straight after.
set -euo pipefail
seconds=${1:-15} repeats=${2:-3} out=${3:-$HOME/ceiling.csv}
export PGPASSWORD; PGPASSWORD=$(cat ~/db-password)
export PGHOST=db.bench PGUSER=postgres PGDATABASE=volley PGOPTIONS='-c client_min_messages=warning'
pgbench=/usr/lib/postgresql/17/bin/pgbench
sql() { psql -qAtX -v ON_ERROR_STOP=1 "$@"; }
host=00000000-0000-4000-8000-000000000001
room() { # items json -> code of an open room
	local code; code=$(sql -c "select public.start_session('$host', '$1'::jsonb) ->> 'code'")
	[ "$(sql -c "select public.host_action('$host', '$code', 'open') ->> 'status'")" = ok ] || { echo 'A room did not open' >&2; exit 1; }
	echo "$code"
}
poll='[{"type":"poll","prompt":"Pick one","options":["Red","Green","Blue","Yellow","Not sure yet"]}]'
cloud='[{"type":"word_cloud","prompt":"One word"}]'
# Found by name: 0026 gave it a sixth, optional value, and both versions are measured.
sql -c "select pg_get_functiondef('public.submit_answer'::regproc)" > /tmp/submit.sql
sed -e 's/ip_limit constant int := 2000/ip_limit constant int := 2000000000/' -e 's/run_limit constant int := 600/run_limit constant int := 2000000000/' /tmp/submit.sql > /tmp/submit-raised.sql
[ "$(diff /tmp/submit.sql /tmp/submit-raised.sql | grep -c '^>')" = 2 ] || { echo 'The limits were not where expected'; exit 1; }
trap 'sql -f /tmp/submit.sql' EXIT

one=$(room "$poll") word=$(room "$cloud")
sql -c "create table if not exists bench_rooms (n int primary key, code text)" -c 'truncate bench_rooms'
for n in $(seq 1 200); do echo "$n,$(room "$poll")"; done | sql -c '\copy bench_rooms from stdin csv'
# Every answer must be accepted: a refusal stops the run, because refusing is far quicker than storing.
answer() { # sql for the room's code, sql for the value
	echo "select public.submit_answer($1, gen_random_uuid(), gen_random_uuid(), $2, md5(random()::text)) ->> 'status' = 'ok' as ok \gset"
	printf '%s\n' '\if :ok' '\else' 'select 1 / 0;' '\endif'
}
{ echo '\set n random(1, 200)'; answer '(select code from bench_rooms where n = :n)' '(random() * 4)::int::text'; } > /tmp/rooms.sql
answer "'$one'" '(random() * 4)::int::text' > /tmp/one-room.sql
answer "'$one'" "'1'" > /tmp/one-option.sql
answer "'$word'" "'excited'" > /tmp/one-word.sql
echo 'case,at once,run,answers a second,typical ms,stored' | tee "$out"
for case in rooms one-room one-option one-word; do
	[ $case = one-room ] && sql -f /tmp/submit-raised.sql
	for clients in 1 3 10 30; do for run in $(seq 1 "$repeats"); do
		sql -c checkpoint
		before=$(sql -c 'select count(*) from public.responses')
		result=$($pgbench -n -f /tmp/$case.sql -c $clients -j 2 -T "$seconds" 2>&1) || true
		grep -q 'division by zero' <<<"$result" && { echo "$case: an answer was refused" >&2; exit 1; }
		stored=$(($(sql -c 'select count(*) from public.responses') - before))
		[ "$stored" = "$(sed -n 's/^number of transactions actually processed: \([0-9]*\).*/\1/p' <<<"$result")" ] || { echo "$case: stored $stored, which is not what pgbench sent" >&2; exit 1; }
		echo "$case,$clients,$run,$(sed -n 's/^tps = \([0-9.]*\).*/\1/p' <<<"$result"),$(sed -n 's/^latency average = \([0-9.]*\).*/\1/p' <<<"$result"),$stored" | tee -a "$out"
	done; done
done
sql -c 'drop table bench_rooms'
