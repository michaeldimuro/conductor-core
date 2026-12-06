---
name: motion-graphics
description: Produce motion graphics videos by writing an HTML/CSS animation and rendering it frame by frame with conductor-browser render_video. Covers animated screenshots (pan, zoom, callouts), title and end cards, kinetic captions, product feature explainers, stat reveals and social cuts in every aspect ratio. Use whenever a brief needs video and no generated or recorded footage is wanted, the credit budget is zero, or a screenshot or graphic should move.
---

## When to use

- A brief needs a short video (Shorts, Reels, LinkedIn, X, a landing-page loop) but no generation credits are approved, or generated footage would misrepresent the product.
- You have real screenshots or recordings and want them animated: Ken Burns pan and zoom, highlight boxes, arrows, step numbers, captions.
- Title cards, lower thirds, end cards and CTA slates to put around recorded or generated footage.
- Charts and number reveals, but only with true, sourced figures.

## How rendering works

`conductor-browser__render_video` opens your HTML file from the run workspace in a fresh headless browser at the exact `width` × `height`. It steps time frame by frame and encodes the frames:

- CSS `@keyframes` animations, CSS transitions and Web Animations (`element.animate`) are paused and seeked to each frame's time. Animations that start later (from a class toggle or a timer) play from their own start.
- `setTimeout`, `setInterval`, `requestAnimationFrame`, `Date` and `performance.now` run on a virtual clock that advances exactly one frame at a time, so GSAP-style JS animation renders smoothly too.
- For anything else (canvas, WebGL, a custom timeline), define `window.conductorRender = async (ms) => { /* draw the frame for time ms */ }`. It is called (and awaited) for every frame.
- Every frame is identical however slow the machine is: no dropped frames, no real-time jitter.

Output: `format: "mp4"` (H.264) when ffmpeg is installed on this machine; otherwise the tool writes WebM (VP9) and says so in `notes`. `format: "png-frames"` writes a numbered PNG sequence. One call renders up to 3600 frames (2 min at 30 fps); render longer pieces as segments and join them in post-production.

## Steps

1. **Storyboard** the beats: what is on screen in each second, the on-screen text (short, readable at phone size), the aspect ratio(s) and the total length. Keep to 6–30 s for social and one idea per beat.
2. **Gather assets into the workspace.** Use screenshots from `conductor-browser__screenshot`, recordings, brand logos and colours from the brand kit, and fonts (prefer local files or system fonts; remote fonts only load when the browser allowlist permits them). Reference everything with relative paths next to the HTML.
3. **Start from a template** in this skill's `assets/templates/` folder (copy it into your workspace; read them with `read_skill_file`):
   - `animated-screenshot.html`: a screenshot with a slow push-in, a highlight box and a caption per step.
   - `title-card.html`: a brand title card / end card with a CTA.
   - `kinetic-captions.html`: captions timed with `data-start` / `data-end` for voice-over or silent autoplay.
   Set the canvas to the frame size (`html, body { width: 1080px; height: 1920px; margin: 0; overflow: hidden }`) and time everything with `animation-delay` / `animation-duration` in ms, so the beats map to the storyboard.
4. **Preview cheaply first**: render at low fps (`fps: 10`) or as `png-frames` with a short `durationMs`, then look at a few frames. Fix overlaps, cut-off text and timing before the final render.
5. **Render each aspect ratio** you need at the final settings, usually 30 fps:
   - 9:16 → 1080×1920 (Shorts, Reels, TikTok)
   - 1:1 → 1080×1080
   - 4:5 → 1080×1350 (LinkedIn and Instagram feed)
   - 16:9 → 1920×1080 (YouTube, landing pages)
   Lay each ratio out on its own; do not crop a 16:9 render into a 9:16 one.
6. **Post-produce** (`video-post-production` skill, when ffmpeg is installed): add music or voice-over, burn in captions or ship an SRT, join segments and normalise loudness. Without ffmpeg, deliver the rendered files as they are and list what was not done.
7. **Deliver**: attach each render as an artifact, with a manifest giving the file, dimensions, duration, fps and tool (`conductor-browser render_video`), plus the source HTML so the piece can be re-rendered.

## Craft rules

- Motion should explain, not decorate: one movement at a time, eased (`cubic-bezier(.2,.7,.2,1)` for entrances, `ease-in` for exits), 300–700 ms per transition, and a 1–2 s hold on anything the viewer must read.
- Text: at least 48 px on 1080-wide frames, high contrast, at most about 8 words per line, inside platform safe areas (keep 160 px clear at the top and bottom of 9:16).
- Label animated screenshots honestly: a moving screenshot is not a screen recording. Never invent UI, features, customers, logos, metrics or testimonials; only show what exists and is approved.
- Loops (landing pages): make the last frame match the first.

## Verify

- Frames sampled from the start, middle and end look right at full size: no clipped text, no missing images (the tool lists broken images and page errors in `notes`).
- The duration, dimensions and format match the brief for every deliverable.
- All claims are true and approved. The piece goes back for review: it is never published from here.
