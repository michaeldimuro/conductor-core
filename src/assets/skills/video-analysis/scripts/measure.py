#!/usr/bin/env python3
"""Measure a video's rhythm: duration, cuts (ffmpeg scene detection), words per second
(from an openai-whisper JSON transcript) and loudness; optionally write a contact sheet."""
import argparse
import json
import re
import subprocess


def run(args):
    return subprocess.run(args, capture_output=True, text=True, check=False)


def probe(path):
    out = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate:format=duration", "-of", "json", path])
    info = json.loads(out.stdout or "{}")
    stream = (info.get("streams") or [{}])[0]
    num, _, den = (stream.get("r_frame_rate") or "0/1").partition("/")
    fps = round(float(num) / float(den or 1), 2) if float(den or 1) else 0
    return float(info.get("format", {}).get("duration", 0)), stream.get("width"), stream.get("height"), fps


def cuts(path, threshold):
    out = run(["ffmpeg", "-hide_banner", "-i", path, "-vf", f"select='gt(scene,{threshold})',showinfo", "-f", "null", "-"])
    return [round(float(t), 2) for t in re.findall(r"pts_time:([0-9.]+)", out.stderr)]


def loudness(path):
    out = run(["ffmpeg", "-hide_banner", "-i", path, "-af", "ebur128", "-f", "null", "-"])
    found = re.findall(r"I:\s+(-?[0-9.]+) LUFS", out.stderr)
    return float(found[-1]) if found else None


def speech(transcript):
    with open(transcript, encoding="utf-8") as f:
        data = json.load(f)
    words = [w for s in data.get("segments", []) for w in s.get("words", []) if (w.get("word") or "").strip()]
    if not words:
        return None
    span = float(words[-1]["end"]) - float(words[0]["start"])
    return {"words": len(words), "speechSeconds": round(span, 2), "wordsPerSecond": round(len(words) / span, 2) if span else 0, "firstThreeSeconds": " ".join(w["word"].strip() for w in words if float(w["start"]) < 3)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--transcript")
    ap.add_argument("--sheet")
    ap.add_argument("--threshold", type=float, default=0.3)
    a = ap.parse_args()
    duration, width, height, fps = probe(a.video)
    found = cuts(a.video, a.threshold)
    shots = len(found) + 1
    result = {
        "durationSeconds": round(duration, 2), "width": width, "height": height, "fps": fps,
        "cuts": found, "shots": shots, "averageShotSeconds": round(duration / shots, 2) if shots else None,
        "cutsPerSecond": round(len(found) / duration, 3) if duration else None, "loudnessLUFS": loudness(a.video),
    }
    if a.transcript:
        result["speech"] = speech(a.transcript)
    if a.sheet:
        rows = max(1, int(duration * 2 / 10) + 1)
        run(["ffmpeg", "-hide_banner", "-y", "-i", a.video, "-vf", f"fps=2,scale=180:-2,tile=10x{rows}", "-frames:v", "1", a.sheet])
        result["sheet"] = a.sheet
    print(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
