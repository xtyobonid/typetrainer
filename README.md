# typetrainer

An adaptive typing trainer that looks and feels like Monkeytype. Open it and start typing: it
decides what you practise, measures whether you are improving on material it never trains you on,
and keeps every keystroke on your own machine.

```
npm install
npm start          # build + serve at http://localhost:5317
npm run dev        # development server (same port, so the same data)
npm test
```

Keep the same port: browser storage is per origin, and all of your history lives in IndexedDB for
`localhost:5317`. A compressed backup is written automatically to `backups/` once a day, keeping 7
daily and 12 monthly backups. **progress → data → export all data** is still there for moving machines.

## Sharing it without Node (Windows)
`npm run exe` builds `release/typetrainer.exe` (~94 MB, everything inside). Send that one file.
Double-clicking it opens the trainer in the default browser; a small window stays open while it
runs (close it to stop). Backups go to a `backups` folder next to the .exe, so put it somewhere
permanent (e.g. Documents), not in Downloads. The first time, Windows SmartScreen may say
"Windows protected your PC" because the file is unsigned: **More info → Run anyway**.
It uses the same address as `npm start`, so on your own machine both see the same data.

## The website
Live at **https://typetrainer.oddment.workers.dev**: nothing to install, works in any modern
browser. It's the same app; progress is also saved to the site's database so it survives
clearing the browser, and a **sync code** (progress → data → saved online) loads it on another
device. No accounts or e-mail. Rounds typed from your own pasted texts and your AI key never
leave the browser. Online saving can be switched off or deleted from the same screen.

Hosting is Cloudflare's free tier: a Worker serves the built app and a small API
(`server/worker.ts`), with D1 (SQLite) for storage (`migrations/`). One row per round
(~3 KB gzipped); per-user and per-IP caps keep it inside the free limits.

```
npm run dev:web    # hosted build + API + local database at http://127.0.0.1:8787
npm run deploy     # build, apply database migrations, publish
node scripts/api-test.mjs https://typetrainer.oddment.workers.dev   # API checks
```
To move existing history from the desktop version: there, **progress → data → export all data**;
on the website, **restore backup** with that file. It is then uploaded under a new sync code.

## Keys
| key | action |
|---|---|
| type | rounds run back to back; stop whenever you like, nothing is lost |
| `tab` | skip the current round (partial data is still kept) |
| `shift`+`tab` | restart the current round (a benchmark can't be retaken: it counts as skipped) |
| `esc` | open or close progress (`1`–`5` switch tabs: today, progress, stats, settings, data) |
| `ctrl`+`backspace` | delete word |

Skip, restart and progress can be remapped under **progress → settings**, along with colours,
which kinds of round appear, code languages, vocabulary range, and your own texts for prose rounds.

## What happens automatically
- Each round is words, prose or code, built from your current weaknesses, spaced review of slow
  words, never-typed words, and natural frequency-weighted words.
- After 2 warm-up rounds each day, two **benchmarks** run. They use held-out words and held-out
  prose that are never used for training.
- The progress page compares those benchmarks over time, plus the unfamiliar-word penalty and an
  item-level experiment that checks whether targeting actually helps.

## AI (optional)
Add an API key under **progress → settings** (OpenAI-compatible, e.g. OpenRouter, or Anthropic).
The trainer then writes a short daily coach note and practice passages in your own registers
(chat, email, code). Everything is generated in the background with a hard cap of 8 calls a day.
Training works the same without it. The key is stored only in your browser and is never exported.
**progress → data → copy coach report** produces a full report you can paste into any LLM by hand.

## Data
- Run `python scripts/build_data.py` (needs `pip install wordfreq`) to regenerate `public/data`.

## Credits and licences
- `public/data/words.json`: word frequencies from
  [wordfreq](https://github.com/rspeer/wordfreq) by Robyn Speer, data licensed
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Filtered at build time against a
  SCOWL-derived Hunspell dictionary.
- `public/data/sentences.json`: sentences extracted from English Wikipedia articles, written by
  Wikipedia contributors and licensed [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
  They have been cleaned and split into sentences.
- The font is Roboto Mono (Apache-2.0), via `@fontsource/roboto-mono`.
- The look is inspired by [Monkeytype](https://github.com/monkeytypegame/monkeytype). No
  Monkeytype code is used.
- The project's own code currently has no licence: it is public to read, but all rights are
  reserved.

See [DESIGN.md](DESIGN.md) for the research, the evidence behind each choice, and the
measurement design.
