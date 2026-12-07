---
name: browser-video-capture
description: Record a product walkthrough, demo or screen capture of a web app or website as video, using the conductor-browser recording tools (Playwright, headless, no screen-recording permission). Use whenever a brief asks for real UI footage, a screencast, a walkthrough or "a video of the app".
---

## When to use

Any time you need genuine footage of a web page or web app: product walkthroughs, feature demos, bug reproductions, before/after clips, B-roll for an explainer. The footage comes from Conductor's own browser, so it shows exactly what the browser rendered, including pages you are logged in to.

For ads, a recording is mostly reference: the real screens, labels and figures the HyperFrames scenes are rebuilt from (marketing-production-pipeline, "The ad standard"). When a recording does appear in an ad, it plays inside a HyperFrames scene (a device frame, a push-in), never as a raw full-screen take.

## Never do this

- Do **not** use `screencapture`, `ffmpeg -f avfoundation`, `ffmpeg -f x11grab`, `gdigrab` or any other desktop capture. Conductor's browser is headless: it never appears on the screen, so desktop capture shows the wrong thing, and it also needs a macOS Screen Recording permission that agents do not have. Those commands fail with "could not create image from display" or "Invalid device index".
- Do not fake a walkthrough by panning over a still screenshot and calling it a recording. If real footage is impossible, say so; an animated screenshot is fine when it is labelled as one (built in HyperFrames, skill `hyperframes`).

## Steps

1. **Plan the shot list first**: the pages, the clicks and the order, the story each step tells, and the target length. Keep each step short (2–6 s on screen).
2. **Get to the starting state before recording.** Navigate, sign in (`fill_secret`, or `request_human` for magic links, MFA or CAPTCHAs), dismiss cookie banners, and close anything that should not be on camera. Recording the login itself is rarely wanted.
3. **Use safe data only.** Use demo workspaces and sample records. Never record real customer, candidate or personal data, secrets, tokens or the owner's inbox. Check every screen before you start.
4. **Start recording**: `conductor-browser__record_start` with a workspace `path` ending in `.webm` (for example `recordings/<brief>-walkthrough.webm`). **Record in the format you deliver**: set `aspect` to the platform format. `"9:16"` (Shorts, Reels, TikTok) lays the page out at phone width and delivers 1080×1920; `"4:5"` and `"1:1"` do the same for feeds; `"16:9"` uses a laptop layout and delivers 1920×1080. The site's own responsive layout fills the frame, so there is no dead space, letterboxing or padding. If a brief needs two formats, record twice, once per `aspect`; never pad, shrink or crop one format into another. Keep `annotate: true` so the pointer and click highlights are visible.
5. **Drive the page** with `navigate`, `scroll` (smooth by default: bring a section into view with a `ref`/`selector`, or scroll `by` pixels), `click`, `type`, `select` and the other tools, at a human pace. Move between sections with `scroll`, not by clicking things to make the page jump. When the video has a voiceover, hold each beat at least as long as its script line takes to say. Use `record_chapter` to show a title card before each step ("Step 2 · Review the report"); it stays on screen for its `durationMs`. Take a `snapshot` whenever you need fresh element refs (snapshots do not show in the video).
6. **Stop recording** with `record_stop`. The result gives the workspace path, the size and the run artifact path. Only the tab that was active at `record_start` is recorded: do not switch tabs mid-recording. If you need two tabs, make two recordings.
7. **Find the good take and cut out the waiting.** The recording runs in real time, so it also captures the pauses while you think between steps; a 10 s walkthrough can come out 40–60 s long. Do not just keep the first N seconds. Grab a frame every 1–2 s across the whole take (`ffmpeg -i in.webm -vf fps=1,scale=270:-2,tile=8x1 sheet.png`, or one `-ss` frame at a time) and note when each beat starts and ends. Then cut those beats out and join them (`video-post-production`), so every beat in the brief is in the final cut and the dead time is not.
8. **Check the footage.** Grab a few frames (`ffmpeg -ss 2 -i in.webm -frames:v 1 check.png` when ffmpeg is installed, or re-screenshot the page) and look at them yourself for framing (the page should fill the frame edge to edge, with no grey or black bars, at the size you asked for), exposed data, error toasts and loading spinners. ffprobe only confirms dimensions and duration; it cannot see a badly framed shot. Re-record rather than ship a flawed take.
9. **Post-produce** with the `video-post-production` skill: trim, platform crops, captions, MP4. If ffmpeg is not installed, deliver the WebM as it is and say that it was not post-produced.
10. **Deliver**: attach the video artifact(s) to the issue with a manifest giving each file, its dimensions, its duration, the tool (`conductor-browser record_start`) and what was recorded.

## Debugging a page while recording

`conductor-browser__devtools` shows the console (messages and uncaught errors), the network log (status codes, failed requests, timings) and performance metrics for the browser. Check it when a page looks broken on camera, before you re-record.

## Verify

- The video was produced by `record_start` / `record_stop`, not by desktop capture.
- It was recorded with the `aspect` of the deliverable, and the page fills every frame.
- No real personal data, secrets or unrelated tabs appear in any frame.
- Every claim in the captions or chapters matches what the footage shows.
