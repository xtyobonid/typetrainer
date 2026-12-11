"""
Builds the static data bundles used by the trainer.

  public/data/words.json      [[word, zipf], ...]  (wordfreq, CC BY-SA 4.0 data)
  public/data/sentences.json  {train: [...], heldout: [...]}  (Wikipedia, CC BY-SA 4.0)

Run:  pip install wordfreq  &&  python scripts/build_data.py
The output is deterministic for a given wordfreq version / Wikipedia revision.
"""
import hashlib
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "public" / "data"
OUT.mkdir(parents=True, exist_ok=True)

VOCAB_SIZE = 50000
WORD_RE = re.compile(r"^[a-z]+(?:'[a-z]+)?$")


def load_hunspell():
    """SCOWL-derived en_US Hunspell stems, used only at build time to drop
    proper nouns (stored capitalised in the dictionary) and short junk tokens."""
    cache = Path(__file__).resolve().parent / ".cache" / "en_US.dic"
    if not cache.exists():
        cache.parent.mkdir(exist_ok=True)
        url = "https://raw.githubusercontent.com/wooorm/dictionaries/main/dictionaries/en/index.dic"
        req = urllib.request.Request(url, headers={"User-Agent": "TypingTrainer-databuild/0.1"})
        with urllib.request.urlopen(req, timeout=60) as r:
            cache.write_bytes(r.read())
    stems = set()
    for line in cache.read_text(encoding="utf-8", errors="ignore").splitlines()[1:]:
        stems.add(line.split("/")[0].strip())
    return stems


SUFFIXES = [("'s", ""), ("ies", "y"), ("es", ""), ("s", ""), ("ied", "y"), ("ed", ""), ("ed", "e"), ("d", ""),
            ("ing", ""), ("ing", "e"), ("er", ""), ("er", "e"), ("est", ""), ("ly", ""), ("ness", "")]


PREFIXES = ["re", "un", "dis", "de", "pre", "mis", "non", "in", "en", "over", "out", "under", "co", "anti", "inter"]


def in_dict(w, stems):
    return w in stems or derivable(w, stems)


def derivable(w, stems, depth=0):
    """Cheap affix check (Hunspell stores 'research' as 'search' + re- flag, and
    'weeks' must not be mistaken for the surname 'Weeks')."""
    for suf, rep in SUFFIXES:
        if w.endswith(suf) and len(w) > len(suf) + 1:
            base = w[: -len(suf)] + rep
            if base in stems:
                return True
            if len(base) > 2 and base[-1] == base[-2] and base[:-1] in stems:  # stopped -> stop
                return True
    if depth == 0:
        for p in PREFIXES:
            rest = w[len(p):]
            if w.startswith(p) and len(rest) > 2 and (rest in stems or derivable(rest, stems, 1)):
                return True
    return False


def build_words():
    from wordfreq import top_n_list, zipf_frequency

    stems = load_hunspell()
    out = []
    seen = set()
    dropped = []
    for w in top_n_list("en", 120000):
        if not WORD_RE.match(w) or w in seen:
            continue
        if len(w) == 1 and w not in ("a", "i"):
            continue
        z = zipf_frequency(w, "en")
        if z <= 0:
            continue
        known_lower = w in stems or w in ("a", "i", "per", "led", "ok", "fed", "fled", "bled") or derivable(w, stems)
        # Keep only dictionary words (or regular inflections of them); the very
        # common words are kept regardless (dictionary gaps like "is").
        if z < 5.5 and not known_lower:
            dropped.append(w)
            continue
        seen.add(w)
        out.append([w, round(z, 2)])
        if len(out) >= VOCAB_SIZE:
            break
    print(f"dropped {len(dropped)} proper nouns / short non-words, e.g. {dropped[:25]}")
    (OUT / "words.json").write_text(json.dumps(out, separators=(",", ":")), encoding="utf-8")
    print(f"words: {len(out)} (zipf {out[0][1]} .. {out[-1][1]})")


# Broad, everyday-register topics. Held-out membership is decided per article
# (hash), so assessment prose never shares an article with training prose.
TOPICS = """
Coffee|Tea|Bread|Cheese|Chocolate|Rice|Pasta|Pizza|Apple|Banana|Orange (fruit)|Tomato|Potato|Honey|Salt|
Bicycle|Automobile|Train|Airplane|Ship|Bridge|Road|City|Village|House|Garden|Park|Library|Museum|School|
University|Hospital|Restaurant|Market (economics)|Money|Bank|Tax|Insurance|Contract|Law|Court|Election|Democracy|
Newspaper|Book|Novel|Poetry|Music|Piano|Guitar|Violin|Drum|Song|Dance|Theatre|Film|Television|Radio|Photography|
Painting|Sculpture|Architecture|Cooking|Baking|Recipe|Kitchen|Furniture|Clothing|Shoe|Hat|Fashion|Textile|
Weather|Rain|Snow|Wind|Cloud|Storm|Climate|Season|Ocean|River|Lake|Mountain|Forest|Desert|Island|Volcano|
Earthquake|Glacier|Soil|Rock (geology)|Tree|Flower|Grass|Leaf|Seed|Fruit|Vegetable|Mushroom|Bird|Fish|Dog|Cat|
Horse|Cattle|Sheep|Bee|Butterfly|Ant|Spider|Whale|Dolphin|Elephant|Lion|Tiger|Bear|Wolf|Fox|Rabbit|Mouse|
Human body|Heart|Brain|Sleep|Dream|Memory|Learning|Habit|Emotion|Happiness|Friendship|Family|Childhood|
Exercise|Running|Swimming|Football|Basketball|Tennis|Chess|Game|Toy|Holiday|Travel|Tourism|Hotel|Camping|
Computer|Internet|Email|Software|Programming language|Keyboard|Telephone|Smartphone|Camera|Clock|Calendar|
Electricity|Battery|Light|Sound|Color|Water|Fire|Air|Energy|Engine|Machine|Tool|Wheel|Paper|Glass|Wood|Steel|
Plastic|Recycling|Agriculture|Farm|Fishing|Mining|Industry|Factory|Trade|Shop|Advertising|Marketing|
Management|Job|Career|Meeting|Office|Teacher|Doctor|Nurse|Engineer|Scientist|Artist|Writer|Lawyer|Police|
Language|Alphabet|Writing|Grammar|Dictionary|Translation|Conversation|Letter (message)|Story|History|
Science|Mathematics|Physics|Chemistry|Biology|Geography|Astronomy|Moon|Sun|Star|Planet|Earth|Space exploration
"""


def topic_list():
    return [t.strip() for t in TOPICS.replace("\n", "").split("|") if t.strip()]


REPLACE = {
    "\u2018": "'", "\u2019": "'", "\u201c": '"', "\u201d": '"', "\u2013": "-", "\u2014": " - ",
    "\u2026": "...", "\u00a0": " ", "\u2212": "-",
}
ALLOWED = re.compile(r"^[A-Za-z0-9 .,;:'\"!?()\-/&%$]+$")
SPLIT = re.compile(r"(?<=[.!?])\s+(?=[A-Z\"])")


def clean_sentences(text):
    out = []
    for line in text.split("\n"):
        line = line.strip()
        if not line or line.endswith(":") or "." not in line:
            continue
        for k, v in REPLACE.items():
            line = line.replace(k, v)
        line = unicodedata.normalize("NFKD", line)
        line = "".join(ch for ch in line if not unicodedata.combining(ch))
        line = re.sub(r"\s+", " ", line)
        for s in SPLIT.split(line):
            s = s.strip()
            if not (40 <= len(s) <= 200):
                continue
            if not ALLOWED.match(s) or not s[0].isupper() or s[-1] not in ".!?":
                continue
            if sum(c.isdigit() for c in s) > 8 or s.count("(") != s.count(")"):
                continue
            if s.count('"') % 2:
                continue
            out.append(s)
    return out


def fetch_extract(title):
    q = urllib.parse.urlencode({
        "action": "query", "prop": "extracts", "explaintext": 1, "exsectionformat": "plain",
        "format": "json", "formatversion": 2, "redirects": 1, "titles": title,
    })
    req = urllib.request.Request(
        "https://en.wikipedia.org/w/api.php?" + q,
        headers={"User-Agent": "TypingTrainer-databuild/0.1 (personal, non-commercial)"},
    )
    for attempt in range(6):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.load(r)
            break
        except urllib.error.HTTPError as e:
            if e.code != 429 or attempt == 5:
                raise
            time.sleep(5 * (attempt + 1))
    pages = data.get("query", {}).get("pages", [])
    return pages[0].get("extract", "") if pages else ""


def build_sentences():
    train, heldout = [], []
    titles = topic_list()
    for i, title in enumerate(titles):
        try:
            text = fetch_extract(title)
        except Exception as e:  # noqa: BLE001
            print(f"  ! {title}: {e}", file=sys.stderr)
            continue
        sents = clean_sentences(text)[:60]
        held = int(hashlib.sha1(title.encode()).hexdigest(), 16) % 5 == 0
        (heldout if held else train).extend(sents)
        print(f"  [{i + 1}/{len(titles)}] {title}: {len(sents)}{' (held-out)' if held else ''}")
        time.sleep(1.0)
    data = {
        "source": "English Wikipedia article extracts",
        "license": "CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/)",
        "train": train,
        "heldout": heldout,
    }
    (OUT / "sentences.json").write_text(json.dumps(data, ensure_ascii=True), encoding="utf-8")
    print(f"sentences: train {len(train)}, heldout {len(heldout)}")


if __name__ == "__main__":
    build_words()
    if "--words-only" not in sys.argv:
        build_sentences()
