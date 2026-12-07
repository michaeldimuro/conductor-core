---
name: whisper-captions
description: Transcribe speech with OpenAI Whisper (the whisper plugin) into word-timed transcripts for kinetic captions, SRT/VTT subtitles and checking that a voiceover says the script. Use for every caption track on a video, for a voiceover's word timings, and to transcribe a reference video.
---

# Captions with Whisper

Whisper is a Conductor plugin. Run it with `conductor-plugins__run` (plugin `whisper`), never by installing it yourself. It runs in your workspace; paths stay inside it.

## Word-timed transcript

```json
{ "plugin": "whisper", "args": ["vo/narration.mp3", "--model", "turbo", "--language", "en", "--word_timestamps", "True", "--output_format", "json", "--output_dir", "captions", "--fp16", "False"], "timeoutSec": 900 }
```

- `--model turbo` (large-v3-turbo) is the default for captions: accurate and fast. Use `small.en` only for a quick draft. The first run of a model downloads it (turbo is about 1.6 GB), so give that run a long timeout.
- Always pass `--language` (`en`, or the language spoken). Without it Whisper guesses, and a wrong guess translates the speech.
- It writes `captions/narration.json`: segments, each with `words` (`word`, `start`, `end` in seconds, `probability`).
- Video works as input too (`clip.mp4`): Whisper reads its audio track through ffmpeg.

## Turn it into captions

`scripts/whisper_words.py` (in this skill folder; read it with `read_skill_file`, copy it into your workspace) converts Whisper's JSON:

```bash
python3 whisper_words.py captions/narration.json --words captions/words.json --srt captions/narration.srt
```

- `words.json` is `[{ "id": "w0", "text": "Four", "start": 0.12, "end": 0.41 }, …]`: the normalised word array HyperFrames captions take (skill `hyperframes`, references/captions.md). Build the caption track from it, grouped into short phrases at punctuation and pauses.
- `narration.srt` is phrase-level subtitles for platforms that read a sidecar file (LinkedIn, YouTube).
- The script drops non-words (music notes, empty tokens) and the "Thank you." Whisper invents over trailing silence.

## Check the transcript before captions use it

Read it against the script. Whisper mishears brand names and numbers: fix the spelling in `words.json` (keep the timings), never re-time by hand. Brand names: write them exactly as the brand does (for example "Tokenwise"). A word that is wrong in the transcript is wrong on screen.

With a voiceover from `conductor-voice__voiceover`, the `.words.json` it writes holds the script's own words and timings. Prefer Whisper's timings for the caption track (they follow the audio as heard), and the script for spelling.

## Measure the read

Words per second = words ÷ (last word's end − first word's start). Ads aim for 3.5–4.5 (marketing-production-pipeline, "The ad standard").
