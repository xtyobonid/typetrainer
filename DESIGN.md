# Design notes: adaptive typing trainer

This document covers the research behind the trainer, the decisions it is built on, and how it checks
whether its training actually works. Each claim is labelled with how well it is supported:

- **[E] Established.** Replicated empirical findings.
- **[T] Typing-specific.** Findings from typing studies, not always replicated.
- **[X] Extrapolated.** Findings from other motor or verbal skills, applied to typing.
- **[H] Hypothesis.** Plausible but untested. Where possible the app measures these.

## 1. Build vs. extend Monkeytype

Monkeytype is licensed GPL-3.0. Its repository is a large monorepo (frontend, backend, Firebase
auth, leaderboards). Its test page is built around fixed modes chosen by the user, and its content
comes from static word lists. To make it adaptive we would have to rework the content pipeline,
telemetry, and storage, and then keep merging upstream changes into a heavily modified fork.

**Decision:** I built a small standalone app (vanilla TypeScript and Vite, no framework) that copies
Monkeytype's *interaction design*: monospace word flow, smooth caret, inline error colouring,
extra letters, backspacing into a wrong previous word, ctrl+backspace, a three-line scrolling
view, and the serika-dark palette. **No Monkeytype source code is copied**, so the code is not bound
by the GPL and you can choose any license. The font is Roboto Mono (Apache-2.0). Data sources:

| Data | Source | License |
|---|---|---|
| 50k vocabulary + Zipf frequencies | `wordfreq` (Speer et al.) | data CC BY-SA 4.0 |
| Dictionary filter (build time only, not shipped) | SCOWL-derived Hunspell en_US | permissive (SCOWL) |
| Prose corpus | English Wikipedia extracts | CC BY-SA 4.0 |

If you redistribute the app, keep the attribution for `public/data/*`. The CC BY-SA share-alike
terms apply to those data files only, not to the code.

## 2. What the research says, and what follows from it

### Typing itself
- **[T] Skilled typing is hierarchical.** An outer loop retrieves words and an inner loop runs the
  keystrokes. Skilled typists mostly hand the inner loop whole words or chunks, and they often can't
  report which finger typed which key (Logan & Crump, 2011, "hierarchical control"). The **word** is
  the main unit of automaticity, with letter and bigram fluency underneath it.
- **[T] Keystroke timing follows the typist's experience with language statistics.** Inter-keystroke
  intervals (IKIs) are shorter for frequent letters and bigrams, and for real words compared with
  non-words (Salthouse, 1986; Behmer & Crump, 2017; Yamaguchi & Logan, 2014). Fluency is learned
  from exposure to those statistics.
- **[T] Large-scale observation** (Dhakal et al., 2018, 136M keystrokes): fast typists make fewer
  errors, overlap keypresses (rollover), and keep their IKIs more consistent. Error correction is
  very costly for throughput.
- **[T] Your hesitation on unfamiliar words fits the model.** A word with no stored chunk falls back
  to sub-word or letter-level control, plus spelling retrieval. The fix is (a) fluency on the
  sub-word sequences those words contain, and (b) wide exposure to many different mid- and
  low-frequency words.

### Learning
- **[E] Power law of practice** (Newell & Rosenbloom, 1981). Gains shrink as practice accumulates.
  At 107 WPM, expect slow progress and long apparent plateaus. Most of the "plateau" is noise in the
  measurement. **Implication:** ranking weaknesses by raw frequency is a mistake. "the" already gets
  huge natural practice, so extra reps there buy almost nothing (see `freqExponent`).
- **[E] Spacing / distributed practice** helps retention (Cepeda et al., 2006, verbal learning). For
  motor skills it is generally beneficial but less consistent (Lee & Genovese, 1988).
  **Implication:** daily short sessions are good as they are. Within the app, weak words come back
  on expanding intervals rather than being drilled in blocks.
- **[X] Contextual interference.** Interleaved or random practice hurts performance during practice
  but improves retention and transfer (Shea & Morgan, 1979). Reviews (Magill & Hall, 1990; Brady,
  2004) find the effect weaker and less consistent in applied, complex skills. **Implication:**
  targeted items are interleaved with natural words, never blocked as "type `th` 20 times".
- **[X] Variability of practice / schema theory** (Schmidt, 1975). Practising a pattern in varied
  contexts supports generalisation. **Implication:** a weak n-gram is practised through *many
  different words* that contain it, with a preference for words you have typed least. Repeating
  the same drill word would train that word, not the sequence. Per instance theory (Logan, 1988), it
  would build word-specific memories that don't transfer.
- **[X] Part vs. whole practice** (Naylor & Briggs, 1963; Wightman & Lintern, 1985). Tightly
  integrated skills are better trained whole. Typing within words is tightly integrated.
  **Implication:** isolated n-gram drills are left out. Sequences are always trained inside real
  words, and punctuation, capitals and symbols inside real prose and code. This answers your
  question about capitals and punctuation: train them **in context** (prose and code rounds)
  rather than adding random punctuation to word lists.
- **[X] Challenge point** (Guadagnoli & Lee, 2004). Learning is best at an intermediate difficulty
  matched to the learner. **Implication:** each round mixes natural, targeted, review and exploration
  words rather than going all-weakness, so rounds stay fluent rather than frustrating.
- **[E, but modest] Deliberate practice** predicts expertise, but explains less variance than first
  claimed (Macnamara et al., 2014). Targeted practice is reasonable. It is not magic.
- **[E] Specificity of practice / near transfer.** Transfer is mostly near. **Implication:** practise
  what you actually type: prose, chat and code. This is why prose and code rounds exist and why
  benchmarks use natural text.

### Existing trainers
- **Keybr:** introduces letters gradually and uses Markov-generated pseudo-words with per-key speed
  targets. Excellent for learning touch typing, but tuned for beginners. Pseudo-words are a poor
  fit at your level because real-word chunking matters ([T]).
- **Monkeytype:** no adaptation. The "weakspot" funbox biases word choice toward weak characters
  (character level only, no persistence across tests, no evaluation).
- **ngram-type and similar:** blocked bigram/trigram drills. The opposite of what the
  contextual-interference and part/whole findings suggest at a high skill level ([X]).
- **TypingClub / typing.com:** fixed curricula.
- None of them measure **transfer** on held-out material, and none run experiments. That is the gap
  this app fills.

### Challenges to the original brief
1. **"Maximise improvement" has to be measured on material the algorithm can't optimise.** Practice
   WPM is biased by content selection, because it rises when the algorithm serves easier text. Only
   the held-out benchmarks count.
2. **With one user, comparing strategies has very low statistical power** (§5). For one person, most
   "AI vs. algorithm" comparisons will not reach a conclusion in any reasonable time. The app
   therefore uses a design that does work within one person: randomising at the level of individual
   *items*.
3. **AI is not where most of the value is** (§6). Sound measurement and a cost-aware weakness model
   matter more.
4. **Hesitation is an outcome in its own right.** WPM can stay flat while pauses longer than 500 ms
   on unfamiliar words disappear, and for real-world typing that is arguably the outcome you care
   about most. Benchmarks track it.

## 3. How the trainer adapts

```
keystrokes ──► engine (pure state machine) ──► raw log (IndexedDB, immutable)
                                                   │ replay (deterministic)
                                                   ▼
                    analysis: clean IKIs with 2-char context, first-attempt errors,
                    word timing, word-initiation latency, hesitations
                                                   ▼
                    learner model (rebuildable from the log at any time)
                      chars / bigrams / trigrams: EWMA log-IKI, first-try error rate
                      words: speed, errors, initiation latency, spaced-review schedule
                                                   ▼
                    weakness ranking (cost model) ──► generator ──► next round
                                  ▲
                    versioned policy (bounded parameters)
```

**Cost model.** For each sequence `g`, with Bayesian shrinkage toward the typist's own baseline:

```
deficit(g)  = max(0, IKI(g) - baseline·(1+noiseMargin)) + max(0, err(g) - err_global)·errorPenaltyMs
priority(g) = freq(g)^freqExponent · deficit(g) + exploration bonus (decays with sample count)
```

- `freq` is the natural-language frequency of the sequence: Zipf-weighted vocabulary, plus
  punctuation and symbol n-grams from the prose and code corpus.
- The baseline for a trigram is its own final bigram, so a trigram only ranks high when it is a
  problem *in that specific context*.
- `freqExponent < 1` encodes the power-law argument above [H, tunable].

**Rounds.** Rounds are about 30 words and flow continuously. The next round appears the moment the
last one ends, with no results screen. Round types and their default shares:

| Round type | Share | Content |
|---|---|---|
| Words | 50% | 35% natural (p ∝ 10^(0.6·zipf) — flatter than real text, so mid-frequency words appear more often), 35% targeted (varied words containing 3 chosen weak sequences), 15% spaced review (words that were slow or wrong, intervals 10 min → ×3), 15% exploration (never-typed, less common words) |
| Prose | 35% | Wikipedia sentences, chosen to contain current weaknesses |
| Code | 15% | Synthetic statements in several languages with real-word identifiers, templates weighted toward weak symbol sequences |

## 4. Measurement

- **Held-out vocabulary.** About 10% of words below rank 300 are chosen by hash and **never
  appear in practice word rounds**. They can still occur naturally inside prose: there is no way to
  remove them from real sentences, and real-world typing includes them too.
- **Held-out prose.** About 20% of source articles, chosen by hash, are never used for practice.
- **Daily benchmarks.** These run automatically after 2 warm-up rounds, standardising time-of-
  session effects:
  - **(a)** 40 held-out words, sampled flatter than real text, so it is effectively an
    "unfamiliar vocabulary" test.
  - **(b)** About 260 characters of held-out prose.

  Both are seeded by date and fixed by a versioned definition (`ASSESSMENT.version`), independent
  of the training policy. A benchmark looks like any other round. Each one records:
  - WPM and accuracy
  - pauses longer than 500 ms per 100 words
  - median and 90th-percentile IKI
- **Unfamiliar-word penalty.** Every practice round compares speed on clean words typed for the
  first time with speed on words seen before. It is a continuous transfer signal. Caveat: novel
  words are also rarer and longer. That confound stays roughly constant while the policy is fixed,
  so the *trend* is what to read.
- **Integrity.** The raw keystroke log is the single source of truth. The model is a cache with a
  version number; it rebuilds automatically after a crash or a model change, and you can rebuild it
  manually. Writes are serialised. The app requests persistent storage. You can export all data and
  restore it in a single transaction.

## 5. Experiments within one person

Assume benchmark noise of about σ = 3–4 WPM per day, and a realistic difference between strategies
of about 1 WPM a month at your level. An ABAB policy crossover would then need **hundreds of days
per arm**, and skill carries over between arms anyway. Comparing whole strategies for a single user
can only detect large effects (≥ 3 WPM needs roughly a month per arm).

**What does work is item-level randomisation.** A fixed, hash-chosen 20% of sequences
(`controlFraction`) are *never targeted*; they only appear naturally. Each week the coach report
compares how much last week's weak sequences improved in the targeted arm against the control arm.
Both arms regress to the mean equally, so the difference between them estimates what targeting
itself does. Each week provides dozens of items, which gives far more statistical power than
comparing days.

Comparing whole policies, including AI-proposed against purely algorithmic ones, really needs many
users randomised by person. The data format is designed for that (policy ID on every round), but
it is outside what one user can test.

## 6. Does AI coaching add value?

| Possible role | Verdict |
|---|---|
| Real-time adaptation | **No.** The algorithm is faster, deterministic and free. |
| Tuning parameters from weekly reports | **Marginal.** With this noise level an LLM has no more evidence than a bandit, and it tends to over-read short trends. Its proposals are allowed only as *bounded, versioned* policies, and judged by the experiments above. |
| Generating natural text that contains target sequences, in your registers (chat, email, your programming languages) | **Real value.** This is hard to do algorithmically, can be cached, and can be generated offline in batches, so it adds no latency while typing. Top candidate for the next AI feature. |
| Qualitative diagnosis (patterns a fixed model misses, e.g. errors clustered after shift or with one hand) and explanations | **Some value.** Cheap at one call per week. |
| A methodology that evolves itself | Only as a proposer feeding the experiment framework. It cannot be the judge of its own changes. |

**Today:** progress → *copy coach report* produces a self-contained prompt with your data, the
parameter bounds, and a request for a JSON policy. Paste it into any LLM, then paste the reply into
the policy editor. It is validated, clamped, versioned, tagged `ai`, and can be reverted with one
click. There is no API key, no cost, and no coupling. A direct API integration is a small next step
once this has proven useful.

## 7. Feedback and the sense of progress (v0.2)

Motivation matters for a tool you are meant to open every day. How feedback is delivered also
affects how well you learn, so this feature is designed around the research below.

- **[E] Goal clarity and feedback sustain effort** (Locke & Latham's goal-setting research).
  Knowing *what* you are working on and *that* it is moving is motivating in its own right.
- **[E] Too much feedback becomes a crutch** in motor learning. This is the guidance hypothesis
  (Salmoni, Schmidt & Walter, 1984); summary feedback that fades over time tends to produce better
  retention than constant feedback.
  - **Implication:** the trainer gives one quiet caption per round, plus a card only every ~6
    rounds, after benchmarks, or at milestones. Feedback always appears *between* rounds, and it
    dims once you start typing.
- **[X] Attention on the text, not the fingers.** An external focus tends to beat an internal one
  (Wulf, 2013).
  - **Implication:** the trainer marks *sequences in the text* rather than giving finger
    instructions.
- **[X] Autonomy and positive expectancies** (the OPTIMAL theory: Wulf & Lewthwaite, 2016;
  moderate evidence with some replication concerns). Real improvements are worth showing. Fake
  ones are not.
  - **Implication:** every "you improved" claim needs a frozen baseline or a daily snapshot, at
    least 20–60 samples, and a change of 15% or more. That threshold sits above the noise in the
    smoothed estimates (about ±6–9%). Benchmark results are framed against your own day-to-day
    spread.

What you see:

| Where | What it shows |
|---|---|
| Round caption | The focus sequences, the number of review words and new words, or what a prose or code passage was chosen for |
| In the text | Dotted marks under the focus sequences |
| Between rounds, occasionally | One card at a time: benchmark read-out, progress since you started or this week, sequences that are no longer weak spots, words recovered or graduated from review, what's next and why, milestones, and a library of "how it works" explainers with evidence grades |
| Progress → coach | All of the above in one place: working on, up next, faster since you started, this week, no longer weak spots, and how it works |

**Optional AI coach.** Once a day, after the benchmarks and in the background, it receives a
compact factual summary of a few KB. It writes a short note: what you're working on, recent
progress, what comes next, and one tip. The note appears as a card and in the coach section.
- The AI is told to use only the numbers it is given and never to change training.
- It costs about one cheap call a day. If the call fails or no API key is set, nothing breaks.
- The key is stored only in the browser and is never exported.

Telling you *why* you practise something adds very little cost to training. Writing that
explanation in natural language is an area where an LLM genuinely does well.

Technical notes:
- Model v2 adds a frozen "when you started" baseline for each sequence and daily snapshots. A
  v1 database is migrated automatically: snapshots are rebuilt from the raw log.
- Review intervals now advance only when a word is typed fluently *at or after* its due time.
  Before this fix, common words typed repeatedly within one round "graduated" instantly.

## 8. Automatic backups and AI practice text (v0.3)

### Backups
The local server (`npm start` / `npm run dev`) has a small endpoint that accepts requests from this
machine only.
- Once a day, the app sends a gzipped full export. It does this at startup, or after the first
  round of the day.
- The server writes it atomically to `backups/typing-trainer-YYYY-MM-DD.json.gz`.
- It keeps the last 7 daily backups plus the first backup of each of the last 12 months.
- Serialisation is done in chunks, so a large history doesn't freeze typing.
- **restore backup** accepts the `.json.gz` files directly.
- API keys are never written to a backup.

### AI practice passages
This is the place where an LLM does something the algorithm can't: realistic text in *your*
styles (chat, email, notes, docs, code in your languages) that naturally contains your current
weak sequences.
- **Generated off the typing path.** When fewer than 4 passages are cached, the app makes one
  background call. Batches are at least 15 minutes apart, and passages are written for the top
  multi-character weak sequences.
- **Validated before use.** A passage must be plain ASCII, between 60 and 450 characters, in a
  register you selected, and must actually contain at least one target. Each passage records which
  targets it contains.
- **Used up after one round.** Passages older than 3 days are dropped because the weak spots will
  have moved on.
- **Served for a share of prose and code rounds** (`aiShare`, 0.5 by default). The caption reads
  `chat · AI-written for ‘ght’ …`. If nothing is cached, or no key is set, the normal corpus is
  used.
- **Daily cap.** Every AI feature together is limited to 8 calls a day (`MAX_CALLS_PER_DAY`).
- **Can be checked later.** AI rounds are tagged (source `ai`, `register`), so their effect can be
  compared with corpus rounds.
- **[H] Untested hypothesis:** practice in your own registers transfers better to your real-world
  typing than encyclopedic prose (specificity of practice). The benchmarks are the test.

## 9. Strict space and multi-line code (v0.4)

### Strict space (default)
- **What changed:** a space or Enter typed before a word is complete is now inserted as a wrong
  character, as it would be in a text editor. You fix it with backspace. Only a separator typed at
  or past the end of the word moves on.
- **Monkeytype's skipping behaviour remains as a setting.** Monkeytype skips because it is a test:
  skipping keeps one slip from cascading into the rest of the word.
- **Why strict suits training better:**
  - Real-world typing doesn't skip.
  - Every remaining letter actually gets typed and measured.
  - A premature space is recorded as an error on the letter that was missing.
- **Old rounds are unaffected.** Each round records the mode it was typed with (`spaceMode`), and
  rounds recorded before this change replay with the old rule, so no history is reinterpreted.

### Multi-line code
- **Line structure:** code rounds are now real blocks: openers, indented bodies, closers. They come
  in JS/TS, Python, or shell/SQL one-liners. The AI's code passages keep their line breaks too.
- **Enter is required at the end of each line,** shown as `↵`. Indentation is displayed but not
  typed, because editors indent automatically.
- **Separators are part of the sequence model.** Each word's separator is recorded (`seps`), so
  sequences such as `{↵`, `;↵` and `↵}` are measured. They can also become targets, using
  frequencies estimated from multi-line code samples.

### Review-queue fix
Word-level stats and spaced review now apply only to plain vocabulary words. Before, tokens such as
`lakes,` or `fetch(...)` could enter the review queue and show up in lowercase word rounds. They are
still measured at the sequence level. Model v3 rebuilds itself automatically.

## 10. Roadmap / todo

Done:
- [x] v0.1: typing UI, telemetry, learner model, generator, benchmarks, policies, export, coach
  report.
- [x] v0.2: captions, focus marks, insight cards, coach section, daily snapshots, optional AI
  daily note.
- [x] v0.3: automatic local backups; AI practice passages in your registers.
- [x] v0.4: strict space; multi-line code with Enter and indentation.
- [x] v0.5: weekly summary card (practice time, benchmark week-over-week, biggest gain, and the
  result of the targeting experiment, worded honestly). Trends on the progress page: a weekly
  table and per-sequence charts drawn from daily snapshots.

- [x] v0.6: key releases are captured, giving rollover (the next key pressed before the previous
  one is released) and hold time. Rollover is recorded for each sequence and overall, shown on the
  progress page and in benchmarks, and covered by a card and an explainer. It is a diagnostic only:
  it is **not** targeted, because there is no evidence that training it directly helps [H].
  Also new: a descriptive readout comparing AI-written rounds with corpus rounds, explicitly
  labelled as non-causal.

Next:
- [x] v0.7: the AI-passage experiment. **Each calendar week** (Monday to Sunday) is assigned
  AI-on or AI-off by a fixed hash. On AI-off weeks no passages are generated or served. The outcome
  is each week's *within-week* benchmark slope. The readout compares the mean slope in each arm,
  with a ±2 SE interval, and gives no verdict until both arms have 4 weeks with at least 3
  benchmark days.
  - The unit is the week rather than the day because skill gains accumulate and carry over across
    days; alternating day by day would mostly measure noise.
  - Analysis is intention-to-treat: an AI week where the API failed still counts as AI-on.
- [x] v0.7.1: independent review of the core code. Fixes:
  - **Word errors after going back:** going back to fix a previous word no longer marks the next,
    untouched word as corrected. Before, this inflated word error rates and filled the review
    queue.
  - **Saved model vs stored rounds:** the saved model is now a detached copy, so it can never
    contain rounds that are not stored yet (which risked double-counting after a crash). Storage
    failures are shown in the status line.
  - **Reload counters:** reloading no longer resets the warm-up and today counters.
  - **Backup endpoint:** it now requires a same-origin request with a custom header, accepts
    only today's date, and has a size cap.
  - **AltGr layouts:** keys typed with AltGr (`@ { } [ ] \ | ~` on European layouts) are
    accepted.
  - **Benchmark rules:** benchmarks always run in strict-space mode, whatever the setting.
  - **Held-out exposure:** held-out words met inside prose practice are now tracked. Benchmarks
    report the pace on never-seen words as the strictest transfer measure.
  - **Timing edge cases:**
    - Ignored double spaces break the timing chain.
    - Long pauses are excluded from round duration and word speed.
    - The last two keystrokes of a round are excluded from rollover, which removes a downward
      bias.
    - Zero-duration words are rejected.
  - **Aborted rounds:** the half-typed last word is no longer scheduled for review, and aborted
    rounds don't count toward the warm-up.
  - **Benchmark skips and midnight:** skipping a benchmark untouched marks it done; a benchmark
    started before midnight doesn't use up the next day's.
  - **Vocabulary changes:** they trigger a model rebuild, and the review queue re-checks the
    held-out split.
  - **Empty data:** an empty corpus or word list no longer crashes the app.
  - Model v5 rebuilds automatically from the raw log.
- [x] v0.7.2:
  - **Matched unfamiliar-word penalty.** First-time words are compared with familiar words of the
    same frequency band and length. The raw comparison was confounded, because first-time words
    are mostly rarer and longer; on synthetic data with no real novelty effect it invented a
    penalty of more than 30%.
  - **Monkeytype speed estimate.** It is now kept as pseudo-observations, so it survives rebuilds
    and isn't overwritten by the first keystroke.
  - **Held-out rotation (benchmark definition A2).**
    - Each benchmark word slot keeps its frequency band and picks the least-seen word within it.
      "Seen" counts both earlier benchmarks and exposure in prose.
    - On the real vocabulary over 120 days, repeated words drop from 46% to 36%, while the mean
      Zipf frequency stays the same (3.661 vs 3.653).
    - The remaining repeats are the common held-out words; they can't be avoided without making
      the benchmark harder.
    - Rotating without bands was rejected: it drifted toward rarer words (Zipf −0.24), which would
      have produced a fake decline.
    - The switch from A1 changes word selection but not the difficulty distribution, so the
      benchmark trend stays comparable.
- [x] v0.8: first review against real data (2.2 h, 192 rounds). Model v6 rebuilds automatically.
  - **Review queue.** It held 1,602 of 3,136 typed words. At ~6% errors per key, one slip queued
    a third of all words, and word rounds only have room for ~4 review slots, so the queue could
    never drain. Now a word joins on a *second* slip without a fluent attempt in between, or at
    once when it is clearly slow (>1.8× typical, or a >5× pause). The queue is capped at 300, keeping
    the words furthest behind. Due words are served by how far behind × how common they are. On
    the real log the queue settles at ~320 before the cap.
  - **Errors where they belong.** 37% of first-try errors were *anticipations* (typing the next
    character early: ‘st’ → ‘t’, or the space before the last letter). These used to be charged to
    the dropped letter and its *preceding* context, which made ‘s’ the #1 target even though it is
    typed faster than average. An anticipation is now charged to the forward pair (‘st’, ‘s␣’).
    ‘s’ drops out of the top 15; ‘s␣’ appears instead.
  - **Words inside code** get no word statistics. Their timing includes the jump after a brace or
    line break; "if", "def" and "return" used to top the slowest-words list. The list also needs
    3 clean samples and 3+ letters.
  - **Cards by time, not rounds:** at most one rotation card per N minutes of typing (default 3,
    at least 2 rounds apart). Each explainer is shown once as a card, then lives under "how it
    works". The rollover card appears at most daily. On the first full day the old rule showed
    ~25 cards.
  - **New diagnostics** [T], all descriptive, none targeted:
    - kind of slip for every first-try error (too early, early space, overrun, double, neighbour
      key, Shift);
    - time lost to mistakes (wrong keys, backspaces, the interval after them);
    - Shift: physical key codes and Shift presses are recorded (`codes`, `shifts`), giving which
      Shift is used, same-hand vs opposite-hand Shift, and how early Shift goes down;
    - rhythm spread (IQR / median of intervals) on every round, charted for benchmarks;
    - speed by minutes into the session, relative to the first 10 minutes of that session.
  - **Progress panel split into tabs:** today · progress · stats · settings · data (keys 1–5).
  - **Settings:** colour themes (7 presets + per-colour overrides, charts follow them); how often
    each round kind appears; code languages; vocabulary range; your own pasted texts as a share of
    prose rounds; remappable skip / restart / progress keys (keys that type text are refused).
    None of these touch benchmarks. Restarting a benchmark counts as skipping it.

Next:
- [x] Drills (v0.9). Five days of data showed spaced review doesn't fix some words: 887 words
  queued, 341 recovered, **0 graduated**; `career` was reviewed 20 times and is still typed
  "carrer" (12 of its errors are at the same letter), `equipped` 7× at `equip[p]`. Those are
  word-specific habits that ordinary mixed text corrects too slowly.
  - **What a drill is:** up to two stuck words, each typed ~4–5 times: the part up to the trouble
    spot, the word, the word between common words sharing the trouble spot. Plus one weak letter
    pair across ~8 different words. Only ~30 words, so it stays short.
  - **Why short and mixed rather than "pr pr pr" for a minute:** blocked repetition makes the item
    faster on the spot, but in motor learning much of that gain doesn't last; varied, spaced
    practice is retained better [X]. So drills are occasional and mixed.
  - **Drills never feed the model.** Back-to-back repetition makes a word look faster than it
    really is. Drills count toward practice time only; their effect is measured later, in ordinary
    rounds.
  - **Built-in experiment, and the dose follows it.** A fixed hash leaves 25% of stuck words
    undrilled. Each word's error rate and speed when first chosen is stored; after it has been
    typed 3 more times in ordinary rounds, drilled and left-out words are compared (same selection
    rule, so regression to the mean cancels). With 6+ words per group: if drilling clearly helps
    (z < −1) drills double (6% → 12% of practice rounds); if it clearly doesn't, they drop to 2.4%;
    never zero, so the measurement keeps running. A setting (off / less / normal / more) scales it.
    Model v7 rebuilds automatically.
- [x] Finger movement in the weak-spot ranking (v0.10). Every pair used to be compared with the
  average keystroke, so physically slow movements looked weak for ever: on QWERTY `ce`, `ec`, `ed`
  and `de` are the same finger twice, and they sat in the top 10 for days.
  - **The baseline of a pair is now this typist's own cost for that kind of movement**, fitted by
    weighted ridge regression on all pairs typed 30+ times: same key, same finger (+ distance),
    same hand (+ row jump), start/end of a word, capital, off home row, pinky. On the real log
    (365 pairs) it explains 45% of the differences between pairs: same finger ×1.42, start of a
    word ×1.44, same hand ×1.18; pinky and row barely matter for this typist.
  - **A letter's baseline** is the average expected cost of the pairs it is typed in, so `d`
    (mostly after `e`) isn't flagged just for its neighbours.
  - **Result:** `ce`, `ec`, `ed` drop out; `de` falls to #22. What remains is slow *for what it is*:
    `ad` (1.5×), `ac` (1.4×), `␣b` (1.4×), and `d`/`b` overall.
  - It is fitted per user and refitted every ~500 keystrokes, using the layout setting; with
    little data the ridge keeps it at the plain average. A typist who is slow at *all* same-finger
    pairs won't see that as a weak spot (it's normal); the stats tab shows the fitted costs.
  - Ranking only: no stats change, no rebuild.
  - **v0.10.1: only unavoidable movement costs are excused.** Same key, same finger (+ distance),
    same hand and the pause before/after a word are slower for every typist and are allowed for.
    Reaches off the home row, row jumps, the pinky and capitals are skills: they are still
    measured, but a typist who is slow at them now gets those pairs flagged (tested with a
    synthetic typist who is fast on the home row and slow off it). For this user it brings
    capitals back up (`␣C` 2.0×, `S` 1.9×); reaches cost them only ~2%, so nothing else changes.
  - **Movement in the speed projection:** a rarely typed pair now starts from its letter plus the
    movement cost, instead of the letter alone. Backtest on 5 days: no measurable change
    (6.0% → 6.0% net error, raw 4.2% → 4.1%), because nearly every pair met has samples of its
    own. Kept since it can't hurt and may help the first sessions of a new typist
    (`npm run backtest -- <backup> --movement`).
- [x] v0.11 (19 days, 1,248 rounds, 13.7 h of data):
  - **Typo carried into the next round:** keys within 400 ms of finishing a round are ignored.
    17 rounds in the log started with a wrong key 0–263 ms after the previous one ended; no
    deliberate first key came sooner than ~680 ms.
  - **Review queue never emptied** (2,078 queued, 0 graduated). Only 36% of due reviews passed
    (46% had a slip, 18% were slow), and one lapse reset the schedule. Now: fluent = clean and
    within 20% of what the word's own letter sequences predict; a lapse steps the interval back;
    a word leaves after 3 spaced fluent reviews once its recent error rate is < 30% and its
    speed has caught up. Replay: 17 graduate. These words are genuinely hard; the 300 cap is
    still the main exit.
  - **Drill experiment** (22 drilled vs 13 left-out words): errors −32 vs −36 pts, speed −5% vs
    −10%. No benefit, so the adaptive dose already cut drills to the minimum. Kept running.
  - **Capitals** are now 8 of the top 14 weak spots (1.5–2.0× expected) but only appeared in prose.
    When they are in the top targets, 35% of word rounds capitalise ~4 words per weak capital.
  - **Fatigue:** −1.9% at 40–60 min, −6.9% past 60 min. A break card appears once per session,
    only past the point where the typist's own curve drops by 3%+ (learnt per user).
  - Slurs, strong profanity and explicit words removed from vocabulary and corpus (public site).
  - **Website** on Cloudflare's free tier: Worker + static assets + D1, anonymous sync codes,
    opt-out online saving, delete-my-data. Custom-text rounds and the AI key stay local.
- [ ] Check the first live AI passages and coach note against a real API.
- [ ] After ~7 benchmark days: are the targets still sensible with the forward-pair rule? Is the
  queue size steady under the cap? Do the slip kinds change as targets are practised?
- [x] Keyboard layout (v0.8): "auto" asks the browser for the OS layout (Chromium's
  `navigator.keyboard.getLayoutMap`, falling back to QWERTY), or pick QWERTY, QWERTZ, AZERTY,
  Dvorak, Colemak or Colemak-DH. It is only used to tell neighbour-key slips apart; hands come from
  physical key codes. Changing it re-reads the history.
- [ ] If same-hand Shift turns out common, consider an optional explainer. Don't drill it: there is
  no evidence that drilling it helps.
