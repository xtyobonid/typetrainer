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
daily and 12 monthly backups. **progress → export all data** is still there for moving machines.

## Keys
| key | action |
|---|---|
| type | rounds run back to back; stop whenever you like, nothing is lost |
| `tab` | skip the current round (partial data is still kept) |
| `esc` | open or close progress (benchmarks, focus, policy, data) |
| `ctrl`+`backspace` | delete word |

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
**progress → copy coach report** produces a full report you can paste into any LLM by hand.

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
