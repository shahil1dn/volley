# Decisions

## ADR-001: Architecture for the open-source release (2026-09-29)

Decided by a five-voice council with an independent judge, after the word-cloud
prototype worked end to end.

**Decision.** Keep Next.js + Supabase. Every rule lives in Postgres behind one
write path. Phones never hold a live connection; they submit through server
routes and poll a short-cached state endpoint. Only the projector and host panel
receive live Broadcast. Activities share an in-repo `defineActivity` contract.
MIT licence.

**Why.** Supabase Free allows 200 concurrent realtime connections, so phones
holding sockets breaks at a 300-person event. Every known prototype gap (answer
limit checked only in the browser, hide updating one screen) comes from rules
living in the wrong place, and moving them into the database fixes them together.

**Details**
- Delivery per activity: word cloud, poll and Q&A poll every ~3s (~1s while open).
  Timed quiz: the server schedules the start ~3s ahead, phones count down against
  the server clock, the database rejects late answers, and speed is scored in
  coarse bands from server receive time. Projector: at most one Broadcast
  snapshot per second, sent after commit. Replaces postgres_changes, which is
  single-threaded and checks permissions per subscriber.
- Rules in Postgres command functions: unique/quota key on (session,
  participant, activity), answers only while open, insert-only responses stamped
  with server time, participant identity a server-issued signed token.
- Plugin contract `defineActivity({ schema, validate, reduce, views })` stays
  inside the repo. Hand-build word cloud, poll and quiz first; publish an external
  contract only after the third activity. No gallery, AI-generated activities or
  swappable transport yet.
- Host accounts (Supabase Auth) to create and save sessions ahead of time; a live
  room always runs on the hashed host token, so a late sign-in email never blocks
  an event.
- Moderation is an inserted row, server-written then broadcast, plus a "freeze
  input" panic button.
- Abuse: per-IP and per-session counters in Postgres limit session creation and
  submissions; caps on words and session size.
- Privacy: no participant accounts, names or emails; London/EU region; automatic
  deletion after 30 days.
- Self-hosting: Docker Compose with the Supabase images; weekly keep-alive so a
  free project does not pause; README states Vercel Hobby is non-commercial.

**Rejected.** Elixir or a custom WebSocket server (a second runtime for one
maintainer). AGPL (Claper already fills that niche, and MIT is simpler to
contribute to). Polling uncached (one 500-person hour at 1s is 1.8M requests,
against a 1M monthly allowance).

**Must verify before building**
1. Whether Vercel CDN cache hits count against the 1M function invocations, and
   whether a 1s `s-maxage` is honoured on Next.js 16 route handlers.
2. Whether server-sent Broadcast counts toward the 100 msgs/s free limit.
3. The Supabase Auth free-tier email rate limit for sign-in links.
4. Whether Vercel Hobby's non-commercial rule covers a free society tool.

**Key risk.** The plan is only free if polling is cheap. If cache hits count as
invocations, split the shared cached state from a small per-person endpoint
called only on submit, or self-host.

## ADR-002: Scale, framework, region, retention and self-hosting (2026-09-29)

Refines ADR-001 after the owner set the real scale and goals.

- **Scale is 20–100 people, 200 at a big event.** Peak load is about 2 writes a
  second. No reverse proxy, load balancer, queue or Redis: Vercel's edge already
  terminates HTTPS and routes. Phones still poll instead of holding a live
  connection, because 200 phones alone would use the whole free realtime cap.
  Uncached polling (200 phones every 3s for an hour ≈ 240k requests) fits the
  1M monthly allowance, so the CDN-cache question drops from blocking to nice to
  know.
- **Correctness concerns that do matter at this scale:** server is the source of
  truth; retry-safe submits (a one-time id per submit, repeats ignored);
  reconnect and resume; rate limits against scripts; server clock for timers;
  projector falls back to polling if its live connection drops.
- **Framework: SvelteKit** (replaces Next.js). Smaller and simpler for an app
  that is mostly live client screens; `$env/static/private` and `$lib/server`
  keep secrets out of the browser natively. The owner chose it knowing it means a
  rebuild of the screens and routes; the database, rules and tests carry over.
- **Region: London.** Database recreated in `eu-west-2` (the first was created in
  US East by default and deleted). Server functions pinned to `lhr1` via the
  SvelteKit Vercel adapter's `regions`.
- **Where logic lives:** rules in Postgres functions (atomic, cannot be
  bypassed); SvelteKit server routes are a thin front desk (validate shape,
  identify host or participant, rate-limit by IP, call the function, broadcast);
  activity maths in pure TypeScript for testing.
- **Retention: delete a session and all its answers 24 hours after it ends**, or
  after 24 hours with no activity if never ended. Hosts get an "Export results"
  button before that. Saved decks are host content and are kept. Replaces the
  30 days in ADR-001.
- **Two levels of "template".** Activity types are code: one self-contained
  folder per type (settings schema, rules, tally, screens), scaffolded by
  `npm run new-activity`, contributed by pull request. No uploading of code
  into a running site. Hosts build presentations in a no-code deck editor whose
  forms are generated from each activity's settings schema; saved decks, starter
  packs and deck import/export follow.
- **Every copy is independent.** Self-hosters run their own Vercel and Supabase
  free tiers; nothing reaches the owner's servers. Nothing is hard-coded to AI
  Builders (name, colours, logo, approved hosts all come from settings). No
  analytics or usage pings. Host sign-in limited to an approved email list per
  copy. The privacy notice ships as a template.
- **Audience for self-hosting: one tech-comfortable person per society**, who
  sets it up once; everyone after is Menti-easy. Made agent-ready: an
  `AGENTS.md` with exact ordered commands, expected output and clearly marked
  human-only steps; an idempotent `npm run setup`; a plain-English
  `npm run doctor` health check. A fresh agent following the guide from scratch
  is a release gate. A public shared instance is out of scope for now.

**Added to must-verify:** whether Vercel's deploy button can provision the
Supabase integration; whether pg_cron (for the 24-hour deletion) is available on
the Supabase free plan.

## ADR-003: Name, host sign-in and polling everywhere (2026-09-30)

- **Name: Volley.** Rapid back-and-forth between host and room. Plain-word
  names are all taken on npm and `.app`; neither matters, since Volley is an app
  people deploy rather than a package they install, and each copy lives at its
  own address. Repository lives under the owner's GitHub account.
- **Host sign-in: password, accounts created only by `npm run add-host`.**
  Supabase's built-in email sender sends 2 emails an hour and only to the
  project's own team (supabase.com/docs/guides/auth/rate-limits,
  .../auth-smtp), so email links would force every self-hoster to set up a mail
  service. The command creates the account directly with the secret key; there is
  no public sign-up and no email is ever sent. Supersedes the magic-link host
  sign-in in ADR-001.
- **No live connections at all; everything polls one shared, cached state.**
  Found while designing the queries: if the state response is identical for every
  device and personal data stays on the phone, Vercel's edge cache answers all
  devices with about one function call a second per run. The projector can then
  poll too (every 1s), so Supabase Realtime is no longer needed. That removes the
  200-connection ceiling, the Broadcast quota and a moving part for self-hosters,
  at the cost of results arriving within about 2 seconds instead of instantly.
  Supersedes the projector Broadcast in ADR-001 and ADR-002. Whether the cache
  behaves as assumed is proven by the spec's load test (A10).
- **Data model split into decks and runs.** Decks (host content) are kept; runs
  (one live showing, with every participant answer) are deleted 24 hours after
  ending. Tallies are maintained on write so reads never count raw answers.

## ADR-004: A function-call budget replaces "about one call a second" (2026-09-29)

S1 measured the shared, cached state route under load (runs in
`docs/volley-plan.md`, S1). Vercel's CDN does not keep function calls near one
a second: with `Cache-Control: public, s-maxage=1, stale-while-revalidate=60`,
200 phones produced 6.9 calls a second when polling every 3s (run B) and 8.8
a second when polling every 1s (run A).

- **Decision: accept the measured cost.** The pass line becomes a budget: at
  most about 10 function calls a second with 200 phones polling every 3s
  (about 36k an hour). The header stays at `s-maxage=1,
  stale-while-revalidate=60`.
- **Why it fits.** The owner's usage is a 20–40-person workshop every fortnight
  and one 200-person event every 1–3 months. That's about 160k function calls a
  month in the worst case, 16% of Hobby's 1M.
- **Why the cache can't do better as built.** Vercel documents request
  collapsing (merging simultaneous refreshes into one call) only for ISR and
  Image Optimization, not for function responses cached with `Cache-Control`.
- **Later optimisation, not a blocker:** serve the state route through ISR,
  where collapsing is documented. Unverified whether that works on a
  `+server.ts` GET with a 1-second expiry.
- Supersedes ADR-003's "about one function call a second per run". Polling
  everywhere, with no live connections, stands.
- **Amended 2026-09-29 (S7):** the same directives now travel in
  `CDN-Cache-Control` (Vercel reads it before `Cache-Control`; browsers ignore
  it), and browsers get `Cache-Control: public, max-age=0, must-revalidate`.
  With the old single header, a browser with no CDN in front served every state
  one poll late (proven; see volley-plan.md, S7). The CDN directives are
  unchanged, but S1 measured the old header, so the rate is re-measured on the
  next preview. **Re-measured the same day (run C, `scripts/load/run-C.json`):**
  200 phones polling every 3s for 120s → 8,000 × HTTP 200, HIT 4,319 / STALE
  3,623 / MISS 58, 848 function calls = **7.07 a second** (median 7, max 14),
  against run B's 6.9. The split leaves the CDN's behaviour unchanged and within
  this budget.
- **Amended 2026-09-30 (owner): the budget is now about 15 function calls a
  second** with 200 phones polling every 3s (about 54k an hour). After ADR-006
  the measured rate was 11.39 a second (`scripts/load/run-C-direct.json`), up
  from 7.07; the owner accepted it. Worst-case month about 264k calls, 26% of
  Hobby's 1M. ISR and a longer `s-maxage` stay later optimisations, not
  blockers.

## ADR-005: Host sessions are our own signed cookie, not Supabase's (2026-09-29)

Host sign-in (S6) checks the password with Supabase Auth, then issues Volley's
own session cookie. It doesn't use `@supabase/ssr`'s cookie sessions.

- **Why not `@supabase/ssr`.** Its cookies are written with `httpOnly: false`
  by default, "so browser JavaScript can read the token cookies" (its
  DEFAULT_COOKIE_OPTIONS), and Supabase's SvelteKit guide copies those options
  onto every cookie. That breaks A7. They can be forced to httpOnly, but they
  would still put Supabase's access and refresh tokens (valid 400 days by
  default) in the browser, and need refresh-token handling on every request.
- **What we do.** The sign-in action checks the password with `supabase-js`
  (`signInWithPassword` on a throwaway server-side client), revokes the
  Supabase session it gets back straight away, then sets `volley_host`:
  `<user id>.<expiry>.<HMAC-SHA256>`, signed with `HOST_SESSION_SECRET`,
  httpOnly, SameSite=Lax, Secure (SvelteKit's default outside
  http://localhost), Path=/, lasting 12 hours. The same pattern as the
  participant token (S5), with its own secret, so a leaked participant secret
  can't forge a host session.
- **Being a host is checked every time.** A valid cookie only proves the
  password was checked. `hooks.server.ts` also looks the user up in `hosts` on
  every host page and API, so removing a host takes effect at once. A
  confirmed Supabase account with no `hosts` row gets 403 (tested). Host paths:
  `/decks…`, `/run/[code]/control…`, `/api/host…`, `/api/r/[code]/host…`.
  Signed out: pages redirect to `/`, APIs answer 401. Not a host: 403.
- **Brute force.** `allow_sign_in` counts every attempt per hashed IP (30 per
  15 min) and per hashed email (10 per 15 min) before the password is checked.
- **Accepted costs.** A session can't be ended early except by signing out, by
  removing the host, or by rotating `HOST_SESSION_SECRET`. A host request makes
  one `hosts` lookup before its own work; later host actions can fold that check
  into their database function so each request still makes one call.
- **Path=/** because host routes are spread across the app (SPEC's route table),
  so the cookie also goes along on the cached state route when a host's
  projector polls it. The state route ignores cookies, and Vercel's documented
  cache rules don't exclude requests that carry one. Whether the cache
  still holds with the cookie present gets checked at S7's deploy.

## ADR-006: The server talks to Postgres through the transaction pooler (2026-09-29)

**Decision.** Every server-side database call goes over a direct Postgres
connection through Supabase's transaction pooler (`POSTGRES_URL`, port 6543),
from one place: `src/lib/server/db.ts`. Nothing server-side uses the Data API
(PostgREST). `supabase-js` stays only for the password check at sign-in (the
Auth API) and for `npm run add-host` (the Auth admin API).
`tests/no-data-api.test.ts` fails if app code calls `.rpc(` or `.from('…')`.

**Why.** Measured in `scripts/load/diagnose-submit.mjs` (3e28f46): every call
through the Data API topped out at ~44 a second, even a no-op, while the
database took `submit_answer` at 321–342 a second. On a protected preview, 200
phones × 3 words within ~5s:

| | p50 | p95 | max | stored = tallied | 5xx |
| --- | --- | --- | --- | --- | --- |
| Data API (before) | 6,692 ms | 9,855 ms | 10,576 ms | 600 = 600 | 0 |
| Transaction pooler (after) | 57 ms | 269 ms | 368 ms | 600 = 600 | 0 |

(`scripts/load/burst-preview-200.json`, `…-200-direct.json`.) No error-level
or pool-error log lines during the runs.

**Later (2026-09-30, ADR-010):** the connection strings in `.env.local` are
now the separate test project's. Production's live only on Vercel, and
`scripts/migrate.mjs` refuses production without `--production`. The pool also
retries once when a *new* connection times out
(`src/lib/server/cold-connect.ts`): after a few idle minutes the pooler took
3.3s to accept its first connection, just over the 3s limit.

**Details**
- One `pg.Pool` per function instance, created lazily, **max 3 connections**.
  Fluid compute runs many requests on one instance, and a call holds a
  connection for ~20 ms, so 3 carry ~150 calls a second per instance.
  Supabase advises 1–5 for serverless, and every instance's connections count
  against the pooler's client limit. That limit for the free plan wasn't in the
  docs checked (so: unverified); 3 per instance stays under any limit of 200 or
  more up to ~65 live instances. `attachDatabasePool` (`@vercel/functions`)
  releases idle connections before Fluid suspends an instance.
- Fail fast: 3s to get a connection, 5s per query, 5s idle. A stuck pooler
  becomes a 5xx that the phone retries with the same submit id.
- Only fixed statements, with values always as parameters. Transaction mode
  doesn't support named prepared statements; node-postgres sends parameterised
  queries as unnamed ones, which worked through the pooler in every test and
  load run.
- **TLS is verified, not skipped.** The pooler's certificate chains to Supabase
  Root 2021 CA, which Node doesn't trust by default
  (`SELF_SIGNED_CERT_IN_CHAIN`). That root is pinned in
  `src/lib/server/supabase-ca.ts` (SHA-256 `80:70:25:AD:…:E6:CA:FA`, valid to
  2031). The chain and hostname are checked: connecting by IP address is
  refused (`ERR_TLS_CERT_ALTNAME_INVALID`). The root was taken from the live
  chain; **owner to confirm** it matches the certificate from the Supabase
  dashboard (Database Settings → SSL Configuration). The one-off scripts keep
  `rejectUnauthorized: false` for now.
- The pooler URL logs in as `postgres`, which bypasses RLS like the
  service-role key it replaces. Anyone holding the server's environment had
  full database access either way. A least-privilege login role would need a
  new secret: a follow-up.

**Consequence, accepted by the owner on 2026-09-30 (ADR-004 amended to a ~15/s
budget).** The cached state route made **11.39 function calls a second** with 200 phones polling every 3s (`run-C-direct.json`), against 7.07
before (`run-C.json`), which is above ADR-004's ~10/s budget. The CDN served
more fresh hits (HIT 5,811, up from 4,319; STALE 2,183, down from 3,623), yet
more refreshes reached the function. A likely reason, unproven, is that faster
answers let the CDN start more refresh cycles. At this rate the owner's
worst-case month is ~264k function calls, 26% of Hobby's 1M. Options: accept
and raise the budget, a 2-second `s-maxage`, or ISR (logged in the plan).

**CA confirmed (2026-09-30).** The pinned root was taken from the live chain,
so the owner downloaded Supabase's official certificate from the dashboard
(Database → Settings → SSL Configuration). `openssl x509 -fingerprint -sha256`
on the download printed the same SHA-256 as the pinned root, "Supabase Root 2021
CA" (80:70:25:AD:…:E6:CA:FA). Trust-on-first-use is closed.

**Amendment, A13 (2026-10-12): "no Data API access" is now explicit (migration 0017).** Every table already
had row-level security enabled and forced, no policy, and no privileges for `anon` or `authenticated`. The
Security Advisor reports the missing policy as `rls_enabled_no_policy` (INFO, 14 rows). 0017 adds one
`deny_all_public_roles` policy per table, `for all to anon, authenticated using (false) with check (false)`,
so the third layer is written down instead of implied. It cannot change what the app does: the app logs in
as `postgres`, which has `rolbypassrls = true` on Supabase (read from `pg_roles` on the test project,
Postgres 17.6; not a superuser), and a BYPASSRLS role skips row security even when it is forced on the table
(Postgres docs, "Row Security Policies"). The app's functions are `SECURITY DEFINER` and owned by `postgres`.
`using (false)` can never allow a row, and the policy is scoped to the two Data API roles, not `public`. The
same migration indexes the six foreign keys flagged by `unindexed_foreign_keys` (a Performance Advisor lint, not a security one) (`host_invites.created_by`
and `item_id` on `moderation`, `questions`, `quotas`, `responses`, `tallies`); `responses` takes one more
index entry per answer. `tests/db-advisor-clean.test.ts` fails if a table has no policy, a policy is not a
deny-all for those two roles, or one of those foreign keys loses its index. The Advisor's one remaining WARN, leaked-password protection, is accepted: ADR-015.

## ADR-007: The first release ships word cloud and poll; no quiz (2026-09-30)

Owner decision. *Amended by ADR-008: Q&A joins v1.*

- **The first release has two activities, word cloud and multiple-choice poll.**
  These are Mentimeter's core. The timed quiz moves to "later, or a community
  contribution" through the activity contract (`defineActivity`).
- **Joining is fully anonymous again.** The quiz nickname (recorded 2026-09-29,
  SPEC 8) goes with the quiz: no name of any kind is asked for in v1.
- **What already exists stays, unused and harmless:** the `scheduled` item
  state and the `opens_at`/`closes_at` window in `submit_answer` (it still
  refuses answers outside a window if one is set, tested in S3); `get_state`
  stripping secret settings until reveal (tested in S4); the phone's `Age` +
  `serverNow` clock offset (S5); the `players` table and its index. No table or
  migration is dropped.
- **Contract timing:** ADR-001 said to publish the activity contract after the
  third activity. With two in v1, `defineActivity` is extracted from word cloud
  and poll and stays internal until a third activity (possibly the quiz) proves
  it.

## ADR-008: Q&A joins v1, for the first workshop (2026-09-30)

Owner decision. Amends ADR-007.

- **v1 is word cloud, poll and Q&A.** The first workshop runs its lesson from
  Google Slides or PowerPoint (nothing to build), then a word cloud, then
  anonymous Q&A with upvotes. Q&A moves from "Out of scope" to "In scope".
- **Q&A, as built:** anyone in the room asks a question anonymously (1–280
  characters, up to 5 each, the same rate limits as answers). Each participant
  can upvote any question once and take it back. The list sorts by votes, then
  oldest first. The host can hide a question and mark it answered; answered
  questions leave the main list.
- **Same architecture, no exceptions.** Asking goes through `submit_answer`
  (a `qna` item's answer is a question). Voting is a new SECURITY DEFINER
  function, `vote_question`, reached through the existing answer route, so the
  participant cookie and its path don't change. An upvote *sets* a vote rather
  than toggling it, so a retried request can't double count or undo itself, and
  no submit id is needed. The shared cached state carries the top 40 visible,
  unanswered questions: bounded, and nothing personal.
- **The host builds a session of up to 3 activities in order** (type, question,
  and options for a poll) on `/decks`, replacing the two one-question test
  forms. The smallest step toward Milestone 3's deck editor, not the editor.
  **Later (2026-10-06):** the list now starts at 1 activity and grows to 10
  (`MAX_ACTIVITIES` in `src/lib/session-limits.ts`, and `start_session` in
  migration 0014); a poll takes 2 to 6 separate options. The server action
  checks the shape itself. Ten is the builder session's choice; the owner can
  change it in those two places. **Later (2026-11-06):** 40, so a long workshop
  (the society's crash course) fits in one room code; owner's pick (migration 0020).
- **The activity contract** now has a third activity. `defineActivity` is still
  not extracted; see the plan's Milestone 2 note on its two halves.

## ADR-009: MIT licence (2026-09-30)

Owner decision. Volley is released under the MIT licence, as SPEC 30 and the
Constraints already assumed. The `LICENSE` file is added once the owner confirms
the name on the copyright line.

## ADR-010: A separate test database; production changes need the owner's OK (2026-09-30)

Owner decision, taken once the app went public.

- **The London project `aib-live-db` (ref `qeheedlsskaurqshmueb`) is
  production.** Applying a migration to it, or running anything that writes to
  it (the database test suite included), needs the owner's approval, asked in
  the session that does it.
- **Tests use their own free Supabase project**, `volley-test-db` (ref
  `gzwzfjukswcifikbsufm`, London), created through the Vercel Marketplace and
  connected to no Vercel project. It is built from `db/migrations/` alone, so it
  also proves the migrations rebuild the schema from nothing. Supabase
  branching needs the Pro plan, so it isn't used. The free plan allows two
  active free projects per person, and these two use both.
- **`.env.local` holds the test project's values only.** Production's database
  settings live only on Vercel.
- **Machines, not memory, keep tests off production.** `npm test` preloads
  `tests/refuse-production.ts`, and `playwright.config.ts` checks before the
  dev server starts. Either refuses to run if any setting mentions production's
  ref. `migrate` refuses production unless given `--production`.
  `tests/production-guard.test.ts` proves each of these, and each was
  mutation-checked.
- **Vercel environments (2026-09-30, owner-approved):** `aib-live-db` is
  connected to aib-live's **Production only**; `volley-test-db` to **Preview
  and Development**. So previews and `vercel env pull` can't reach production.
  The test store names its public settings `NEXT_PUBLIC_…`, so
  `PUBLIC_SUPABASE_URL` and `PUBLIC_SUPABASE_PUBLISHABLE_KEY` were added by hand
  to Preview and Development with the test project's values; if that store's
  keys ever rotate, update these two. Setting the dashboard framework to
  SvelteKit did not change the names.
- **Production's settings are write-only.** Moving the connection
  (disconnect, then reconnect on Production) made them `sensitive`, so they
  can't be pulled. **To migrate production** (with approval): the owner copies
  `aib-live-db`'s `.env.local` snippet from the Vercel store page into a
  git- and deploy-ignored `.env.production.local`, the session runs
  `node --env-file=.env.production.local scripts/migrate.mjs --production`,
  then deletes the file. Used this way once for a read-only check.

## ADR-011: Admins invite hosts by link (2026-09-30)

Owner decision (option (a) of the plan's "Next: the owner picks one").
Supersedes SPEC 1's "hosts are created only by `add-host`".

- **Committee members and workshop leads get their own logins without the
  terminal.** An admin types a name and email on the Hosts page (`/hosts`)
  and gets a one-time link to send by hand (WhatsApp, etc.). The invitee opens
  it, chooses their own password and display name, and is signed straight in.
  Nobody else ever sees the password. No email is sent (SPEC: no email sending).
- **Links:** 32 random bytes in the path (`/invite/<token>`); only the token's
  SHA-256 is stored (`host_invites.token_hash`). Valid 7 days, used once, and
  only for the Auth account with the invited email (`accept_host_invite` checks
  `auth.users`). A newer link for the same email replaces an older unused one.
  The page sends `Referrer-Policy: same-origin` and `no-store`. (It first sent
  `no-referrer`, which makes browsers send `Origin: null` on the page's own form
  post; SvelteKit's production CSRF check then refused every invite, on
  2026-10-01. The dev server skips that check, so the browser test now checks
  the Origin the browser actually sends.) A token in a
  path does appear in Vercel's request logs (kept about an hour on Hobby);
  accepted, because the link is single-use and short-lived, and the logs are
  the owner's.
- **Accepting is claim → set password → finish** (migration 0013). The link is
  locked and marked used before any password is set, so a link cancelled,
  expired or used by someone else meanwhile changes nothing; if setting the
  password fails, the claim is released so the link can be tried again.
- **A reset ends every older session.** `hosts.sessions_valid_after` moves on a
  reset, an accepted invite and `add-host`; the guard refuses a session cookie
  issued before it and clears it. New sessions are stamped no earlier than
  that time, so a clock difference can't refuse the session a reset just made.
  Existing hosts started at 1970, so nobody was signed out by the change.
  **Later (2026-10-06, migration 0016):** a session made in the same whole
  second as a reset was not refused, because the stamp is whole seconds and
  the guard refuses only sessions issued *before* it. The database now reports
  the stamp as the first whole second after the reset (`floor(epoch) + 1`) in
  `host_profile` and `finish_host_invite`, so a session stamped in the reset's
  own second is refused and one a second later is accepted. `add-host` needed
  no change: it stamps `now()`, and everything reads it through `host_profile`.
  Still true: the guard compares the app server's clock with the database's,
  so a gap of a second or more between them can shift that boundary.
  **Later (2026-10-06, sign-in order):** sign-in used to read the reset stamp
  *after* the password check, so a sign-in with the old password that was
  being checked while a reset landed got a session newer than the reset.
  `host-signin.ts` now reads the stamp before the password is checked and
  stamps the session no later than that moment, so a reset that lands during
  the check ends the session however long the check takes. The password is
  checked for every email, host or not, so a wrong password gets one answer
  for all emails; "That account isn't a host" is only said to someone who
  proved the password, as before.
- **Resets:** an admin can make a reset link for another host, but not for
  another admin. An admin can't reset or remove themselves, or other admins,
  on the page; the owner's own reset stays
  `npm run add-host <email>` from the terminal (with the production paste,
  ADR-010), so the owner keeps their password safe.
- **Removal** deletes the `hosts` row (the guard checks it on every request, so
  access ends at once; their decks and runs go with it), their unused links,
  and then the Auth account, best effort. A reset link for someone no longer a
  host is dead however they went.
- **Admins:** a boolean on `hosts`, set by `npm run set-host -- <email> --admin`
  (which also sets `--name` and never touches the password). Only the owner is
  an admin for now; making others admin from the page is left out.
- **Names:** every host has a display name, shown on the projector as
  "Name hosting" (`get_state.hostName`). Names are shown to the room anyway, so
  the shared state stays free of anything private.
- **Every rule lives in the database**, as elsewhere: each SECURITY DEFINER
  function checks the caller is an admin itself, so a mistake in a route can't
  widen who may invite. The app now holds Supabase's secret key at runtime
  (already on Vercel as the store's `SUPABASE_SECRET_KEY`), used only in
  `src/lib/server/invites.ts` to set passwords and delete accounts.

## ADR-012: Name, colours and logo live in one built-in file (2026-09-30)

Milestone 4 step 1, SPEC 26 and A16.

- **One file, `src/lib/brand.ts`:** the name, three colours (accent, ink,
  paper) and an optional logo path in `static/`. Chosen over environment
  variables because a copy is a fork of the repository anyway, the settings
  are typed and reviewed like code, and nothing needs the database or a
  deploy-time setting. Changing them means a redeploy.
- **Every other colour is derived** (`src/lib/theme.ts`): the softer greys,
  lines and fills are mixed from ink and paper, and button text takes
  whichever of ink or paper reads better on the accent. So three choices
  can't produce an unreadable pair unnoticed: `tests/brand.test.ts` measures
  each pair the screens use against WCAG AA and names the one that fails.
- **The default look is neutral** so a copy's own brand leads: white page,
  near-black text, a deep teal accent kept to buttons, focus rings, the most
  popular word and the poll bars; system fonts, so there is nothing to
  download or license.
- **The society's fonts (Zarathustra, Switzer) and plum were removed** from
  the template. They stay in git history for the AI Builders copy.

**Amendment (2026-10-12): fonts are a brand setting too.** `brand.fonts` holds a body and a heading
font-family list, the heading weight, and font files in `static/` to load. The default is system fonts with
no files, so the template looks the same. Every value is checked before it is written into the page's
`<style>` (`fontCss` in `src/lib/theme.ts`), because it goes in through `{@html}`. The setting is in the
public repository; a copy's font files are its own (ADR-016: Switzer may be self-hosted, never published).

## ADR-013: The projector shows one Q&A question at a time, chosen by the host (2026-10-06)

Owner decision (Shahil): questions should not appear on the big screen all at
once; the host walks through them one by one. Migration 0015.

- **One question on screen, the host's choice.** The projector shows that
  question large, with its votes and a quiet "N more waiting". Before the host
  puts one up it shows only the count and an "up next" hint, never a list.
  Phones are unchanged: they still see the whole list and can upvote, plus a
  small "On screen now" on the question being shown.
- **Most votes first, read at the moment of choosing.** Next question brings,
  in this order: after a Previous, the next one in the order they were shown;
  otherwise a question that was shown and left unanswered (one hidden and then
  unhidden, say), which takes a fresh turn at the end of the history; otherwise
  the top-voted question never shown (equal votes: asked first, then lowest id).
  The question on screen does not change while votes shift or better-voted ones
  arrive; only the next pick reads the latest votes. When nothing is left, Next
  changes nothing: the last question stays on screen and is not marked answered,
  and the page says so.
- **Moving on marks the question answered.** The existing `answered` flag fits:
  an answered question already leaves the phones' list and the waiting count, so
  what has been discussed stops asking for votes. Previous goes back through the
  questions in the order they were shown and un-answers nothing; Next after a
  Previous goes forward through them again before it brings anything new.
- **Where it lives.** Two columns on `questions`: `shown_seq` (its turn: null
  until first put up, then 1, 2, 3 within the activity) and `on_screen` (at most
  one per activity of a run, by a partial unique index). The shared state gains
  `shown` ([id, text, votes], or null) and `waiting` (counted to 101 through the
  existing index, shown as "100+" above 100); the host view gains the on-screen id and each
  question's turn. Nothing personal is added; question text was already public.
- **Safe to retry.** The host's `question_next` / `question_back` go through the
  existing locked `host_action` and carry the id the host believes is on screen
  as their key. If that no longer matches (a lost reply pressed again, a second
  control tab), nothing moves and the reply says `moved: false, reason: stale`,
  so a repeat can never skip a question. At the ends the same reply says
  `none_left` or `first`, and the page says so. Hiding the question on screen
  takes it off at once and unhiding does not put it back. Each Q&A activity
  keeps its own on-screen question, so switching activity and coming back finds
  it where it was left.
- **Not done:** reordering by hand, picking a question out of order, and a
  "show this one" button per row. Next/Previous is the whole control for now.

## ADR-014: `npm run setup` and `npm run doctor` are built for an AI agent first (2026-10-07)

**Decision.** Setting up a copy is two commands, designed so an agent can run them and a
person need not read the output.

- **No prompts, ever.** Everything comes from the environment or a flag. A missing
  value is an error that names the flag or variable, never a question; with no TTY
  nothing waits.
- **`npm run doctor`** is read-only. Each check has a stable id (`env.public_names`,
  `db.region`, `db.migrations`, `auth.signup_disabled`, `hosts.first_admin`,
  `vercel.protection` …), a status (ok / fail / warn / skipped), one plain sentence and
  next actions. A next action is a command or file edit the agent can do itself, or a
  step marked `HUMAN:` with the exact place to click. Exit 0 ready; 1 the agent can fix
  something (it does that first); 2 only a person can. `--json` is the same data.
- **`npm run setup`** is idempotent. It copies `NEXT_PUBLIC_…` names to `PUBLIC_…`,
  generates the three secrets, applies migrations (0008 turns on `pg_cron`), and with
  `--first-admin-email` makes the first admin. It never replaces a value it didn't make
  without `--force` (secrets, values already on Vercel), and ends by running doctor. Vercel (`--push-vercel-env`,
  `--vercel-protection`) and Supabase (`--disable-signup`) changes happen only with their
  own flag, through the Vercel CLI for the project linked in `.vercel/`.
- **Secrets are never printed**: output says `set (64 chars)`. The env file is written
  0600. The first admin's password goes to `.volley-first-admin.txt` (0600, git- and
  deploy-ignored), and handing it over is a `HUMAN:` step. This differs from
  `add-host`, which prints the password once.
- **One list of settings** (`scripts/lib/env.ts`) drives doctor, setup and
  `.env.example`; a test greps `src/` and fails if the app reads a name that isn't in it.
- **No new dependency**: Node's own `util.parseEnv`, `pg`, `supabase-js` and the Vercel CLI.
  `add-host`, `set-host` and `migrate` now share their code with setup
  (`scripts/lib/`), so there is one way to make a host and to migrate.
- **Safety.** Setup refuses this repo's production database (the existing guard) and
  has no flag to override it. The guard runs on the final values (after `--from-env-file`
  and the renames), again before any database connection, and doctor skips its database
  checks instead of connecting. Secret files go only to paths git ignores (`.env*` except
  `.env.example`; `--env-out` refuses any other), are written to a 0600 temp file and
  renamed into place, and every report string is scrubbed of known secret values.
- **Failure behaviour.** The first admin's password file is written before the account
  is touched and removed if the account step fails. Anything that acts on an account that
  already exists (reset its password, make an existing non-admin host an admin, replace
  the password file) needs its own flag, `--reset-first-admin`. `--force` never touches the
  first admin, and `--reset-first-admin` never regenerates secrets: `--force` signs every
  host out and makes phones look new, so no printed advice for the account case may
  suggest it. `--dry-run` only reads. `--vercel-protection` rewrites only
  `all` (All Deployments), the one mode Vercel documents as covering production domains;
  the older `prod_deployment_urls_and_all_previews` and unknown modes are a warning for a
  person (`all_except_custom_domains` is ok: see the A15 amendment below). A command that needs
  a person's input (an email) is a `human` step with a separate `template` field, never a
  `run` command; a setup step only a person can fix exits 2 even if doctor says "run setup".

**Amendment after the A15 trial (2026-10-11).** Preview settings are added with an empty
git-branch argument (`vercel env add NAME preview "" --yes`; verified live in trial 2): Vercel CLI 53.0.1 in
non-interactive mode stops with `git_branch_required` unless the third argument is given, and
its own prompt says an empty branch means all Preview branches. A failed CLI call reports the
last meaningful line(s) (or its JSON message), not the first line, which is usually a hint tag
or a progress line. A push that stops part-way says what went up and what did not.
`all_except_custom_domains` (Vercel's Standard Protection, which the docs say leaves production
domains open) is ok for the site; the keep-alive cron is confirmed by a person reading its first
scheduled run. Setup also refuses to act when the Supabase addresses it holds (including
`PUBLIC_` and `NEXT_PUBLIC_SUPABASE_URL`) name different projects: nothing is written, connected to
or sent, and a person removes the stale one. Two different `PUBLIC_` and `NEXT_PUBLIC_` addresses are
refused rather than one winning.

**Confirmed live in the A15 trials** (2026-10-12, `docs/trial-A15-record-2.md`): `vercel env ls
--format json`, `vercel env add … --sensitive` over stdin for Production and Preview (the latter
with the empty branch argument above), and the project read for
`ssoProtection.deploymentType`. **Not confirmed against live services** (checked only with
fakes or the docs): `vercel env update`, the protection PATCH, the Supabase Management API
`PATCH /v1/projects/{ref}/config/auth` body (`disable_signup`), and the Vercel Supabase
store's exact `NEXT_PUBLIC_…` names (both the publishable and the older anon name are
accepted). The region table pairs Vercel and AWS regions from Vercel's region list. Doctor
reads the database region from the pooler host only.

## Exception: migration 0008 was edited after it was applied (2026-10-07)

**Rule broken.** Never edit an applied migration. **Why this once.** Running the setup trial
(reset, then setup) on the test project showed that `create extension if not exists pg_cron`
fails whenever pg_cron is already installed: Supabase has an event trigger on every
`CREATE EXTENSION pg_cron`, firing even when the statement does nothing, and it re-grants
to `postgres` with grant option, which Postgres refuses ("grant options cannot be granted
back to your own grantor"). A person who enables pg_cron in the dashboard first, which
doctor tells them to do when setup cannot create it, would then hit that error on every
setup. The migration now creates the extension only when `pg_extension` lacks it.
**Why production and test are unaffected.** Both already recorded 0008 in
`schema_migrations`, and the migrator applies each file once, so neither re-runs it; the
change only matters to a database that has not applied 0008 yet. The statement's effect on
a fresh database is the same. `tests/migration-pg-cron.test.ts` runs the file over an
installed pg_cron in a rolled-back transaction.

## ADR-015: A13 passes with one accepted warning, leaked-password protection (2026-10-12)

**Decision (owner, 2026-10-12).** Accept the Supabase Security Advisor's one WARN on `aib-live-db`,
`auth_leaked_password_protection` ("Leaked Password Protection Disabled", EXTERNAL, entity Auth), and write down
why. A13 ("no warnings") passes with that one exception. It is not an error in the code: the switch does not
exist on the free plan. Supabase's docs (https://supabase.com/docs/guides/auth/password-security): "Leaked
password protection is available on the Pro Plan and above." It makes Auth reject a password found in the
HaveIBeenPwned.org Pwned Passwords list when it is set.

**What the Advisor showed before migration 0017 reached production (owner's dashboard read, 2026-10-12):** this
WARN, plus 14 INFO `rls_enabled_no_policy` rows, one per table, which 0017 clears (ADR-006 amendment). The
dashboard's Security list did not show `unindexed_foreign_keys`: that is a lint of the **Performance** Advisor,
not a security one. 0017 still adds those six indexes. The owner's re-check of the Security list after 0017
(2026-10-12) shows only the accepted `auth_leaked_password_protection` WARN.

**Why accepting it is reasonable.** A leaked password matters only where a person chooses a password, and
here that is rare and guarded:
- Hosts are made only by `add-host` (a random 24-byte password, `scripts/add-host.mjs:23`) or an admin's
  invite link; there is no public sign-up. Setup's `auth.signup_disabled` check reads Supabase's setting
  and fails if sign-up is on (`scripts/lib/checks.ts`, `disable_signup`).
- The one place a person types a new password is the invite page, which requires at least 10 characters and
  at most 72 bytes (`PASSWORD_MIN`, `passwordProblem`, `src/lib/server/invite-token.ts:18`; used in
  `src/routes/invite/[token]/+page.server.ts:47`).
- Sign-in through the app is limited to 10 attempts per email and 30 per address in 15 minutes, counted
  before the password is checked (`allow_sign_in`, migration 0005; `src/routes/+page.server.ts:23`).
  A list of leaked passwords is only useful at a rate far above that.

**What these do not cover.** The app's limits apply to sign-in through the app. Someone who calls Supabase
Auth directly with the public key is limited only by Supabase's own Auth rate limits: by default 150 requests
per 5 minutes per IP on `/auth/v1/token`, password grants included, with no per-account limit
(https://supabase.com/docs/guides/auth/rate-limits, read 2026-10-12; adjustable under Authentication → Rate
Limits). The production project's own setting was not checked.
The 10-character minimum is length only: it does not stop a long, common password.

**A copy on the Pro plan can switch it on:** Supabase's docs say it is configured in the project's Auth
settings (the password-security page above). The exact dashboard path, "Authentication → Attack Protection /
Password security → Prevent use of leaked passwords", is **UNCONFIRMED**: that page does not give a menu path
and the dashboard is behind a login. Look for the "Prevent use of leaked passwords" option.

## ADR-016: The public repository is upstream; the society's copy is a private repository that pulls from it (2026-10-12)

Milestone 4 step 5. Owner decision (2026-10-12): publish `github.com/shahil1dn/volley` (MIT, ADR-009) and keep
the AI Builders deployment in a separate private repository.

**Decision.**
- **The public repository is upstream.** Every feature, fix and migration is built there first.
- **`aib-volley` is a private repository, not a GitHub fork.** GitHub: "A fork's visibility depends on the
  upstream repository. Public repository forks are public ... You cannot change the visibility of a fork by
  itself" (https://docs.github.com/en/pull-requests/reference/forks, read 2026-10-12), so a fork of a public
  repository cannot hold the society's private files. It is an ordinary private repository whose history starts
  from the upstream's, with an `upstream` remote pointing at the public one.
- **It differs from upstream only in** `src/lib/brand.ts` (name, colours, logo path), the brand assets in
  `static/`, and any font files the society uses. Nothing else is edited there; a change that is not
  branding goes to the public repository first and comes back by merge.
- **Updates come in with** `git fetch upstream && git merge upstream/main`. Because the private copy touches
  only the files above, a merge conflict means someone edited something else there. The fix is to move that
  change upstream.
- **The `aib-live` Vercel project deploys from the private copy's folder.** The public repository has no
  deployment of its own (a copy deploys itself with the Deploy button or `AGENTS.md`).
- **Secrets are never in either repository.** The `.env*` files, `.vercel/` and the first-admin file stay
  ignored in both (`.gitignore`); `.claude/` and `.DS_Store` are now ignored too.

**Why.** It keeps one codebase, so a bug fixed for strangers is fixed for the society, and it keeps the
society's name, colours and fonts out of the template (ADR-012: "a copy is a fork of the repository anyway").
The cost is a merge on every update, kept small by the rule that the copy edits only branding.

**Fonts and the public history (facts for the history decision).** The AI Builders look once shipped Switzer and
Zarathustra (added 2026-09-29, `a54022c`; removed 2026-09-30, `9a88dc8`).
ADR-012 said they "stay in git history for the AI Builders copy"; that is only safe if the history is not public.
- **Zarathustra** is under the SIL Open Font License 1.1 (copyright Lorène Ceccon; the licence text was committed
  beside the font), so it may be redistributed with that text.
- **Switzer** is a "Closed Source" Fontshare font under the Indian Type Foundry Free Font License
  (https://www.fontshare.com/licenses/itf-ffl, version 2.0 of 17 Aug 2026, read 2026-10-12). Self-hosting on your
  own website is allowed, but section 02 forbids making the font software available to any other person,
  "including ... through ... repository ... publicly accessible servers". A public repository whose history
  contains the three `switzer-*.woff2` files is that. The licence in force when they were downloaded was not
  recorded.

**Decision (owner, 2026-10-12): rewrite the history to remove only the three Switzer files, then publish it.**
Every commit's message, author and date is kept (166 commits, merges included); every commit id changed, and ids
quoted in these docs were updated to the new ones. Switzer was in 67 commits before the rewrite and is in none now.
Zarathustra stays (OFL). The original history and the three files are kept privately, outside the repository.
The private `aib-volley` copy adds Switzer back in its own commit: section 01 allows self-hosting on the
society's own site, and a private repository is not "made available to any other person".

**Amendment (2026-12-16): how ADR-019 to ADR-025 got here.** They were built in the private copy first, for a talk with
a fixed date, against the rule above. That copy's history holds fonts that may not be published, so it was never merged
here: the work was brought over as new commits, one per feature. The rule stands for what comes next.

## ADR-017: A thank-you slide is an activity type with nothing to answer (2026-10-13)

The owner asked for an optional closing slide: a warm thank-you, and for the society a QR code to its website.

- **An activity type, `thanks`**, chosen in the builder like a poll (migration 0018), not a "finish with a
  thank-you" switch: future activity types reuse the same path (owner's pick).
- **Its words come from the brand** (`brand.thankYou.message`), filled into the builder and editable per
  session; the link is fixed in the brand (`brand.thankYou.link`, an https address or null) and is shown
  only on the projector, as a QR code with the address under it. Phones show the message alone (owner's pick).
- **Nothing is answered on it.** `host_action`'s 'open' already refuses every type but word cloud, poll and
  Q&A, so its answers never open and `submit_answer` never accepts one; no answer path changed.
- **It cannot come first.** A session starts by opening answers on its first activity, so a session that began
  with a thank-you slide could never start. The form says so beside the type, and `start_session` refuses it.
- The projector hides the join panel on the slide: people are leaving, not joining.

**Amendment (2026-11-06): an optional picture behind the slide, and its words in the middle.** The society
wanted its website's night sky behind the slide on phones and the projector.

- **`brand.thankYou.background`** is `{ phone, projector }`: a tall and a wide picture in `static/` (.webp,
  .avif, .jpg or .png), both or neither. Null or left out means plain paper, so older copies need no edit. The
  brand tests refuse a half-set pair, a file that isn't a picture, and a file missing from `static/`.
- **It is fetched only on the slide.** The paths go into CSS custom properties, and the one element that uses
  them is drawn only on the thank-you slide, so no other screen asks for the picture.
- **A shade sits between the picture and the words**: the approved mockup's gradient, strongest at the top,
  in the paper colour pushed 55% of the way to black on a dark page (to white on a light one). On the
  night-sea look that lands next to the mockup's #1a0e26; the paper colour itself left a star behind the
  projector's room label below AA.
- **Over the picture**, the muted grey (checked only against flat paper) becomes the ink colour, and the
  header's words carry a soft shadow of the shade, so a star behind small words can't take them below AA.
  Checked against the worst pixel behind each line at 375, 390, 1280 and 1920 with the society's pictures. A
  different picture can put something bright behind small words at another size, so a copy that sets one
  checks its own.
- **Phones**, on every copy, show the message and "You can close this page now." in the middle of the whole
  screen, across and down, with no accent line (owner, 2026-11-06). **The projector**, with no link, centres
  the message on the whole screen rather than in the space under the header.

## ADR-018: A feedback form is one activity of rating questions, its results hidden until the host shows them (2026-11-05)

The owner asked for a feedback form: a few ratings people give at the end of a talk. This changes SPEC's scope,
which listed scales as out of scope.

**The owner's decisions (2026-11-05):**

- **Sent once, up to 3 questions a screen.** One activity, type `feedback`, holds 1 to 6 rating questions (the
  owner, 2026-11-06, was 1 to 8: "support up to 6 questions, 3 questions max per screen from participant, with a
  next and back button"). A phone shows 1 to 3 on one screen; 4 to 6 on two pages as even as can be, the longer
  first (2+2, 3+2, 3+3, `formPages` in `src/lib/feedback.ts`). Next waits until every question on its page is
  rated, Back keeps the ratings, and Send is on the last page only. The server still gets the whole form once.
  Unsent ratings live in memory only, like any unsent answer, so a reload starts the form again. The projector
  shows all the questions at once: 1 to 3 in a row, 4 to 6 in two rows. Once the results of a form of 4 to 6
  are up, the join box drops its QR code and shrinks to the address and the room code on the room's line, and the
  title runs the full width under it, smaller (owner, 2026-11-06: the bars were about 20px tall, so a 1 and a 3
  looked the same). People can still join for a later activity by the address or the code. A form of 1 to 3
  keeps the full join box. The longest form (6 questions, a 140-character title, an 80-character question) must
  keep every bar track at least 120px tall at 1920x1080 and 80px at 1280x720 (`tests/e2e/form-results.spec.ts`).
- **Results stay hidden until the host shows them.** While it runs, the projector shows the form's title, its
  questions and how many people have answered. The host sees the results live on the control page and in the
  CSV, and presses Show results to put them on the projector.
- **Each question picks its own scale**: 1 to 5 stars, 1 to 10, or Very bad to Very good.
- **Ratings only**, no comment box.

**How it is built (migration 0019):**

- **Settings** are `{prompt, questions: [{text, scale}]}`. The title is the `prompt` (1 to 140 characters, like
  any question); each question is 1 to 80 characters with a scale of `stars` (1 to 5), `ten` (1 to 10) or
  `words` (Very bad, Bad, Okay, Good, Very good, stored as 1 to 5). `start_session` checks all of it.
- **An answer is the whole form**: a JSON list of whole numbers, one per question, in order, e.g. `[4,9,2]`.
  `submit_answer` refuses a list that is short, long, has a gap, or holds anything but a plain whole number inside
  its question's scale (so `0`, `4.5`, `"4"` and `1e1` are refused). The phone keeps Send disabled until every
  question is rated, but the database is the rule.
- **One form per person, not changeable** (like a poll vote): `answer_limit` is 1, through the same quota row as
  every other answer, so concurrent sends store one. A retry with the same submit id is stored once and gets the
  same answer (SPEC 12). The phone keeps its own ratings (SPEC 13) and shows them back, never the room's results.
- **One person means one phone browser**, the same as a poll (the owner, 2026-11-05: "Keep as is"). A person is
  the phone's signed cookie, so clearing it lets someone send another form; only the room's write cap slows a
  script. It is kept so joining stays fully anonymous: no sign-in, no name. A cap per network address was
  rejected, because a campus shares one address and the cap would turn away real phones.
- **Tallies are kept on write** (SPEC 19), in the existing `tallies` table: key `<question number>:<rating>`
  (question numbers from 0), plus key `n` for the number of forms sent. Each form's rows are updated in question
  order, so two forms sent at once always lock rows in the same order and cannot deadlock.
- **Hidden means absent, not undrawn.** The shared state is public and cached, so until the item is revealed
  `get_state` sends no feedback tallies at all, only `responses` (the count of forms sent). After Show it sends
  the rating tallies. `host_view` and `host_export` are host-only and always carry everything.
- **Show results is the existing `reveal`.** For a feedback form only, `reveal` is also allowed while answers are
  open, so one press closes answers and shows the results together, with no moment where they are half done.
  Other types still need answers closed first. Moving to another activity and back hides the results again.
  A form being counted as the host presses is counted first; one that arrives after is refused.
- **Once shown, a form is closed for good** in that run (the owner, 2026-11-05: "Lock it after Show").
  `runs.shown_forms` lists the feedback forms shown, and `host_action('open')` refuses them, Next then Back
  included. Reopening one and showing it again would let anyone subtract the two sets of results and read a
  late answer on its own. Its results can still go back up, since nothing new can arrive. The list goes with
  the run when the purge deletes it. The control page says so beside Show results.
- **Nothing to hide or moderate**: ratings carry no text from the public, so `hide` and `unhide` are refused on a
  feedback form (hiding a rating would change the average without saying so).
- **It can come first** in a session: it opens answers like a poll.
- **The numbers on screen** are worked out in `src/lib/feedback.ts` from the tallies: per question, the count for
  each point of its scale and the average, rounded half up to one decimal with whole-number arithmetic.

## ADR-019: A slide is an item whose page is fetched apart from the shared state and shown in a sandboxed frame (2026-12-05)

The owner asked for one session to hold a whole talk: slides between the activities, driven from a phone, shown on a
lecture-room PC. Migration 0021.

- **A slide is an item type, `slide`**: a title (`prompt`, 1 to 140 characters, for the host's list), a page of HTML
  (up to 64 KiB) and speaker notes (up to 8,000 characters). Nothing is answered on it. Sessions hold up to 150 items (owner, 5 Dec: headroom).
- **The page and notes stay out of `get_state`.** Every phone polls that state, so 46 slides of HTML there would cost
  every poll, and the notes are the host's own. The projector fetches a page once, from
  `/api/r/[code]/slide/[position]` (`get_slide`), which serves only a slide the room has reached: nobody can read
  ahead to a quiz answer. Once served it stays servable, so the CDN keeps it. Notes are in `host_view` only.
- **Slide HTML is untrusted.** The projector shows it in an `<iframe sandbox>` with no permissions, plus a content
  policy inside that allows only this site's pictures, fonts and styles. It is sent as JSON, never served as a page
  of this site. The builder also strips scripts, handlers and embeds. Fonts load across the sandbox's opaque origin,
  so `/fonts/*` sends `Access-Control-Allow-Origin: *` (vercel.json).
- **A session may start on anything.** `host_action('start')` puts a lobby session live without opening answers.
- **Slides arrive whole, as JSON**, from the laptop tool (`scripts/talk/volley.ts`) through `POST /api/host/sessions`,
  which a signed-in host's cookie guards like every `/api/host` path. The /decks form doesn't offer slides.
- **A slide's click-by-click reveals** (`.fragment`) become one slide per click when the talk is built, so the
  database needs no step counter, and a quiz poll can sit between the question and the reveal.
- **The big-screen link needs no pairing code.** `/run/[code]` was already public on purpose (it shows what any phone
  can read), and it stops showing slides when the session ends. The control page still needs the host's sign-in; after signing in
  it now returns the host to the control page, so the phone's QR code lands there.
- **The export leaves slides out**: they hold no answers.
- **The phone remote needs no password (added the same day).** A signed-in host's laptop gets a pairing link
  (`/run/[code]/pair?t=…`, from the upload or `POST /api/host/pair`, or the control page's "Use my phone as the
  remote"), shown as a QR code on the laptop only. It works for 10 minutes. The phone that opens it gets a control
  pass, an httpOnly cookie that opens that one session's control page and host API for 12 hours and nothing else:
  no other session, no deck list, no host admin, and no further pairing links. Both are HMAC-signed with the
  host-session secret under their own labels (`src/lib/server/control-pass.ts`); a password reset or removing the
  host ends the pass, as it ends a host session.
- **A click's reveal still moves on one fresh page (added 6 Dec, after the rehearsal).** A fresh page runs no CSS
  transitions, so a revealed part just appeared, and swapping the frame's page showed it for a moment with no text.
  Rejected: driving one page from outside (needs `allow-same-origin`, weakening the sandbox) or a script in the slide.
  Instead the build marks the part each click reveals `current-fragment`, and `@starting-style` gives its transition
  a state to start from, so it eases in as on one page. The projector loads the
  next page in a second frame underneath and swaps only when it has loaded, fonts included. Going back shows a slide
  at rest, as a deck does. A browser without `@starting-style` shows reveals without the ease, as before.
- **A pairing link counts from after a password reset made in its own second (added 7 Dec, after the rehearsal).**
  A reset ends everything issued before the next whole second (0016), and a sign-in in the reset's second is already
  stamped from that next second (`sessionIssuedAt`). Pairing links were stamped with the plain current second, so a
  link made in that second was refused. Both places that make links (`api/host/pair`, `api/host/sessions`) now stamp
  them as a sign-in is stamped. A link made before the reset is still refused, and a reset still cuts off a phone
  already paired (`tests/e2e/pairing.spec.ts`).
- **The laptop tool signs in through the site's own form and asks for a page (added 6 Dec, after the rehearsal).**
  SvelteKit answers a form post as data, with HTTP 200 even on success, unless the caller asks for HTML, and Node's
  `fetch` asks for anything, so the tool reported every correct password as failed. `signIn` in
  `scripts/lib/volley-client.ts` sends `accept: text/html`, so it gets the real redirect and its cookie, and it reads
  a failure's reason from the page (`tests/e2e/laptop-tool.spec.ts`).

## ADR-020: A copy may draw a texture behind the projector (2026-12-06)

The owner asked for the big screen to be able to carry the same texture as a talk's slides, so slides and
activities look like one deck.

- **`brand.projectorTexture`** is one picture in `static/` (checked like the thank-you pictures), or null for flat
  paper. Only the projector draws it: phones keep flat paper, where a texture behind form fields helps nobody.
- **It sits on the page's own background**, under everything, so the thank-you picture still lies on top of it.
- **Readability is checked on the picture's lightest spots**, not on the flat colour, when a copy sets one. Grey
  text needs 4.5:1 there. The template ships without one.

## ADR-021: Word-cloud answers typed differently count as one word, shown in the spelling most people typed (2026-12-07)

The owner approved folding spelling variants so the room doesn't see "AI", "A.I." and "ai" as three words (7 Dec).
Typo merging was deferred: matching "chatgtp" to "chatgpt" would also join real words like "rain" and "train" in
front of the room. Migration 0022.

- **What folds**: capitals, accents ("café" is "cafe"), spaces ("chat gpt" is "chatgpt"), a fixed list of marks
  ("A.I." is "AI"; dots, commas, dashes, quotes, brackets, slashes and the like) and a letter held down: three or
  more of `a` to `z` in a row become two, so "cooool" is "cool" and "cool" stays "cool".
- **What doesn't**: digits ("1000" isn't "100"), and symbols that make a different word (C, C++ and C#; R&D and RD),
  so `+ # & @ $ % < > =` are kept. A word made only of marks ("?") still counts, as itself.
- **The marks are a written-out list, not a "punctuation" class.** The database's class depends on the server's
  language setting and the browser's on Unicode's, so the two could disagree. `normalise_word` (database) and
  `normaliseWord` (`src/lib/words.ts`) use the same list, and `tests/db-submit-answer.test.ts` runs every mark and
  the fold cases through both.
- **The database folds when a word is sent**, as before, and the phone's copy only refuses what the server would.
  A word's tally is found by its folded key (`word_key`) and counts each spelling it was sent in (`spellings`).
- **The tally's `key` is the spelling the room is shown**: the one most people typed, updated as answers arrive. On
  a tie the shortest wins ("cool" over "cooool", "AI" over "A.I."), then capitals first ("AI" over "ai"), in byte
  order so the server's language can't change it (`shown_word`). The 25-character limit is on the spelling.
- **So saving an answer changed, and reading didn't.** `get_state`, `host_view` and `host_export` read `key` exactly
  as before. Grouping on every read instead would cost each state read, and would have meant rewriting the functions
  the poll and Q&A work (0023, 0024) was changing at the same time. 0022 changes no function those two change, so the
  result is the same whichever runs first.
- **Hiding works on the word, not one spelling**: the host hides the spelling on screen, which is the whole word's
  tally, so spellings typed later stay hidden too. Hide and Unhide find the word by any spelling it keeps, not only
  the one shown (0025), so a room that keeps changing the shown spelling can't make the host's tap miss.
- **A word keeps at most 16 spellings (0025).** Every answer rebuilds the word's spelling list while holding its row,
  and joining is anonymous, so a limit per phone can't stop it: one person sending endless variants of a word could slow every
  answer to it and load the database every room shares. Past 16 a new spelling still counts; it just isn't listed.
- **0022 can't half-run or hold rooms up.** It gives up after 5 seconds waiting for a table lock instead of queueing
  every room's answers behind it, and its merge of stored answers checks itself: a changed total, more rows than it
  started with, or a word left without its key stops the migration, which then changes nothing
  (`tests/db-word-fold-merge.test.ts`).
- **Answers stored before 0022** were merged under the new key, each old key kept as a spelling. A merged word stays
  hidden if any part of it was hidden.
- **Known limits**: accents are taken off any letter, so in Russian "й" folds into "и". Held-down letters fold only
  for `a` to `z`.

## ADR-022: A poll's results stay off the projector until the host shows them (2026-12-07)

The owner asked for a poll's bars to stay hidden while people vote and go up when the host presses Show results, as
a feedback form's do (ADR-018). Rejected: bars moving live while people vote, which is how polls worked before.
Migration 0023.

- **The counts aren't in the room's shared state until then.** While a poll is open the projector shows its options
  and how many have voted; `get_state` leaves the poll's tallies out until the item is `revealed`, so no phone or
  open browser can read them early (`tests/db-poll.test.ts`, and `tests/e2e/run.spec.ts` on the public route). The
  host still sees the counts on the control page.
- **Show results is the existing `reveal`**, now allowed while a poll is open, as for a feedback form. One press
  closes voting and puts the bars up. The phone remote has Close answers and Show results on a poll.
- **Moving away closes the item, as it does every item**, so going back to a poll hides its bars until Show results
  is pressed again.
- **Known**: a vote already being saved at the moment of the reveal can still add one to a bar. Once the bars are
  up, a hidden option's count can be worked out from the total.
- **Rolling the app back past this leaves polls without bars.** An app from before 0023 has no Show results for a
  poll, so on this database its polls never show results. Checked 7 Dec by running the app from before slides against a
  database with 0021 to 0025: only its two tests of live poll bars failed.

## ADR-023: The projector shows where the Q&A is, "Question 2 of 5" (2026-12-07)

The owner asked for the projector's Q&A to show the room where it is, with a row of dots that follows Next and
Previous, in place of "3 more waiting". Migration 0024; the count was corrected in 0025.

- **`get_state` gives `shownTurn` and `asked`.** `shownTurn` is the on-screen question's place among those put up so
  far; `asked` is every question that has been up or still can be: not hidden, and either shown before or not yet
  answered. A question marked answered before it was ever shown never comes up, so it isn't counted (0025). With
  nothing on screen, no position is shown.
- **The host's phone counts the same way**, so the phone and the projector agree on "of 5".
- **Counted exactly up to 1,000 (0028, 2026-12-17).** 200 people with 5 questions each can't ask more. It had no limit,
  so anyone flooding a room with questions made every read of it slower, and the A11 test for the Q&A caught the whole
  table being read. Past 1,000 the projector says "1000+".

## ADR-024: An answer names its question, and Next and Back name their step (2026-12-16)

A phone can be several seconds behind the room, and any reply can be lost. Until now the server filed an answer
under whatever was open when it arrived, and moved one step for every Next it received. So a vote for "Prompts"
could be counted as "Tuesday" in the next poll, and two devices pressing Next together skipped a slide. Both were
reproduced before being fixed. Migration 0026.

- **The sender says what it was looking at, and the database refuses a mismatch.** An answer carries its activity's
  position; if the session is elsewhere it is refused as `moved` and stored nowhere. Next and Back carry the step
  they were pressed on, in the same `key` the Q&A's Next question already used (ADR-013), and a mismatch moves
  nothing. Rejected: guessing from the time an answer arrived, which can't tell a slow phone from a late person.
- **The person is told**, above whatever comes next, because the form they answered has gone: "The host moved on
  before your answer arrived, so it wasn't counted." If any try went unanswered, the phone says
  it *may* not have been, because the server may have stored that one.
- **Nothing given to one activity carries into the next.** An unconfirmed answer keeps its one-time id only for its
  own activity, so the same option on the next poll is a new vote. A poll option picked but not sent is cleared: it
  used to appear already picked, by position, on the next poll. A reply that lands after the room has moved is
  remembered for its own question. A half-typed word or question stays in the box, where the person can see it.
- **A saved answer is recognised before the room's limit, not before the address's.** Under load, 68 resends of
  answers already stored were refused and looked like failures (`docs/benchmarks/baseline-2026-12.md`). A resend
  stores nothing, so it no longer spends the room's 600 answers per 10 seconds. It still spends its address's 2,000,
  which is checked first, so resending one answer for ever stops there, and each resend costs the database about what
  a refusal did. Only the phone that sent an answer can match it; a made-up id goes on to the room's limit. Rejected: looking before both
  limits, which would have let one script repeat a saved answer without end.
- **Both values may be left out**, so the app and the open pages from before 0026 work on this database, without the
  protection. That is why the database changes first. The app from here on needs 0026: **undo the app before the
  database**. Undoing the database is dropping `submit_answer`, running 0025's two functions and grants
  again, and deleting 0026's row from `schema_migrations`, or the migration will never be applied again.
- **A refusal outlives its form.** Close, Show results, End and Freeze all take the form off the phone at its next
  refresh, and the refusal was written inside it, so the person could think they had voted. It is now said above the
  page too ("Answers closed before yours arrived, so it wasn't counted"), and stays until they answer again or the
  host goes past the next activity. An answer that never got a reply is mentioned the same way when its form closes.
  An upvote's refusal is still said only in the Q&A list, and goes with it: the button shows it wasn't pressed.
- **What Next or Previous did is said beside that button**, a step's or a Q&A question's. It used to sit under End
  session, far down the page. On a slide and a Q&A it is in the pinned bar, in the gap between the status and the
  buttons, or on a line under the buttons from 600px to 759px wide, on a very narrow phone, and beside a feedback
  form; the buttons never move for it. On other steps it is under the Step group's buttons. Every other button's
  message stays where it was: the bar has no gap for one beside a feedback form's two buttons and its warning.
- **Upvotes follow the same resend rule, from 0027.** They go through `vote_question`, which 0026 missed: 17 saved
  upvotes were refused in three runs of 2,000 phones (`docs/benchmarks/after-slides-and-votes-2026-12.md`). An upvote
  has no one-time id, so a resend is one that asks for what is already so: up when the vote is there, or back when it
  isn't. Either stores nothing, so it is answered ok before the room's limit and after the address's. The app works
  with or without 0027. Undoing it is running 0010's `vote_question` again and deleting 0027's row.
- **Not covered**: Open, Close and Show results still act on whatever step the session is on, so a second device that
  is behind can press one of those for the wrong step. Show results closes a feedback form for good.

## ADR-025: The projector asks for the room at an address of its own (2026-12-16)

In a room of 15 phones a slide took 2.5 s to show, and 78% of that was the
projector being handed old copies of the room (`docs/benchmarks/baseline-2026-12.md`). Vercel keeps several copies
per address, and `stale-while-revalidate` lets each one be served once more after it has gone out of date. The
smaller the room, the older they get.

- **The projector adds the current second to the address it asks** (`projectorStateUrl`). Nothing was saved there
  before that second, so it can't be handed anything older. The route ignores the value; only the CDN reads it.
- **Screens asking in the same second still share copies.** The big-screen page is public (ADR-019), so a hundred
  people opening it must not cost a hundred calls a second. In a simulation, 500 open screens sent the app 30
  requests a second, against 21.5 at the shared address and 500 with no saved copies.
- **It costs up to one call a second per room**, about 7% more app runs in a room of 30 (estimated).
- **It opens no new way to flood the app**: anyone could already add a made-up value to the address.
- **If the CDN ever ignored the value, the projector would be as slow as before**, not broken. Vercel's docs say the
  address is part of what a copy is kept under, and that only static files ignore the part after the `?`
  (https://vercel.com/docs/caching/cdn-cache/purge, read 16 Dec 2026). **Checked on
  a private preview the same day: it does keep a copy for each second.**
- **Phones keep the shared address**, and still hear of a new question about 4 s late (owner's decision, 15 Dec).
- Rejected: `no-store` for the projector, which loses the sharing; asking the host to sign in on the big screen, which
  ADR-019 decided against; checking more than once a second, which is for later if this still feels slow.
- **Another way, for later:** delete the room's copies at each press, with Vercel's cache tags. It would speed up
  phones too, at almost no cost, but works only on Vercel and needs testing there.

In the same simulation the projector heard of a press in 0.54 s, typically, instead of 2.36 s, and 1.0 s at worst
instead of 7.0 s. Receipt: `docs/benchmarks/projector-address.txt`, from `scripts/bench/projector-address.mjs`.
The full benchmark then measured 0.57 s instead of 2.45 s on the two test machines, with 3–10% more checks reaching
the app (`docs/benchmarks/after-slides-and-votes-2026-12.md`). On Vercel itself the gain was smaller: 0.66 s instead of
1.09 s, with no slide held up by an old copy, against 279 of 675 (same report).
