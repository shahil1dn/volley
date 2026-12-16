-- The parts of Supabase that Volley's migrations lean on, and nothing more: its three roles and the one
-- accounts table. pg_cron is the real extension.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create table auth.users (
	id uuid primary key default gen_random_uuid(),
	email text,
	is_sso_user boolean not null default false
);
create extension pg_stat_statements;
