#!/usr/bin/env bash
# Runs ON the benchmark server: how much of get_state's time is Postgres planning the same query again on every
# call. It times get_state beside a temporary copy whose only difference is that Postgres keeps its plan.
set -euo pipefail
export PGPASSWORD; PGPASSWORD=$(cat ~/db-password)
export PGHOST=db.bench PGUSER=postgres PGDATABASE=volley PGOPTIONS='-c client_min_messages=warning'
sql() { psql -qAtX -v ON_ERROR_STOP=1 "$@"; }
trap 'sql -c "drop function if exists public.bench_state_kept_plan(text)"' EXIT
sql <<'S'
do $do$
declare body text := regexp_replace(pg_get_function_sqlbody('public.get_state(text)'::regprocedure), '^\s*RETURN', '');
begin
	execute 'create or replace function public.bench_state_kept_plan(p_code text) returns jsonb language plpgsql stable security definer set search_path = public as $f$ begin return '
		|| replace(body, 'get_state.p_code', 'p_code') || '; end $f$';
end $do$;
S
script=$(mktemp)
for code in $(sql -c 'select code from public.runs order by last_activity_at desc limit 2'); do
	[ "$(sql -c "select (public.get_state('$code') - 'serverNow') = (public.bench_state_kept_plan('$code') - 'serverNow')")" = t ] || { echo 'The copy gives a different reply'; exit 1; }
	for run in 1 2 3; do for name in get_state bench_state_kept_plan; do
		echo "select public.$name('$code');" > "$script"
		echo "$code $name run $run: $(/usr/lib/postgresql/17/bin/pgbench -n -M prepared -f "$script" -c 1 -T 6 | grep 'latency average')"
	done; done
done
