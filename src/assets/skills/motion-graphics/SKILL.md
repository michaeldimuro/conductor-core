---
name: motion-graphics
description: Produce motion graphics and ad creative by writing an HTML/CSS animation and rendering it frame by frame with conductor-browser render_video. The house style for ads is the UI story, fast energetic narration with word-timed kinetic captions over purpose-built product UI cards that animate on cue. Also covers data visualisation, bold statements, product footage in device frames, title and end cards, in every aspect ratio. Use whenever a brief needs video and no generated or recorded footage is wanted, the credit budget is zero, or a screenshot or graphic should move.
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

## Brand first (required)

Every graphic uses the brand of the product it is about, never a palette you made up.

1. Use the org's brand guide or brand skill if it has one.
2. Otherwise read the brand from the product itself: `conductor-browser__navigate` to the product's site or app, then `conductor-browser__devtools` with `panel: "brand"`. It returns the CSS colour and font tokens, the page background, the heading and body text styles, the primary button, the fonts that loaded (with their stylesheet URL) and the logo (often inline SVG; save it as `logo.svg` next to your HTML).
3. Write those values into the template's `:root` variables (`--bg`, `--fg`, `--muted`, `--accent`, `--accent-ink`, `--font-display`, `--font-body`) and link the same font stylesheet. Match the site's light or dark mode, its button shape and its heading weight and letter-spacing.
4. Check a preview frame side by side with a screenshot of the site: the card should look like it belongs on that page. If the brand font did not load (it falls back to a system font), fix that before the final render.

## Steps

1. **Storyboard** the beats: what is on screen in each second, the on-screen text (short, readable at phone size), the aspect ratio(s) and the total length. Keep to 6–30 s for social and one idea per beat.
2. **Gather assets into the workspace.** Use screenshots from `conductor-browser__screenshot`, recordings, and the logo, colours and fonts from the brand step (remote fonts only load when the browser allowlist permits them). Reference everything with relative paths next to the HTML.
3. **Start from a template** in this skill's `assets/templates/` folder (copy it into your workspace; read them with `read_skill_file`). For any ad or social explainer, start from `ui-story.html` (see "Ad creative: the house standard"):
   - `ui-story.html`: the house style for ads. Word-timed kinetic captions over purpose-built product UI cards that float in 3D and react on cue (counts, fills, toggles, typing, strikes, a clicking cursor).
   - `animated-screenshot.html`: a screenshot with a slow push-in, a highlight box and a caption per step.
   - `title-card.html`: a brand title card / end card with a CTA.
   - `kinetic-captions.html`: captions timed with `data-start` / `data-end` for voice-over or silent autoplay.
   - `bold-statement.html`: a hook or claim in big kinetic type, word by word, with a highlighted phrase.
   - `data-viz.html`: a headline, a counting number and an animated bar chart driven by a `DATA` block, with an on-screen data label.
   - `product-showcase.html`: real product footage inside a device frame, with a camera that pushes in and callouts on cue.
   Set the canvas to the frame size (`html, body { width: 1080px; height: 1920px; margin: 0; overflow: hidden }`) and time everything with `animation-delay` / `animation-duration` in ms, so the beats map to the storyboard.
4. **Preview cheaply first**: render at low fps (`fps: 10`) or as `png-frames` with a short `durationMs`, then look at a few frames. Fix overlaps, cut-off text and timing before the final render.
5. **Render each aspect ratio** you need at the final settings, usually 30 fps:
   - 9:16 → 1080×1920 (Shorts, Reels, TikTok)
   - 1:1 → 1080×1080
   - 4:5 → 1080×1350 (LinkedIn and Instagram feed)
   - 16:9 → 1920×1080 (YouTube, landing pages)
   Lay each ratio out on its own; do not crop a 16:9 render into a 9:16 one.
   Everything that ends up in one video (title card, footage, end card) is the same size and aspect ratio. A 9:16 piece needs 9:16 footage: record it with `record_start { aspect: "9:16" }` (see `browser-video-capture`), never a 16:9 clip padded or shrunk into the frame.
6. **Post-produce** (`video-post-production` skill, when ffmpeg is installed): add music or voice-over, burn in captions or ship an SRT, join segments and normalise loudness. Without ffmpeg, deliver the rendered files as they are and list what was not done.
7. **Deliver**: attach each render as an artifact, with a manifest giving the file, dimensions, duration, fps and tool (`conductor-browser render_video`), plus the source HTML so the piece can be re-rendered.

## Footage inside a graphic

`render_video` steps every `<video>` element frame by frame with the animation, so recorded footage can sit inside a motion graphic: in a device frame, behind callouts, split-screen against another clip, or under a headline. Set `data-start` (ms on the timeline when it starts, default 0), `data-from` (seconds into the clip, default 0) and `data-rate` (speed, default 1). The clip holds its first frame before it starts and its last frame after it ends. Use WebM (VP9), which `record_start` writes; this browser cannot decode H.264 MP4, so convert one first (`ffmpeg -i in.mp4 -c:v libvpx-vp9 -b:v 0 -crf 30 out.webm`). The tool lists any clip that fails to load in `notes`.

## Ad creative: the house standard

Ads and social explainers are built as a **UI story** (`ui-story.html`): a fast, lively voiceover carries a story, and every line is illustrated by a purpose-built product UI card that reacts to what is being said. Screen recordings and slide-like cards with text on them are not ads; a viewer scrolls past a still frame in under a second.

What the standard looks like, by the numbers (measured from the reference ads the owner approved):

| | Standard | Not acceptable |
|---|---|---|
| Voice | `delivery: "energetic"`, 3.5–4.5 words a second (the voiceover tool reports `wordsPerSecond`), one continuous narration | a flat read at about 2 words a second, one stilted file per slide with silence between |
| Picture | something new every 2–3 s: a new card, a new row, a click, a number counting; the card always floats a little | a card or screenshot held 4–6 s with nothing moving |
| Captions | kinetic, at the top, built word by word on the voice's word timings, next word in grey, key words in the accent pill | small subtitles along the bottom, or none |
| Visuals | a UI card designed for the line, from the real product (its labels, components, figures or labelled sample data), simplified to the 3–6 rows the line needs, text 30 px or larger at 1080 wide | raw screenshots or recordings shrunk into the frame, with unreadable text and empty space |
| Cause and effect | when the voice says a number it counts up; when it names an action the cursor clicks it; when it says something stopped working, a row strikes through | the picture and the words unrelated |
| Rhythm | dark scenes with one or two light scenes for contrast; the accent colour only on the words and things that matter | one static colour field throughout |
| Length | 30–60 s, as long as the story needs and no longer | — |

How to build one:

1. **Voice first.** Voice the accepted script with `conductor-voice__voiceover` (`delivery: "energetic"`, one `text` for the whole narration). It writes `<name>.words.json` next to the MP3. If `wordsPerSecond` is under 3.5, send the script back for tightening, or re-voice with `speed` up to 1.15; never stretch the picture to cover a slow read.
2. **Design the cards.** One `<template>` per beat in the script. Build each from the real product: read its screens (record or screenshot the demo workspace; `devtools` panel `brand` for colours and fonts), then rebuild the part the line is about as an HTML card with the product's real labels and figures. Keep it to what the line needs, large and readable. Label sample data on the card.
3. **Cue the motion.** Inside each card, put `data-in`, `data-count`, `data-fill`, `data-toggle`, `data-type`, `data-strike`, `data-glow` and `data-cursor` on the elements, timed with `data-word` to the word that should trigger them. Aim for a cue every 1–2 s.
4. **Lay out the beats.** Paste the words file into `<script id="voice">`, list the highlight words, and set `BEATS` to the script's beat words. Add `light: true` to one or two beats for contrast.
5. **Render and mux.** Render at 1080×1920, 30 fps, for the narration's length plus 600 ms; mux the MP3 under it (video-post-production). Watch it through at full size before handing it in.

Other templates still have their place inside this style: `data-viz.html` for a chart beat, `bold-statement.html` for a type-only beat, `product-showcase.html` when a real recording is crisp and readable when zoomed (real motion in the product). The marketing site is never the subject of an ad. Data must be true: real, sourced figures (list the source in the manifest) or labelled sample data; never made-up customer results.

## Craft rules

- Motion should explain, not decorate: every movement is tied to something the voice says. Springy, eased entrances (300–700 ms), quick exits, and continuous gentle float so no frame is ever still. The viewer reads along with the voice, so nothing needs a long hold.
- Text: captions 72–90 px, card text 30 px or more on 1080-wide frames, high contrast, at most about 8 words per line, inside platform safe areas (keep 160 px clear at the top and bottom of 9:16).
- Label animated screenshots honestly: a moving screenshot is not a screen recording. Never invent UI, features, customers, logos, metrics or testimonials; only show what exists and is approved.
- Loops (landing pages): make the last frame match the first.
- Camera moves never cut text: at zoom z only 1/z of the frame width shows, so push in only on a block narrower than that and centre on it. For full-width UI, keep the zoom at 1–1.08 and use a callout instead. Check the edges of sampled frames for cut-off lines.
- Render camera moves and overlays at the final fps (30). Rendering at a low fps and converting up makes motion step.
- Transitions: a card that is joined to footage with a hard cut needs a clean first and last frame; one that dissolves into footage can end on its background. Build fades into the card's own animation when there will be no `xfade` in post-production.
- With a voiceover, time the picture to the voice's word timings (the `.words.json` file), not the other way round.
- One look across the piece: the cards use the same background, type and accent as the product shown in the footage, so the cut from card to footage feels continuous.

## Verify

- Frames sampled from the start, middle and end look right at full size: no clipped text, no missing images (the tool lists broken images and page errors in `notes`).
- For ads, measure it against the house standard: `wordsPerSecond` 3.5 or more; a contact sheet at 2 frames a second (`ffmpeg -i ad.mp4 -vf "fps=2,scale=180:-2,tile=10x6" sheet.png`) shows a change at least every 3 s and no stretch of identical frames; the captions sit on the spoken words; card text is readable with the frame shrunk to phone size (360 px wide).
- The duration, dimensions and format match the brief for every deliverable, and every segment of a joined video has the same dimensions.
- Colours, fonts and logo match the product's real brand (compare a frame with a screenshot of the site).
- All claims are true and approved. The piece goes back for review: it is never published from here.
