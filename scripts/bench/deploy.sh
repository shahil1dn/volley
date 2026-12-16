#!/usr/bin/env bash
# Runs ON the benchmark server. Builds one version of Volley from a source archive, gives it an empty
# database and starts it, so two versions can take turns on the same machine.
#   deploy.sh build <label> <source.tar>    build it (once)
#   deploy.sh run <label> [cache copies]    fresh database, then serve that version (cache.mjs; default 22 copies)
# PROFILE=1 with `run` also records which code the processor's time goes to (written when it is stopped).
set -euo pipefail
command=$1 label=$2
app=$HOME/versions/$label
bench=$HOME/bench
password=$(cat ~/db-password)
host_id=00000000-0000-4000-8000-000000000001

if [ "$command" = build ]; then
	rm -rf "$app" && mkdir -p "$app" && tar -xf "$3" -C "$app" && cd "$app"
	(umask 077; cat > .env <<-V
		HOST_SESSION_SECRET=$(openssl rand -hex 32)
		PARTICIPANT_SECRET=$(openssl rand -hex 32)
		CRON_SECRET=$(openssl rand -hex 32)
		SUPABASE_URL=http://127.0.0.1:9999
		SUPABASE_SECRET_KEY=stand-in
		PUBLIC_SUPABASE_PUBLISHABLE_KEY=stand-in
		POSTGRES_URL=postgresql://postgres:$password@db.bench:5432/volley
		POSTGRES_URL_NON_POOLING=postgresql://postgres:$password@db.bench:5432/volley
	V
	)
	# The one change to the source: the pinned certificate is this benchmark's, not Supabase's. The
	# connection is still encrypted and still checked.
	printf 'export const SUPABASE_ROOT_CA = `%s`;\n' "$(cat ~/tls/ca.crt)" > src/lib/server/supabase-ca.ts
	npm ci --no-audit --no-fund >/dev/null
	npx vite build > build.log 2>&1 || { tail -40 build.log; exit 1; }
	du -sh .vercel/output/static | cut -f1
	exit
fi

copies=${3:-22}
pkill -TERM -f bench/serve.mjs || true
pkill -f bench/auth-stand-in.mjs || true
pkill -f bench/cache.mjs || true
sleep 1
sudo -u postgres psql -q -v ON_ERROR_STOP=1 -c 'drop database if exists volley with (force)' -c 'create database volley'
sudo -u postgres psql -q -d volley -c 'drop role if exists anon, authenticated, service_role' 2>/dev/null || sudo -u postgres psql -q -c 'drop role if exists anon, authenticated, service_role'
sudo -u postgres psql -q -v ON_ERROR_STOP=1 -d volley -f - < "$bench/supabase-stand-in.sql"
cd "$app"
node --env-file=.env scripts/migrate.mjs | tail -1
sudo -u postgres psql -q -v ON_ERROR_STOP=1 -d volley \
	-c "insert into auth.users (id, email) values ('$host_id', 'host@volley.bench')" \
	-c "insert into public.hosts (user_id, email, name) values ('$host_id', 'host@volley.bench', 'Benchmark')"
setsid nohup node "$bench/auth-stand-in.mjs" $host_id host@volley.bench benchmark-only >/dev/null 2>&1 &

sed -e "s|APP_DIR|$app|" "$bench/nginx.conf" | sudo tee /etc/nginx/sites-enabled/default >/dev/null
sudo sed -i -e 's/worker_connections .*/worker_connections 16384;/' /etc/nginx/nginx.conf
grep -q worker_rlimit_nofile /etc/nginx/nginx.conf || sudo sed -i '1i worker_rlimit_nofile 65536;' /etc/nginx/nginx.conf
chmod o+x "$HOME" "$HOME/versions"
sudo nginx -t 2>/dev/null && sudo systemctl restart nginx
setsid nohup node "$bench/cache.mjs" "$copies" > ~/cache.log 2>&1 &
mkdir -p ~/profiles
setsid nohup node ${PROFILE:+--cpu-prof --cpu-prof-dir=$HOME/profiles} "$bench/serve.mjs" "$app" > ~/serve.log 2>&1 &
for _ in $(seq 1 50); do grep -q 'is up' ~/serve.log && break; sleep 0.2; done
cat ~/serve.log
