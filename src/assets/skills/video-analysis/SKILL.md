---
name: video-analysis
description: Study a reference video (an ad, a competitor's reel, an example the owner sends) by downloading it with the yt-dlp plugin and measuring it - pace of speech, cut rhythm, caption style, script structure, motion design - into a breakdown you can build from. Use when a brief links an example, when asked what makes a video work, or before remaking a style.
---

# Analysing a reference video

The goal is a breakdown with numbers, not an impression: how fast it talks, how often the picture changes, how the script is built, what the captions and motion do. Analysis only: never republish or reuse someone else's footage, audio or brand.

## 1. Get the file

A link: download with `conductor-plugins__run` (plugin `yt-dlp`) into your workspace:

```json
{ "plugin": "yt-dlp", "args": ["-f", "bv*[height<=1920]+ba/b", "--merge-output-format", "mp4", "-o", "ref/%(id)s.%(ext)s", "--no-playlist", "--write-info-json", "https://www.youtube.com/shorts/…"], "timeoutSec": 600 }
```

- Instagram, TikTok, LinkedIn and X often need a login. When the download says so, ask the owner for the file (an issue attachment) instead of working around it.
- A file the owner attached: use it as it is.

## 2. Measure it

Copy `scripts/measure.py` (this skill folder, `read_skill_file`) into your workspace and run it with the transcript from step 3 when you have it:

```bash
python3 measure.py ref/clip.mp4 --transcript captions/clip.json --sheet ref/sheet.png
```

It prints JSON: duration, resolution and fps, every scene cut (ffmpeg scene detection), cuts per second and the average shot length, words per second from the transcript, and loudness (LUFS). It also writes a contact sheet (two frames a second) you can open as an image.

## 3. Transcribe it

Run Whisper on the file (skill `whisper-captions`) for the exact script with word timings.

## 4. Look at it

Open the contact sheet and a handful of full-size frames (`ffmpeg -ss <t> -i ref/clip.mp4 -frames:v 1 ref/f-<t>.png`) at the cuts. Note:

- **Script shape**: the hook (first 3 s, word for word), the story beats, the turn, proof, CTA. Mark each beat with its start time.
- **Captions**: position, size, words on screen at once, how a word appears, highlight colour and which words get it.
- **Visuals**: what is on screen per beat (product UI, type, footage, data), how big, how it moves (push-ins, pops, counters, cursor clicks), light and dark rhythm.
- **Sound**: voice energy and pace, music, sound effects on cuts.

## 5. Write the breakdown

A short file (`ref/analysis.md`) with the numbers from step 2, the beat table (time, words, what is on screen, what moves), and three to five rules to copy, each with a number ("a cut every 2.7 s", "4.2 words a second", "captions 80 px at the top, one phrase at a time"). Attach it to the issue. To rebuild a style in HyperFrames, hand the breakdown and the file to the `reverse-any-video` or `style-sampling` skill.
