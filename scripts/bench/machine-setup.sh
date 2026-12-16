#!/usr/bin/env bash
# Runs ON a benchmark machine, once: installs what it needs. Argument: server | phones.
set -euo pipefail
role=${1:?server or phones}
export DEBIAN_FRONTEND=noninteractive
# Background updates would disturb a run.
sudo systemctl disable --now apt-daily.timer apt-daily-upgrade.timer unattended-upgrades.service >/dev/null 2>&1 || true
sudo apt-get update -qq
sudo apt-get install -y -qq ca-certificates curl xz-utils openssl sysstat >/dev/null
node_version=$(curl -fsS https://nodejs.org/dist/index.json | python3 -c 'import json,sys; print(next(r["version"] for r in json.load(sys.stdin) if r["version"].startswith("v24.")))')
curl -fsS "https://nodejs.org/dist/$node_version/node-$node_version-linux-x64.tar.xz" | sudo tar -xJ -C /usr/local --strip-components=1
grep -q volley.bench /etc/hosts || echo '10.0.0.4 volley.bench' | sudo tee -a /etc/hosts >/dev/null

if [ "$role" = server ]; then
	sudo install -d /usr/share/postgresql-common/pgdg
	sudo curl -fsS -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc
	echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt $(. /etc/os-release && echo "$VERSION_CODENAME")-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null
	sudo apt-get update -qq
	sudo apt-get install -y -qq postgresql-17 postgresql-17-cron nginx >/dev/null
	grep -q db.bench /etc/hosts || echo '127.0.0.1 db.bench' | sudo tee -a /etc/hosts >/dev/null

	# A throwaway certificate authority, so the app's checks (the database's certificate and name are
	# verified) and the phones' HTTPS work as they do live.
	mkdir -p ~/tls && cd ~/tls
	openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=volley-bench-ca -keyout ca.key -out ca.crt 2>/dev/null
	openssl req -newkey rsa:2048 -nodes -subj /CN=volley.bench -keyout site.key -out site.csr 2>/dev/null
	openssl x509 -req -in site.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 30 -out site.crt \
		-extfile <(echo 'subjectAltName=DNS:volley.bench,DNS:db.bench') 2>/dev/null
	sudo install -o postgres -g postgres -m 600 site.key /etc/postgresql/17/main/bench.key
	sudo install -o postgres -g postgres -m 644 site.crt /etc/postgresql/17/main/bench.crt
	sudo install -m 600 site.key /etc/nginx/bench.key
	sudo install -m 644 site.crt /etc/nginx/bench.crt
	# Postgres as installed, plus what Supabase also loads (pg_cron, query statistics) and timing of
	# every function and of the statements inside them.
	sudo tee /etc/postgresql/17/main/conf.d/bench.conf >/dev/null <<-'C'
		shared_preload_libraries = 'pg_stat_statements,pg_cron,auto_explain'
		cron.database_name = 'volley'
		pg_stat_statements.track = all
		track_functions = all
		track_io_timing = on
		ssl_cert_file = '/etc/postgresql/17/main/bench.crt'
		ssl_key_file = '/etc/postgresql/17/main/bench.key'
	C
	sudo systemctl restart postgresql@17-main
	[ -f ~/db-password ] || { (umask 077; openssl rand -hex 24 > ~/db-password); }
	sudo -u postgres psql -qc "alter role postgres password '$(cat ~/db-password)'"
fi
node -v; [ "$role" = server ] && { psql --version; nginx -v; } || true
