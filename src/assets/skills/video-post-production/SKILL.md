---
name: video-post-production
description: The cuts with ffmpeg and ffprobe (the FFmpeg plugin). Convert recordings and renders to MP4, trim and tighten takes, join same-format segments with hard cuts or transitions, lay the ElevenLabs voiceover and music under the picture, normalise loudness, attach subtitle files, grab thumbnails and compress. Use after a HyperFrames render or a browser recording, or for any edit of existing footage. Motion graphics and kinetic captions are HyperFrames' job; transcripts are Whisper's. Never use ffmpeg to capture the screen.
---

## First: is ffmpeg available?

Run `command -v ffmpeg && command -v ffprobe` (common locations are `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`).

- **Installed**: follow the recipes below.
- **Not installed**: do not install it yourself, and do not try to get around it. Deliver the recordings (WebM) and renders as they are, and say which steps were skipped (MP4 conversion, audio mix, loudness) and that the owner can install FFmpeg from the Plugins page.

ffmpeg is for **post-production only**. It never captures the screen (`-f avfoundation`, `x11grab`, `gdigrab`): Conductor's browser is headless and agents have no screen-recording permission. Footage comes from `conductor-browser__record_start` / `record_stop` (the `browser-video-capture` skill); motion graphics come from HyperFrames renders (the `hyperframes` skill).

Who does what in a video: **HyperFrames** builds the picture (motion graphics, kinetic captions, compositions; it can also place footage and audio inside a composition), **Whisper** makes the transcript the captions are timed on (`whisper-captions`), **ffmpeg** does the cuts, the joins, the mix and the finishing below.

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

Platform formats come from the source, not from post-production: record footage with `record_start { aspect: "9:16" | "4:5" | "1:1" | "16:9" }` and render each HyperFrames composition at its own size. Do not pad (letterbox or pillarbox), shrink or crop one format into another; that leaves dead space or cuts off the UI. If footage in the right format is missing, go back and record it. Exact-size fixes are fine, e.g. `-vf "scale=1080:1920:flags=lanczos,setsar=1"` on a clip that is already 9:16.

## Cuts and transitions

Decide for each join; the script may already say. **The default is a hard cut** (just join the segments): it is invisible and keeps the pace.

Use a transition only when it tells the viewer something:
- **Change of place or kind of shot**: a title card into footage, footage into an end card, one product area to another. Use a short `fade` or `dissolve` (0.3–0.5 s).
- **Time passing or a new chapter**: `fadeblack` (0.4–0.6 s).
- **Moving through a sequence or carousel**: `slideleft` / `smoothleft` (0.3–0.4 s), used consistently.

Cut directly within one continuous action (the same page, a click and its result), between beats that belong together, and on the beat of the voiceover. Use at most one or two transition styles per piece, never flashy wipes or spins, and keep transitions shorter than 0.6 s.

Transitions need ffmpeg's `xfade`, which needs the system ffmpeg (the browser's bundled one cannot). Both segments must share size, fps and pixel format, so normalise them in the same filter:
`ffmpeg -i a.mp4 -i b.mp4 -filter_complex "[0:v]fps=30,settb=AVTB,format=yuv420p[a];[1:v]fps=30,settb=AVTB,format=yuv420p[b];[a][b]xfade=transition=fade:duration=0.4:offset=2.6,format=yuv420p[v]" -map "[v]" -c:v libx264 -crf 18 -pix_fmt yuv420p out.mp4`
`offset` is when the transition starts: the length of the first segment minus the transition duration. Chain more segments by feeding `[v]` into the next `xfade`; each transition shortens the total by its duration, so recompute later offsets and voiceover start times. For several segments with only hard cuts, join them with concat instead.
Inside one HyperFrames composition, transitions are part of the composition (its registry has transition blocks); use `xfade` only to join separate files.

## Voiceover

The script comes from the writer (see `marketing-production-pipeline`); you voice it, you never write or change it.

**Ads and social explainers (the default): one continuous narration, chosen from takes.** The full recipe is `ui-story-ads` `references/sound.md`; in short:
1. Voice the whole accepted script in one call, `conductor-voice__voiceover { text, model: "eleven_v4", takes: 3, voiceId, path: "vo/narration.mp3" }`, from a performance copy with numbers spelled as spoken. Pick the voice by auditioning the hook line on two or three candidates. ElevenLabs bills per character for every take, so voice only the accepted script and record the characters used in the manifest.
2. Transcribe every take with Whisper (`whisper-captions`). Keep the one that reads every word right with the most life in it, at 3.5–4.5 words a second. Its transcript is what the captions and every cue are timed on.
3. Polish the take: `ffmpeg -i take.mp3 -af "highpass=f=80,equalizer=f=250:t=q:w=1:g=-2,equalizer=f=3500:t=q:w=1:g=2,deesser=i=0.4,acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=3" vo/narration.wav`.
4. Put the narration, the music bed (`conductor-voice__music`, or the owner's track) and the effects in the HyperFrames composition, each as its own `<audio>`, so the render comes out mixed. Or mux and duck with ffmpeg: `ffmpeg -i render.mp4 -i vo/narration.wav -i music/bed.mp3 -filter_complex "[2:a]volume=-14dB[m];[m][1:a]sidechaincompress=threshold=0.05:ratio=6:attack=20:release=300[duck];[duck][1:a]amix=inputs=2:normalize=0[a]" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -shortest out.mp4`.
5. The kinetic captions are in the picture, so do not burn in a second set. Ship the SRT from `whisper-captions` for platforms that read one.
6. Normalise the loudness (below), then check for gaps: `ffmpeg -i out.mp4 -af silencedetect=noise=-45dB:d=0.25 -f null -` lists none that are not deliberate.

**Per-scene lines** (only for pieces cut from separate shots, never for an ad's narration: each file restarts its intonation, and the joins sound robotic): `lines: [{ id: "scene-1", text: "…" }, …]` writes one MP3 and one words file per line; measure each with ffprobe, cut each scene to its line plus about 0.3 s, then place each line at its scene's start and mix:
`ffmpeg -i video.mp4 -i vo/scene-1.mp3 -i vo/scene-2.mp3 -filter_complex "[1:a]adelay=300:all=1[l1];[2:a]adelay=3300:all=1[l2];[l1][l2]amix=inputs=2:duration=longest:normalize=0,apad[vo]" -map 0:v -map "[vo]" -c:v copy -c:a aac -b:a 192k -shortest out.mp4`

Without a `conductor-voice` tool (no ElevenLabs key in Settings → Voice), deliver the video with its kinetic captions and say that the voiceover was not produced.

## Captions and audio

Captions come from Whisper (`whisper-captions` writes the SRT) and are designed in HyperFrames. ffmpeg only attaches the SRT as a soft track when a platform wants one: `ffmpeg -i in.mp4 -i captions.srt -c copy -c:s mov_text out.mp4`. A plain burn-in (`-vf subtitles=…`) is only for footage with no composition; never put a second caption set over HyperFrames captions. Always ship the `.srt` file as well.

Music or voice-over: mix and fit to the picture, music under the voice:
`ffmpeg -i video.mp4 -i voice.wav -i music.mp3 -filter_complex "[2:a]volume=0.18[m];[1:a][m]amix=inputs=2:duration=first:dropout_transition=2[a]" -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -shortest out.mp4`
Only use music and voices you have the rights to, and never clone a real person's voice without written approval.

Loudness (social and web target −14 LUFS, true peak −1 dB):
`ffmpeg -i in.mp4 -af loudnorm=I=-14:TP=-1:LRA=11 -c:v copy -c:a aac -b:a 192k out.mp4`

Thumbnail / cover frame grab: `ffmpeg -ss 3 -i in.mp4 -frames:v 1 -q:v 2 cover.jpg` (or a designed cover: a HyperFrames `snapshot` of the composition's best frame).

Fades: `-vf "fade=t=in:st=0:d=0.4,fade=t=out:st=<duration-0.4>:d=0.4"` and `-af "afade=t=in:d=0.4,afade=t=out:st=<duration-0.4>:d=0.4"`.

Compress for upload limits: raise `-crf` (20–26) or set a bitrate (`-b:v 4M -maxrate 5M -bufsize 10M`), and check the size with `ls -l`.

## Verify

- `ffprobe` confirms the dimensions, duration, codecs (h264/aac), fps and `yuv420p` for every deliverable, and every segment of a joined video had the same dimensions before joining.
- Frames sampled at the start, middle and end look right when you view them (extract them with `-frames:v 1` and open them): content fills the frame where it should, with no unintended grey or black bars. Captions are in sync and inside safe areas, and audio peaks at or below −1 dBTP.
- The manifest lists each file with its dimensions, duration, the tools used (record_start / HyperFrames / Whisper / ffmpeg) and the source files.
