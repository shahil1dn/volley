# Volley baseline benchmark, December 2026

Volley as it stood in early December 2026, measured before the vote and slide fixes (ADR-024, ADR-025). Tests run
15–16 December 2026. Nothing in the app was changed.

The app measured was a private, branded copy of this one: the same code, with its own fonts, pictures and a talk of 86
steps, none of which are in this repository.

What the first two fixes did to these figures: `after-slides-and-votes-2026-12.md`.

## Summary

- Pressing Next takes **2.5 s** to show the slide in a room of 15 phones. One press in 20 takes 5 s or more.
- **Out-of-date saved copies cause 78% of that wait.** To stay cheap, the web host answers most checks from
  saved copies, and some of those are a few seconds old. Volley's own code and database add about 0.02 s.
- Small rooms are slower than big ones (2.5 s with 15 phones, 1.3 s with 200), because more phones checking
  keeps the copies fresher.
- Saving an answer is quick: the phone says "Sent" in **0.016 s**. Showing it on the projector takes 2.4 s, and
  a newly opened question takes 3.8 s to reach a phone, for the same reason as the slides.
- Nothing was refused at 200 or 500 phones. At 1,000 phones **4%** of answers were refused, and at 2,000 **34%**,
  by a limit Volley sets itself. The app was using about 11% of one processor core at the time.
- The free hosting plan covers roughly **700 people for an hour each month** (estimated). Constant checking for
  updates uses it up, not storage or processing.
- All of this is a controlled test on two cloud machines, not the live site. A stand-in plays the web host's saved
  copies, set to match the host's real logs.

![How long people wait](baseline-2026-12/headline.png)

| | Typical | 1 in 20 takes at least | Worst | |
|---|---|---|---|---|
| Next pressed → slide on the projector, 15 phones | 2.5 s | 5.0 s | 7.1 s | measured, 675 presses |
| The same, 200 phones | 1.3 s | 2.1 s | 3.0 s | measured, 225 |
| Send pressed → answer on the projector, 15 phones | 2.4 s | 4.6 s | 6.8 s | measured, 540 |
| Question opened → question on a phone, 15 phones | 3.8 s | 7.8 s | 12.9 s | measured, 540 |
| Send pressed → phone says "Sent", 15 phones | 0.016 s | 0.026 s | 0.098 s | measured, 540 |
| Answers refused at 500 / 1,000 / 2,000 phones | 0% / 4% / 34% | | | measured, three runs each |
| First visit on a phone | 120 KB | | | measured |
| People for an hour each, per month, on the free plan | about 700 | | | **estimated** |

### The three biggest findings

1. **The wait is for old copies, not for slow code.** Making the code faster would not be noticed. Letting the
   projector skip the saved copies would remove about 2.0 of the 2.6 s average, leaving about 0.6 s (estimated).
2. **The first thing to break as a room grows is Volley's own limit** of 60 answers a second, somewhere between 500
   and 1,000 phones. The database took about 400 a second in one room, so the limit has room to rise. How far needs
   its own test: with 30 arriving at the same instant the database managed only about 160.
3. **Checking every few seconds is what would cost money.** It is about 98% of the web requests a phone makes.

![Where a slide's delay goes](baseline-2026-12/where-the-delay-goes.png)
![Answers refused as the crowd grows](baseline-2026-12/crowd-size.png)

## How it was measured, and what to trust

Two Azure machines in Belgium, used for nothing else: one ran Volley, its database and its stand-ins (4 cores,
16 GB); the other only played the phones, projector and host (2 cores). Both had the same processor model (Xeon
8370C), about 1.5 ms apart. Node 24.24.0, Postgres 17.12. Every run started with a fresh server and database.
Delays were timed in a real browser, on one machine's clock. No wait is missing from the figures: every slide,
answer and question that was timed did appear.

**What stood in for the real thing**

| Real | Stand-in |
|---|---|
| Vercel's saved copies (its CDN cache) | `cache.mjs`: 22 separate copies, each following the app's own "fresh for 1 second" rule |
| Vercel's servers | One copy of the app's real Vercel build, on a plain Node server |
| Supabase's sign-in | `auth-stand-in.mjs`, one test account. Only the host signs in |
| Supabase's database | Postgres with default settings, the real `pg_cron`, all 25 migrations. Roles and `auth.users` added by hand |
| Supabase's connection pooler | None: the app connects straight to the database |
| Supabase's certificate | Another certificate, still checked. The only source file changed, and only in the machine's copy |

**Why 22 copies.** In Vercel's logs for three real 200-phone tests, 20.6%, 24.5% and 29% of replies were out of date
(`docs/load-test-results.md`). The stand-in gives 20.5%, 24.1% and 29.0% with 18, 22 and 28 copies. How many
copies Vercel really keeps is not published, so 22 is a fit, not a fact.

**What this can't show**
- The internet between the room and London, or the app and database waking from idle. Wi-Fi was simulated.
- How Vercel behaves in a room of 15. The logs used for the fit are all from 200 phones, so the small-room figure
  relies on the stand-in behaving the same way there.
- Anything on the live site. A later claim from these numbers is "X% faster in a controlled test".

**How much two runs of the same code differ.** I set a rule beforehand: three identical runs should agree within 10%.
They **missed it**: the typical slide delay was 2,588, 2,440 and 2,343 ms, a gap of 10.5%. Delays come in whole-second
steps, so one run of 225 is too few.

The fix is more presses. Two hours later the whole test was repeated on the same machines, with Volley and the test
tools loaded again from scratch:

| Three runs pooled, 675 presses | Typical | Average | 1 in 20 takes at least | Worst |
|---|---|---|---|---|
| First set (used in this report) | 2,476 | 2,606 | 5,002 | 7,097 |
| Repeat | 2,455 | 2,556 | 4,682 | 7,971 |
| Difference | 0.9% | 1.9% | 6.4% | |

**The rule for later comparisons:** pool three runs of each version, take turns on the same machines, and count only a
difference above 10%.

## A. Controlled tests

### Slide delay, step by step

Average milliseconds. Receipt: `figures.txt`; every single press is in `delays.csv`, and the repeat's in
`delays-repeat.csv`.

| Room | Host's press | Wait for next check | Old copies | Asking for the room | Fetching the slide | Drawing | Average |
|---|---|---|---|---|---|---|---|
| 15 phones | 8 | 507 | **2,022** | 5 | 8 | 55 | 2,606 |
| 50 phones | 8 | 525 | 1,013 | 5 | 7 | 51 | 1,608 |
| 200 phones | 7 | 529 | 671 | 4 | 8 | 53 | 1,273 |
| 15 phones, one saved copy instead of 22 | 8 | 493 | 782 | 5 | 8 | 47 | 1,344 |
| 15 phones, good Wi-Fi (20 ms ± 10) | 31 | 501 | 2,031 | 25 | 28 | 99 | 2,716 |
| 15 phones, poor Wi-Fi (150 ms ± 50, 2% lost) | 198 | 499 | 1,916 | 171 | 169 | 501 | 3,454 |

- A typical figure and an average differ slightly: 2,476 and 2,606 ms for 15 phones.
- Only the 15-phone row has three runs behind it. The others have one run of 225 presses each.
- With no other phones at all, 24 presses gave 1.4 s typical and 5.1 s for the slowest. Too few to rely on.

### Crowds

Three four-minute runs at each size, one room: a word cloud, a poll, then Q&A with upvotes. People answer within
about 50 seconds of each opening and press Send up to three times if refused. Receipt: `figures.txt`.

| Phones | Answers tried | Refused | Answer request, typical / 95% / worst | App's use of one core | Memory |
|---|---|---|---|---|---|
| 200 | 3,556 | 0 | 6 / 9 / 180 ms | 3.3% | 191 MB |
| 500 | 8,927 | 0 | 6 / 10 / 70 ms | 4.5% | 224 MB |
| 1,000 | 18,034 | 721 (4.0%) | 5 / 15 / 138 ms | 6.3% | 240 MB |
| 2,000 | 35,916 | 12,162 (33.9%) | 4 / 338 / 2,135 ms | 11.2% | 300 MB |

- **What broke first: the limit of 600 answers per 10 seconds per room.** All the phones also shared one internet
  address, which has its own limit of 2,000 per 10 seconds. At 2,000 phones that one may have refused some too; the
  test can't tell them apart.
- At 60 a second, 2,000 people need at least 33 seconds to cast one vote each, whatever the servers can do.
- **Some people were told no when their answer had been saved:** 10 at 1,000 phones and 58 at 2,000, over three
  runs. The test loses 1% of replies on purpose; the resend then counts against the limit and is refused.
- At 2,000 phones the slowest requests waited for one of the app's three database connections, not for the database.
  One answer request out of 76,971 failed with a 502.

### What one action costs

Middle of three runs of 300, one at a time. Milliseconds. Receipt: `figures.txt`.

| Action | App processor | Whole request | Database | Rows read / written | Reply |
|---|---|---|---|---|---|
| Phone checks the room: slide | 0.68 | 2.07 | 1.49 | 7 / 0 | 343 B |
| … poll | 0.93 | 1.81 | 1.21 | 9 / 0 | 383 B |
| … word cloud, 120 words | 1.05 | 2.09 | 1.37 | 124 / 0 | 1.6 KB |
| … Q&A, 60 questions | 0.85 | 1.89 | 1.31 | 164 / 0 | 2.8 KB |
| Answer: poll vote | 1.42 | 3.72 | 0.63 | 13 / 6 | 24 B |
| Answer: a new word | 1.43 | 3.97 | 0.81 | 11 / 6 | 24 B |
| Answer: a word already there | 1.47 | 4.09 | 1.02 | 9 / 6 | 24 B |
| Answer: a question | 1.27 | 3.72 | 0.69 | 18 / 6 | 24 B |
| Upvote a question | 1.40 | 3.50 | 0.48 | 12 / 5 | 38 B |
| Host presses Next or Back | 1.16 | 2.93 | 0.33 | 97 / 1 | 29 B |
| Projector fetches a slide | 0.97 | 0.84 | 0.27 | 5 / 0 | 10.7 KB |
| Control page refresh, 86-step talk | 1.04 | 1.94 | 1.10 | 94 / 0 | 0.9 KB |
| Phone opens the room page | 0.83 | 0.47 | none | none | 2.5 KB |
| Phone joins | 0.58 | 0.33 | none | none | 15 B |
| Projector opens its page | 2.07 | 1.24 | none | none | 6.2 KB |

App processor time can exceed the whole request because it counts every core, including work after the reply.

### Which functions cost the most, and why

- **`get_state`, the check every phone makes, spends about five-sixths of its time on preparation.** Postgres works
  out from scratch how to run the same query on every call. A temporary copy that keeps the plan gave identical
  replies in 0.26 ms instead of 1.56 (a slide), and 0.50 instead of 1.85 (a finished Q&A). The copy was made and
  dropped on the throwaway database. Receipt: `state-planning.txt`, `state-explain.txt`.
- It matters for capacity, not for waiting: 1.3 ms of a 2,500 ms delay.
- **No function in Volley's own code stands out.** With 1,000 phones, 67% of the app's processor time was Node itself
  handling web traffic, and Volley and SvelteKit together were 11%. Receipt: `profile-1000.txt`.
- `EXPLAIN` was run for `get_state` only. For the others, database time and rows come from Postgres's own counters.

### Answers a second the database can take

Straight into `submit_answer`, no app in between, Volley's own limits lifted for the one-room cases. Middle of three
15-second tries; every answer was checked as stored. Receipt: `ceiling.csv`.

| Arriving at the same instant | 1 | 3 | 10 | 30 |
|---|---|---|---|---|
| 200 rooms | 393 | 769 | 2,094 | 3,178 |
| One room, votes spread over five options | 379 | 408 | 239 | 158 |
| One room, everyone picks the same option | 177 | 394 | 290 | 159 |
| One room, everyone sends the same word | 335 | 344 | 242 | 152 |

- **One room has a ceiling because its answers are saved one after another.** Picking the same option is no worse than
  spreading votes.
- The 177 is unexplained: its three tries were 177, 176 and 320.
- Supabase's free database is a much smaller machine, so these are not its figures.

### Size and build

| | | Command |
|---|---|---|
| Phone's first visit | 120 KB, 21 requests (54 KB code, 37 KB fonts) | `first-load.ts` |
| Projector's first visit, with that talk's pictures and fonts | 1.29 MB, 34 requests (1.11 MB pictures and other) | `first-load.ts` |
| Full build, on a Mac | about 2.0 s; 3.6 s the first time | `npx vite build`, five times |
| Type check, on the Mac | 2.2–2.5 s, no errors | `npx svelte-check --tsconfig ./tsconfig.json`, three times |
| App start | 37–39 ms | importing the built function, five times |

## B. Real hosting: left out

The plan was to repeat the 200-phone test on a Vercel preview, then bigger crowds and slide delays there. That was left
out: both versions can be compared fairly on the two machines, and Vercel and Supabase both restrict load testing
without permission. The earlier real results are in `docs/load-test-results.md`.

## C. Cost (estimated)

From `projection.ts`, using the measured figures above. **Every number in this table is an estimate.** It assumes
rooms of 30, phones open for the whole hour, six answers each, and one projector and one control page per room.

| | One person, one hour | 1,000 people | 10,000 people | Free each month | People before it runs out |
|---|---|---|---|---|---|
| **Web requests (Vercel)** | 1,400 | 1.41 million | 14.1 million | 1 million | **700** |
| **App runs (Vercel)** | 950 | 0.95 million | 9.5 million | 1 million | **1,040** |
| App processor (Vercel) | 0.9 s | 0.25 h | 2.5 h | 4 h | 16,000 |
| Sent to visitors (Vercel) | 0.8 MB | 0.8 GB | 7.8 GB | 100 GB | 128,000 |
| Database to app (Supabase) | 0.7 MB | 0.7 GB | 7.3 GB | 5 GB | 6,800 |
| Database size (Supabase) | 25 KB | 25 MB | 245 MB | 500 MB | 20,000 |

- The number of app runs comes from a formula. Against the measured 4.72, 9.82 and 16.51 a second for 15, 50 and 200
  phones, it gives 4.71, 9.80 and 16.60.
- Big rooms share copies better. In rooms of 200, app runs fall to about 320 a person; web requests stay near 1,300.
- On Vercel's free plan, going over means waiting 30 days. Company use would need a paid plan whatever the numbers,
  if its terms limit the free plan to personal use; that was not confirmed here.
- The real accounts were not read: `vercel usage` returned a 404.

Free limits read on 16 December 2026: [Vercel Hobby](https://vercel.com/docs/plans/hobby),
[Supabase](https://supabase.com/pricing).

## How to re-run this

Set up once, then one command per benchmark. Deletes nothing outside its own machines. The slide tests upload
`talks/template` unless `BENCH_TALK` names another talk folder; it is much shorter than the talk measured here, so it
gives fewer presses a run.

```bash
az login                                                  # choose your own subscription, never an employer's or university's
export AZ_SUBSCRIPTION=<your subscription id>
scripts/bench/azure.sh up                                 # two machines; they switch off at 03:00 UTC
scripts/bench/prepare.sh <commit> baseline                # the version to start from
scripts/bench/prepare.sh <new commit> <label>             # the version to compare with it
ssh -F ~/.volley/bench/ssh_config volley-bench-phones     # the commands below run there, in ~/volley
```

| Benchmark | Command |
|---|---|
| Everything, about three hours | `nohup bash scripts/bench/run-all.sh baseline > ~/run.log &` |
| Slide delay, 15 phones, three runs | `bash scripts/bench/run-all.sh baseline same` |
| Slide delay with 0, 50 and 200 phones, and one saved copy | `… baseline slides` |
| Slide delay on good and poor Wi-Fi | `… baseline wifi` |
| Answer to projector, and "Sent" on the phone | `… baseline answers` |
| Opened question to phone | `… baseline open` |
| Crowds of 200 to 2,000 | `… baseline crowd` |
| Cost of one action | `… baseline cost` |
| Answers a second the database takes | `… baseline ceiling` |
| First visit | `node scripts/bench/first-load.ts <room code>` |
| Preparation time in `get_state` | on the server: `bash ~/bench/state-planning.sh` |
| Whose code uses the processor | on the server: `PROFILE=1 bash ~/bench/deploy.sh run baseline`, a crowd, then `node ~/bench/profile.mjs <file>` |

Then, on your own computer, copy `~/results/<label>` from the phones machine and run:

```bash
node scripts/bench/report.ts <results folder> <folder for figures and pictures>
node scripts/bench/projection.ts <that folder>/figures.json
scripts/bench/azure.sh down
```

For a fair comparison, run one version, then the other, then repeat, rather than all of one first.

The machines ran for 4 hours 15 minutes and cost about $1.70 (estimated from Azure's list prices: $0.37 an hour for
both, plus disks and addresses). They were deleted on 16 December 2026.

The receipts are in `docs/benchmarks/baseline-2026-12/`; `run-log.txt` shows when each test ran and that it ended
cleanly. The raw results (10 MB) are not published.

## Spotted, not acted on

These came out of the measurements:

1. People can be told their answer was refused when it was saved (68 times over six runs, with lost replies simulated).
2. Volley's limit refuses answers long before the servers are busy.
3. `get_state` is prepared afresh on every call.
4. An upvote and a host action can block each other until the database cancels one. Seen once, in a trial with 2,000
   phones squeezed into one minute; not seen in the full run.
5. On poor Wi-Fi, drawing a slide takes 0.50 s instead of 0.05 s.
6. Each press of Next reads about 97 rows in the 86-step talk, so longer talks probably cost more.
7. Each session keeps its own copy of the talk, about 0.65 MB, and nothing deletes it.

## What comes next (agreed 15 December 2026)

The first was built on 16 December, after these measurements (ADR-025), and measured again:
`after-slides-and-votes-2026-12.md`.

1. **First: the projector skips the saved copies** and asks Volley directly. The big-screen page is public, so extra
   viewers of it must not each cost a database call.
2. **Maybe: the projector also checks more often** than once a second, only if slides still feel slow after 1.
3. **Later possibility, not planned: Volley tells the projector** the moment the host presses Next, over a live
   connection. Nearly instant, but a much bigger change, and it still needs today's checking as a backup.

Phones stay as they are: people look at the projector first, so a few seconds goes unnoticed. A live connection could
later reach phones too, for the host's presses only. Supabase's limits for that, read 15 December 2026
(https://supabase.com/docs/guides/realtime/limits):

| | Free | Pro |
|---|---|---|
| Devices connected at once, across every room | 200 | 10,000 |
| Messages a second, averaged over a minute; one update to 100 phones counts as 100 | 100 | 2,500 |
