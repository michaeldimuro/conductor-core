# Reviewing a UI-story ad

Measurements catch what is broken; they do not catch what is dull. An ad that passes every number can still be rejected, and one was: round 6 of #223 met the checklist (cards filled the frame, text was 68 px or more, something moved every 2.3 s, −14.2 LUFS), and the owner called it "nothing captivating about it". Judge against the reference first, the numbers second.

## 1. Side by side, at phone width

`python3 scripts/side_by_side.py ref.mp4 cut.mp4 --out sbs.png --moments 8` (or `hyperframes snapshot --against ref.mp4`). Look at each row and answer plainly:

- Would a stranger scrolling past stop for the right frame as quickly as for the left?
- Is the right frame as dense and as real, readable as software, with names, figures, states? Or is it boxes and labels?
- Does the right frame have depth (a layer behind, a glow or shadow under, a slight tilt), or is it flat?
- Is there a light scene where the reference has one?

Any "no" is a P0.

## 2. Banned (each is a P0)

Taken from our own rejected cuts and from HyperFrames' generated-film tells:

- grey bars, empty boxes or lorem lines in place of real text and data;
- the same card frame or layout on every beat; every scene entering the same way;
- a purple, navy or single-colour field as the ground for the whole film; no light scene;
- more than one highlighted word in a phrase; pills on every keyword; caption words that slide or shrink after landing;
- a component under 60% of the frame width, or small UI floating in an empty frame;
- abstract labels standing in for a screen ("same task / same model / same budget" as three boxes);
- a feature list instead of a story; a line that names a feature without a screen proving it;
- silence: a gap over 0.25 s that is not a deliberate beat; no music bed;
- a voiceover stitched from per-scene files, or one that sounds read rather than told;
- a cursor that clicks nothing, click rings, bounce on UI, floating or breathing loops;
- the logo docked in a corner; an end card that only fades in.

## 3. The questions (from HyperFrames' review, with our bar)

- Describe each beat frame in one sentence as a stranger would. If you have to explain what an object is, that is a P0.
- Cover the words: do the pictures alone still tell the story?
- Cover the pictures: does the narration alone hold attention?
- Does each shot cause the next?
- Is something changing within every 2 s, and does every change land on the word that says it?
- Can every line meant to be read be read at 360 px wide?
- Count the kinds of scene: at least five.
- Count the transitions: 3–5 kinds, each with a cause.

## 4. The measurements (necessary, not sufficient)

- 3.5–4.5 words a second, from the Whisper transcript.
- No silences, apart from deliberate ones.
- −14 LUFS (±1), true peak −1 dBTP or below.
- `check --json`: 0 errors; every craft warning fixed or justified in `REVIEW.md` (`line_unread`, `dead_stretch`, `text_below_floor`, `first_frame_empty`, `film_silent`, `outside_safe_zone`).
- The first frame is the hook, never black and never a logo.

## 5. Notes and the verdict

- **Write each note** as one line: `t=12.4s · where · problem → exact change · what stays`. Rank each P0, P1 or P2.
- **The lead rejects any cut with an open P0, however good its numbers.** The rejection gives every P0 and the P1s worth fixing in one note, with the side-by-side sheet attached.
- **Never score out of 10.**
- **What to praise.** Name what already matches the reference, so it is kept.
- **Style frames.** Review them the same way, and reject at the style-frame gate rather than after a full build.
