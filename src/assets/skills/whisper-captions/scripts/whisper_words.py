#!/usr/bin/env python3
"""Convert an openai-whisper JSON transcript (run with --word_timestamps True) into
a normalised word array for HyperFrames captions, and optionally phrase-level SRT."""
import argparse
import json
import re

NON_WORD = re.compile(r"^[\W_♪�]+$")
FILLER = re.compile(r"^(uh|um|ah|er)$", re.I)


def load_words(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)
    words = []
    for seg in data.get("segments", []):
        for w in seg.get("words", []):
            text = (w.get("word") or "").strip()
            if not text or NON_WORD.match(text):
                continue
            start, end = float(w["start"]), float(w["end"])
            if FILLER.match(text.strip(".,!?")) and end - start < 0.1:
                continue
            words.append({"text": text, "start": round(start, 3), "end": round(end, 3)})
    # Whisper invents "Thank you." over a silent tail: drop a lone closing thanks far from the last real word.
    if len(words) >= 3 and words[-1]["text"].lower().strip(".!") in ("you", "thanks") and words[-1]["start"] - words[-3]["end"] > 1.5:
        words = words[:-2] if words[-2]["text"].lower() == "thank" else words[:-1]
    for i, w in enumerate(words):
        w["id"] = f"w{i}"
    return [{"id": w["id"], "text": w["text"], "start": w["start"], "end": w["end"]} for w in words]


def phrases(words, max_words=7, gap=0.45):
    group = []
    for i, w in enumerate(words):
        group.append(w)
        nxt = words[i + 1] if i + 1 < len(words) else None
        if not nxt or len(group) >= max_words or re.search(r"[.!?,;:]$", w["text"]) or nxt["start"] - w["end"] > gap:
            yield group
            group = []


def stamp(t):
    ms = int(round(t * 1000))
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02},{ms % 1000:03}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("transcript")
    ap.add_argument("--words", required=True)
    ap.add_argument("--srt")
    a = ap.parse_args()
    words = load_words(a.transcript)
    with open(a.words, "w", encoding="utf-8") as f:
        json.dump(words, f, indent=1)
    if a.srt:
        with open(a.srt, "w", encoding="utf-8") as f:
            for n, g in enumerate(phrases(words), 1):
                f.write(f"{n}\n{stamp(g[0]['start'])} --> {stamp(g[-1]['end'])}\n{' '.join(w['text'] for w in g)}\n\n")
    span = (words[-1]["end"] - words[0]["start"]) if words else 0
    print(json.dumps({"words": len(words), "seconds": round(span, 2), "wordsPerSecond": round(len(words) / span, 2) if span else 0}))


if __name__ == "__main__":
    main()
