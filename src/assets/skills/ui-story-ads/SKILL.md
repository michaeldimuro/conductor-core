---
name: ui-story-ads
description: Make and judge a UI-story ad, the house standard for product video. A vertical film where an energetic narration tells a relatable story, word-timed captions sit at the top, and below them dense, realistic product screens act out every line, over a music bed with sound on every action. Holds the measured house look, the order of work with its review gates, the sound recipe, the banned list and the side-by-side review against the reference. Use for any ad, promo or social product video, as the creator building it in HyperFrames or as the lead reviewing it.
---

# UI-story ads

The standard is the reference ad the owner approved (the "Duebird" ad: ask for the file on the issue if it is not attached). Everything here was measured from it. Our ads fail when they are good motion around nothing: abstract cards, placeholder bars, a feature list read in a flat voice over silence. They succeed when a stranger follows a story and the product's real screens prove each line.

HyperFrames' own skills (`hyperframes`, `hyperframes-registry`, `media-use`) are the craft manual: follow them. This skill decides what they leave open (the look, the gates, the sound, the bar), and where the two differ, this one wins, because it carries the owner's reference. HyperFrames bans glow, dark grounds and tilted UI by default; our reference uses a near-black ground with a warm floor glow, a light warm ground, and a small tilt. Write those into `SPEC.md` on purpose (`references/house-look.md`).

## The order of work

Each step leaves a file in the project. A step skipped is a reason to reject.

1. **Reference breakdown.** Run `video-analysis` on the reference (measure, contact sheet, transcript). Put the reference in the project as `ref/reference.mp4` so HyperFrames can compare against it (`snapshot --against`). Read `references/house-look.md` next to the contact sheet.
2. **Real screens.** Capture the product's real screens for every beat from the demo workspace (`browser-video-capture` screenshots, or `hyperframes capture <url> --json` for public pages). Take tokens (colours, fonts, logo) from the capture or the brand guide into `DESIGN.md`. Nothing on screen is invented: names, figures and labels come from the capture or the script, and sample data is labelled.
3. **Three storylines, then one** (`hyperframes` `references/story.md`). The script is given and frozen, so the storylines differ in world, device and form, not in words. Recommend one in `STORYLINES.md`.
4. **SPEC.md** (`references/spec.md` in the hyperframes skill): every adjective as a number, starting from `references/house-look.md`; the BANNED line starts with this skill's banned list.
5. **Style frames: the gate.** Build 3–4 key shots as finished stills: the hook, one product proof, the payoff, the end card. Render them (`snapshot --at`) and put each beside the matching reference frame (`scripts/side_by_side.py`, or `snapshot --against ref/reference.mp4`). Hand these in for review before animating anything. If they do not hold up next to the reference at phone width, the film will not either.
6. **Build.** One scene per sub-composition. Use registry blocks before hand-building (transitions, captions, counters, cursor). Time every cue on the Whisper transcript of the final voiceover.
7. **Sound** (`references/sound.md`): one natural voiceover take picked from several, a music bed under the whole film, and effects on visible actions.
8. **Review** (`references/review.md`): `check --json`, where every craft warning is fixed or justified; `snapshot --review`; the side-by-side sheet; the measurements. Write `REVIEW.md`.
9. **Render and finish** with ffmpeg (`video-post-production`), then measure the render again.

A build takes time: plan on several hours for a 45–75 s film, not one pass. If the run ends before the film is good, hand in what is finished with the open P0 and P1 lines instead of shipping it as done.

## The bar, in one breath

A big tight caption near the top shows 2–6 words. Each word turns from grey to white as it is spoken, and one word carries the accent. Below it, one dense real product component at three quarters of the frame width floats with depth, acting out the line. The scene changes every 2–6 s, and within a scene something changes every 1–2 s: rows land, a number counts, a toggle flips, the big cursor clicks. Near-black scenes are broken by warm light ones. Known outside apps (a phone's lock screen, a chat, a payments dashboard, a launch site) ground the story. The voice sounds like a person telling a friend, over music that never stops. The end card is performed.

## Files here

- `references/house-look.md`: the measured look and layout, as numbers to copy into `SPEC.md`.
- `references/sound.md`: voice, takes, polish, music, effects and the mix, with ffmpeg chains.
- `references/review.md`: the banned list, the review questions, P0 rules and how the lead judges.
- `scripts/side_by_side.py`: `python3 side_by_side.py ref.mp4 cut.mp4 --out sbs.png` puts the reference and the cut side by side at the same share of their length.
