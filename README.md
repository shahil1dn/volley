# Volley

Slides, live word clouds, polls, feedback forms and Q&A for workshops, talks and society meetings. The
host starts a session, everyone joins by code or QR code and answers from their phone (no account, no
app), and the results show on the big screen.

- **Activities:** word cloud, multiple-choice poll, feedback form, anonymous Q&A with upvotes, and a
  thank-you slide to close on (with a QR code to your site, if you set one).
- **A whole talk in one room:** slides written as HTML sit between the activities, up to 150 steps under
  one room code. You or a coding agent write the talk as a folder of files, and one command uploads it
  ([`docs/RUNBOOK.md`](docs/RUNBOOK.md)).
- **Your phone is the remote:** scan a QR code on your laptop to get Next, Previous and your speaker
  notes, with no password typed on the phone. It controls that one session and nothing else.
- **Private by design:** participants give no name or email. All answers are deleted 24 hours after
  a session ends. Only hosts have accounts, and setup checks that public sign-up is switched off.
- **Cheap to run:** SvelteKit on Vercel (London) and Supabase, both on their free plans. A load test
  with 200 simulated phones stayed within the function-call budget the free plans allow (`docs/load-test-results.md`).
- **Measured:** in a controlled test with 15 phones, a slide reaches the projector 0.6 s after the host presses
  Next, down from 2.5 s ([the benchmark](docs/benchmarks/after-slides-and-votes-2026-12.md), with its limits).
- **Yours to brand:** the name, colours, logo and fonts live in one file, `src/lib/brand.ts`.
- **Open source, MIT licence** (see [`LICENSE`](LICENSE)). Design decisions and the reasons for them
  are in [`docs/DECISIONS.md`](docs/DECISIONS.md); what it does is in [`SPEC.md`](SPEC.md).

## Set up your own copy

You need a free [Supabase](https://supabase.com) project (choose *West EU (London)*) and a free
[Vercel](https://vercel.com) account. Two ways in:

**Deploy button** (creates the Vercel project and a Supabase store for you; you then finish the setup
with the commands below; the button has not been tried end to end yet, so if it misbehaves use the
agent route):

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fshahil1dn%2Fvolley&project-name=volley&repository-name=volley&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22supabase%22%2C%22productSlug%22%3A%22supabase%22%7D%5D)

**An AI coding agent:** give it this repository and tell it to follow [`AGENTS.md`](AGENTS.md). It is an
ordered list, and it hands you the steps only a person can do (creating accounts, accepting terms,
reading a password). A fresh agent has done this end to end from `AGENTS.md` alone
(`docs/trial-A15-record-2.md`).

The setup is two commands with no prompts, so a person or an agent can run them:

```bash
npm install
npm run doctor              # what is wrong, in plain English, with the exact fix for each
npm run setup               # does the fixes it can, safe to run again; ends by running doctor
npm run setup -- --first-admin-email you@example.com   # makes the first admin host
```

Both print only what is set or not (never a value). `npm run doctor -- --json` is the
same in JSON. Exit code 0 means ready, 1 means the agent can fix something (run the
command shown), 2 means a person has to do a step marked `HUMAN:` (a dashboard click,
a password). `.env.example` lists every setting and where it comes from; `npm run
setup -- --help` lists every flag. Setup never changes Vercel unless you pass
`--push-vercel-env` or `--vercel-protection`, and only for the project linked in `.vercel/`.

Two flags overwrite things, and each does one job: `--force` regenerates the generated secrets
(this signs every host out) and, with `--push-vercel-env`, replaces settings already on Vercel;
`--reset-first-admin` lets `--first-admin-email` act on an account
that already exists (new password, or admin for an existing host). Neither does the other's job.

Setup writes secrets only to files git ignores (every `.env*` name except `.env.example`);
to bring in another file's values, name it `.env.pulled.local` and pass `--from-env-file`.

To run locally with the Vercel store's settings instead: `vercel env pull .env.local --yes`,
then `npm run setup` (it copies the store's `NEXT_PUBLIC_…` names to the `PUBLIC_…` names
SvelteKit reads and makes `PARTICIPANT_SECRET`, `HOST_SESSION_SECRET` and `CRON_SECRET`),
then `npm run dev`.

## Hosts

Hosts sign in at `/`. The only way to make one (or reset their password):

```bash
npm run add-host someone@example.com
```

It prints a new password once; pass it to the host.

A signed-in host starts a session from the form at `/decks`, or uploads a whole talk with slides from their
laptop. On the control page, "Use my phone as the remote" shows the QR code that pairs a phone.

On Supabase's Pro plan, also turn on "Prevent use of leaked passwords" in the project's Auth settings
(free-plan projects cannot; ADR-015).

## Name, colours, logo and fonts

All of it lives in `src/lib/brand.ts`: the name (shown on every screen and in
tab titles), an accent, text and background colour, an optional logo file in
`static/`, optional pictures behind the projector and the thank-you slide, and
the body and heading fonts (system fonts by default; font files go in `static/`,
if the font's licence lets you keep them in your repository). They are built in,
so redeploy after changing them. `npm test` fails, naming the pair, if a colour
would make text unreadable (WCAG AA). A talk's slides take the same colours and
fonts.

## Database

Migrations live in `db/migrations/` and apply in filename order. Each is
recorded in `schema_migrations`, so re-running applies only new ones:

```bash
node --env-file=.env.local scripts/migrate.mjs
```

## Update a copy

**The database first, then the app.** The old app works on the new database, except that a poll's
bars don't show until the app is updated too. The new app does not work on the old database.

1. `git pull` (or merge this repository's `main` into your copy) and `npm install`.
2. `node --env-file=.env.local scripts/migrate.mjs`, with your live database's settings in `.env.local`. Do it
   when no session is running. Each file is applied whole or not at all, so if one fails, fix the cause and run
   it again.
3. `vercel deploy --prod`, or push if your project deploys from Git.

To go back, undo the app first. An app from before migration 0023 never shows a poll's results on an updated
database, so go back only as far as you must (ADR-022, ADR-024).

## Checks

```bash
npm test
npm run check
npm run build
npm run test:e2e   # browser test; first run: node_modules/.bin/playwright install chromium
```

One database test is known to fail on a database that holds little else: "A11: the Q&A list is read through its
index". With 5,000 questions in one room and none anywhere else, Postgres reads the whole table to count them
(ADR-023). A real room holds far fewer questions than that.

## Licence

MIT. The code is free to use, change and run for your own group. See [`LICENSE`](LICENSE).
The app ships no fonts: it uses each visitor's system fonts.
