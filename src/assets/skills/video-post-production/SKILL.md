---
name: video-post-production
description: Finish videos with ffmpeg and ffprobe when they are installed on this machine. Convert WebM recordings and renders to MP4, trim, join same-format segments, burn in or attach captions, add music or voice-over, normalise loudness, grab thumbnails and compress. Use after browser-video-capture or motion-graphics, or for any edit of existing footage. Never use ffmpeg to capture the screen.
---

## First: is ffmpeg available?

Run `command -v ffmpeg && command -v ffprobe` (common locations are `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`).

- **Installed**: follow the recipes below.
- **Not installed**: do not install it yourself, and do not try to get around it. Deliver the recordings (WebM) and renders as they are. `render_video` already writes finished WebM, or MP4 when ffmpeg exists. State in the delivery which steps were skipped (MP4 conversion, captions burn-in, audio mix) and that installing ffmpeg would enable them.

ffmpeg is for **post-production only**. It never captures the screen (`-f avfoundation`, `x11grab`, `gdigrab`): Conductor's browser is headless and agents have no screen-recording permission. Footage comes from `conductor-browser__record_start` / `record_stop` (the `browser-video-capture` skill) or `render_video` (the `motion-graphics` skill).

## Ground rules

- Work in your run workspace. Never overwrite a source file: write to a new output folder for each brief, e.g. `out/<brief>/`.
- Inspect before and after every step: `ffprobe -v error -show_entries format=duration:stream=codec_name,width,height,r_frame_rate -of compact in.mp4`.
- Deliverables are H.264 + AAC MP4 with `-pix_fmt yuv420p -movflags +faststart` unless the brief says otherwise.

## Recipes

Convert a recording or WebM render to MP4:
`ffmpeg -i in.webm -c:v libx264 -preset medium -crf 18 -pix_fmt yuv420p -movflags +faststart -an out.mp4`

Trim (re-encode, so the cut is frame-accurate):
`ffmpeg -ss 00:00:02.5 -to 00:00:14 -i in.mp4 -c:v libx264 -crf 18 -pix_fmt yuv420p -c:a aac out.mp4`

Tighten a screen recording: the raw take includes the agent's pauses between steps. Map the beats from a contact sheet (`ffmpeg -i in.webm -vf fps=1,scale=270:-2,tile=10x1 sheet.png`: one frame per second, left to right), then keep only the beat ranges and join them in one pass:
`ffmpeg -i in.webm -vf "select='between(t,3,6)+between(t,19,24)+between(t,36,39)',setpts=N/FRAME_RATE/TB" -an -c:v libx264 -crf 18 -pix_fmt yuv420p tight.mp4`
Check that the final cut still contains every beat the brief asked for.

Join segments (list file lines: `file 'a.mp4'`):
`ffmpeg -f concat -safe 0 -i list.txt -c copy joined.mp4` (re-encode instead if the codecs differ)
Only join segments with the **same dimensions, aspect ratio and fps**. Check each with ffprobe first. A 9:16 title card followed by 16:9 footage is a broken video, even if the footage is padded to fit.

Platform formats come from the source, not from post-production: record footage with `record_start { aspect: "9:16" | "4:5" | "1:1" | "16:9" }` and render graphics at each size with `render_video`. Do not pad (letterbox or pillarbox), shrink or crop one format into another; that leaves dead space or cuts off the UI. If footage in the right format is missing, go back and record it. Exact-size fixes are fine, e.g. `-vf "scale=1080:1920:flags=lanczos,setsar=1"` on a clip that is already 9:16.

Captions: write an SRT that matches the speech or on-screen beats, then
- burn in: `ffmpeg -i in.mp4 -vf "subtitles=captions.srt:force_style='FontName=Helvetica,FontSize=18,Outline=2,MarginV=60'" -c:a copy out.mp4`
- or attach as a soft track (MP4): `ffmpeg -i in.mp4 -i captions.srt -c copy -c:s mov_text out.mp4`
Always ship the `.srt` file as well.

Music or voice-over: mix and fit to the picture, music under the voice:
`ffmpeg -i video.mp4 -i voice.wav -i music.mp3 -filter_complex "[2:a]volume=0.18[m];[1:a][m]amix=inputs=2:duration=first:dropout_transition=2[a]" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -shortest out.mp4`
Only use music and voices you have the rights to, and never clone a real person's voice without written approval.

Loudness (social and web target −14 LUFS, true peak −1 dB):
`ffmpeg -i in.mp4 -af loudnorm=I=-14:TP=-1:LRA=11 -c:v copy -c:a aac -b:a 192k out.mp4`

Thumbnail / cover frame grab: `ffmpeg -ss 3 -i in.mp4 -frames:v 1 -q:v 2 cover.jpg` (or render a designed cover with `motion-graphics` as `png-frames`, `durationMs: 100`).

Fades: `-vf "fade=t=in:st=0:d=0.4,fade=t=out:st=<duration-0.4>:d=0.4"` and `-af "afade=t=in:d=0.4,afade=t=out:st=<duration-0.4>:d=0.4"`.

Compress for upload limits: raise `-crf` (20–26) or set a bitrate (`-b:v 4M -maxrate 5M -bufsize 10M`), and check the size with `ls -l`.

## Verify

- `ffprobe` confirms the dimensions, duration, codecs (h264/aac), fps and `yuv420p` for every deliverable, and every segment of a joined video had the same dimensions before joining.
- Frames sampled at the start, middle and end look right when you view them (extract them with `-frames:v 1` and open them): content fills the frame where it should, with no unintended grey or black bars. Captions are in sync and inside safe areas, and audio peaks at or below −1 dBTP.
- The manifest lists each file with its dimensions, duration, the tools used (record_start / render_video / ffmpeg) and the source files.
