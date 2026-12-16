# Volley after the slide and vote fixes, December 2026

The version the baseline measured ("before") against the one with both fixes ("after"), 16 December 2026. The fixes are
ADR-024 (votes) and ADR-025 (slides). As in the baseline, the app measured was a private, branded copy of this one; here
the two versions are the commit before ADR-024's and ADR-025's own, which also has migration 0027, written afterwards.

## Summary

- A slide now reaches the projector in **0.6 s instead of 2.5 s** in a room of 15 phones. The slowest of 675 took
  1.1 s; before, one in 20 took 5.2 s or more.
- An answer now reaches the projector in **0.5 s instead of 2.5 s**.
- The size of the room no longer matters: 0.5–0.6 s with 15, 50 and 200 phones.
- **A question still takes about 4 s to reach a phone.** The fix covers only the projector.
- **A room of 2,000 still has about a third of its answers refused**, by the limit Volley sets itself.
- Saved votes and questions are no longer refused when a phone sends them again. Saved upvotes
  still were; that was fixed afterwards (below).
- This is a controlled test on two cloud machines, not the live site. **On Vercel itself the slide fix works, but the
  gain is smaller: 0.7 s instead of 1.1 s**, and 1.1 s instead of 2.3 s for the slowest one in 20 (below).

![Before and after](after-slides-and-votes-2026-12/before-and-after.png)
![Every slide timed](after-slides-and-votes-2026-12/every-slide.png)

## Delays

All measured. Typical / one in 20 takes at least / worst, in milliseconds. Nothing timed failed to appear.

| | Before | After | Times measured, each version |
|---|---|---|---|
| Next pressed → slide on the projector, 15 phones | 2,454 / 5,163 / 7,553 | 569 / 1,007 / 1,090 | 675 |
| The same, 50 phones | 1,629 / 2,977 / 4,302 | 547 / 993 / 1,101 | 225 |
| The same, 200 phones | 1,209 / 2,102 / 2,676 | 592 / 1,014 / 1,080 | 225 |
| The same, no other phones | 1,367 / 7,899 / 8,617 | 429 / 995 / 1,003 | 24, too few to rely on |
| The same, 15 phones, if the host kept one saved copy | 1,374 / 2,104 / 2,463 | 587 / 996 / 1,152 | 225 |
| Send pressed → answer on the projector, 15 phones | 2,469 / 4,670 / 6,974 | 503 / 963 / 1,039 | 540 |
| Question opened → question on a phone, 15 phones | 3,856 / 8,211 / 12,458 | 4,048 / 8,095 / 10,162 | 540 |
| Send pressed → phone says "Sent", 15 phones | 16 / 29 / 101 | 17 / 40 / 106 | 540 |

- **The baseline estimated about 0.6 s for this fix, and that is what it gave.** Before, 2,016 ms of the average slide's
  2,574 ms was spent on out-of-date copies; after, none. What is left is mostly waiting for the projector's next
  check, which comes once a second.
- The question-to-phone difference is 5%, under the 10% that counts as real here.

### On Vercel itself

Measured the same day on a private preview, not the live site, with the old and new address side by side and 15 phones a
room. Receipt: `after-slides-and-votes-2026-12/on-vercel.txt`.

| | Before | After | Slides timed, each |
|---|---|---|---|
| Next pressed → slide on the projector | 1,089 / 2,299 / 4,019 | 659 / 1,116 / 1,961 | 675 |

- **Vercel keeps a copy for each second**, as ADR-025 needs: 279 of 675 slides were held up by an old copy before, none
  after.
- **The old address did better here than in the controlled test**, which put 22 separate saved copies in front of the
  app. Here every phone was one Mac on one connection, which may have met fewer of them. A real room's phones are on
  several networks; which figure is nearer to it isn't known.
- "Sent" is about 0.01 s slower for the slowest one in 20, in all three runs. The cause was not looked into; nobody
  could notice it.

## A room of 2,000

Three four-minute runs of each version, added together. Measured.

| | Before | After |
|---|---|---|
| Answers tried | 35,907 | 35,864 |
| Refused after three tries | 34.2% (36.6 / 34.6 / 31.4 by run) | 31.6% (31.0 / 31.1 / 32.7) |
| Saved, but the phone was told no | 67 | 19 |
| … words / votes / questions / upvotes | 24 / 8 / 10 / 25 | 2 / 0 / 0 / 17 |
| App's use of one processor core | 11% | 11% |

- **The refusals are not really better.** The gap is under 10%, and the runs overlap.
- **The vote fix does not cover upvotes.** They go through a separate database function, `vote_question`, which still
  counts a resend against the room's limit before looking at whether the vote is already there. Pressing again is
  harmless, because an upvote is set rather than added. **Fixed the same day in migration 0027**, proven by
  `tests/db-qna.test.ts`; the crowd has not been run again since.
- The two words are probably the limit for one internet address, which still comes first (ADR-024); all 2,000 phones
  shared one address. The test can't confirm that.

## What it costs

| Checks of the room that reach the app, a second | Before | After |
|---|---|---|
| 15 phones | 13.5 | 14.8 |
| 50 phones | 27.1 | 29.9 |
| 200 phones | 48.0 | 49.5 |

Measured over the slide runs: between one and three more a second, or 3–10%.

## How it was measured

The same two Azure machine types, stand-ins and scripts as the baseline (`baseline-2026-12.md`, "How it was measured").
The versions took turns on the same machines over two and a half hours, and whichever went first in one round went second in
the next. Each version's three runs are pooled.

- **One thing was not identical to real use:** the 2,000 simulated phones come with a simulated projector, which used
  the new address against both versions. That is about one extra request a second for the old one.
- Good and poor Wi-Fi, rooms of 200 to 1,000 answering, and the cost of each action were not repeated.
- The machines were deleted afterwards. They cost about $1.05 (estimated from list prices; the bill was not read).

```
scripts/bench/azure.sh up
scripts/bench/prepare.sh <commit before> old && scripts/bench/prepare.sh <commit after> new
bash scripts/bench/compare.sh old new          # on the phones machine
node scripts/bench/compare-report.ts <results> docs/benchmarks/after-slides-and-votes-2026-12
```

Receipts, in `after-slides-and-votes-2026-12/`: `figures.txt`, `figures.json`, `delays.csv` (every time measured),
`run-log.txt`.
