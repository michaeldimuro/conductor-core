---
name: motion-graphics
description: Produce motion graphics and ad creative by writing an HTML/CSS animation and rendering it frame by frame with conductor-browser render_video. Covers bold statements, data visualisation, product footage composited in device frames with push-ins and callouts, explainer diagrams, animated screenshots, title and end cards, kinetic captions, and mixing them with recorded footage into ads in every aspect ratio. Use whenever a brief needs video and no generated or recorded footage is wanted, the credit budget is zero, or a screenshot or graphic should move.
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
3. **Start from a template** in this skill's `assets/templates/` folder (copy it into your workspace; read them with `read_skill_file`):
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

## Ad creative: mixing footage and motion graphics

An ad makes a pitch; a screen recording only shows a page. Build ads from a mix of scene types, and give each beat the type that sells it best:

| Scene type | Use it for | Built with |
|---|---|---|
| Bold statement | the hook (first 1–2 s), a claim, a turn ("Here is the difference") | `bold-statement.html` |
| Product internals | what the customer actually gets: the product in use, the workflow, the output | `record_start` footage of the real app (a demo workspace with sample data), shown in `product-showcase.html` with push-ins and callouts |
| Data visualisation | results, comparisons, scores, cost or time | `data-viz.html`, with sourced numbers or an on-screen "Sample data" label |
| Explainer graphic | a process the camera cannot show (how scoring works, what is measured) | an HTML diagram that builds step by step |
| Proof | a quote, logo or figure that is real and approved | a card; skip it if there is no real proof |
| CTA | the offer and what to do next | `title-card.html` as an end card |

Structure for a 20–40 s social ad: hook (bold statement, 0–2 s) → the problem in one line → the product internals, two or three beats, each with one callout → the result as data or output → the CTA. Change the picture every 1.5–3 s; a single shot longer than 4 s needs movement or a callout appearing.

- **Show the inside of the product, not the marketing site.** Prospects have already seen the landing page; it is at most a 1–2 s establishing shot. The internals (the assessment the candidate takes, the workspace, the scoring, the report) are what sell. Record them from a demo workspace with sample data, never real customers or candidates, and label sample data on screen.
- **Use motion graphics to fill the gaps:** to cover a jump between footage beats, to land a claim the footage implies, to show numbers the UI only lists, or to explain something that takes too long to show.
- **Composite rather than cut** when a detail matters: put the footage in `product-showcase.html` and push in on it with a callout, so the viewer knows where to look.
- **Data must be true.** Use real, sourced figures (list the source in the manifest), or a clearly labelled sample ("Sample data", "Illustrative", as in the product's own sample report). Never present made-up numbers as customer results.
- **One visual language:** the same brand background, type and accent across statements, charts, frames and cards, so the footage and graphics read as one piece.

## Craft rules

- Motion should explain, not decorate: one movement at a time, eased (`cubic-bezier(.2,.7,.2,1)` for entrances, `ease-in` for exits), 300–700 ms per transition, and a 1–2 s hold on anything the viewer must read.
- Text: at least 48 px on 1080-wide frames, high contrast, at most about 8 words per line, inside platform safe areas (keep 160 px clear at the top and bottom of 9:16).
- Label animated screenshots honestly: a moving screenshot is not a screen recording. Never invent UI, features, customers, logos, metrics or testimonials; only show what exists and is approved.
- Loops (landing pages): make the last frame match the first.
- Camera moves never cut text: at zoom z only 1/z of the frame width shows, so push in only on a block narrower than that and centre on it. For full-width UI, keep the zoom at 1–1.08 and use a callout instead. Check the edges of sampled frames for cut-off lines.
- Render camera moves and overlays at the final fps (30). Rendering at a low fps and converting up makes motion step.
- Transitions: a card that is joined to footage with a hard cut needs a clean first and last frame; one that dissolves into footage can end on its background. Build fades into the card's own animation when there will be no `xfade` in post-production.
- With a voiceover, time each beat to its line (the script's scene seconds, then the measured MP3 length), not the other way round.
- One look across the piece: the cards use the same background, type and accent as the product shown in the footage, so the cut from card to footage feels continuous.

## Verify

- Frames sampled from the start, middle and end look right at full size: no clipped text, no missing images (the tool lists broken images and page errors in `notes`).
- The duration, dimensions and format match the brief for every deliverable, and every segment of a joined video has the same dimensions.
- Colours, fonts and logo match the product's real brand (compare a frame with a screenshot of the site).
- All claims are true and approved. The piece goes back for review: it is never published from here.
