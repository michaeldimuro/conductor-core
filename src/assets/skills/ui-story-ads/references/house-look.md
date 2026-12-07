# The house look, measured

Measured frame by frame from the owner's reference ad: 720×1280, 78.6 s, 18 cuts. Sizes below are scaled to 1080×1920. Colours are the reference's roles. Take the hues from our brand (`DESIGN.md`) and keep the roles, the values and the proportions.

## Frame layout (1080×1920)

| Zone | Where | What |
|---|---|---|
| Caption | top of text at 270–300 px, block to about 430 px | the spoken line, centred, 1–2 lines |
| Hero | from about 500 px to at most 1400 px; 760–860 px wide (70–80%) | one product component, or one known outside app |
| Floor | below 1400 px | the glow or shadow the hero stands on; never text (platform UI covers it) |

Text and the product stay inside the vertical safe band (288–1248 px down, 120–888 px across) where they can. A hero card may run lower when only its decoration or a non-essential row sits below 1248 px.

## Captions

- Face: a heavy grotesk. Use the brand's display face if it has one, else Inter Display (bundled) at weight 700–800, tracking −3%.
- Size: 78–92 px, line height 1.05. At most 6 words a line and 2 lines on screen; one phrase at a time, switching on the phrase.
- Words not yet spoken show at about 40% ink (on dark: `#76767e`; on light: `#a9a49c`). Each word snaps to full ink on its Whisper start time. Nothing slides once landed.
- Exactly one accent word per phrase, at most: a filled rounded rectangle in the brand accent (radius 14 px, padding 0.08em 0.22em) with white text, landing with a 0.15 s scale from 0.9 and spring damping 0.75. Sometimes the cursor clicks it. Two highlighted words in one phrase is banned.
- On a light scene the ink is near-black (`#141416`) and the accent stays the same.

## The hero component

- **Real and dense.** It is a rebuilt piece of the real product, at 1.6–2× its real size, with the detail that makes it read as software, not a diagram:
  - a header (logo, section name, a status pill);
  - at least 4 real rows or fields: names with avatars or initials, amounts, status chips, timestamps;
  - axes and labels on any chart.
- **Text sizes.** UI text 20–28 px; a hero number 140–200 px.
- **Show, don't label.** "Same task, same model, same budget" as three labels is not a screen; the actual task panel showing the task, the model and the budget is.
- **Surface.**
  - Radius 24–28 px.
  - Border 1.5 px: white at 8% on dark, black at 6% on light.
  - Shadow on dark `0 40px 90px rgba(0,0,0,.5)`; on light `0 30px 70px rgba(30,20,10,.14)`.
- **Depth.**
  - Behind the hero, a second layer of related UI, blurred 10–14 px at 30–40% opacity: depth of field, not decoration.
  - Under the hero, a floor glow in the accent: a radial ellipse at 18–25% opacity, 120% of the card's width.
  - A small perspective tilt: arriving at `rotateX(8deg) rotateY(-6deg)` and settling to 2–3° over 0.6 s on `expo.out`. Never a spinning or tumbling card.
- **Acting on cue.** Every line the voice says is acted out on the component within about 0.2 s of the word:
  - a number counts up;
  - rows land with a 60 ms stagger;
  - a status chip flips;
  - a toggle switches;
  - a highlight moves to the row named;
  - a field fills;
  - the cursor clicks and the click causes the change on the same frame.
- **Cursor.** A macOS arrow 80–96 px tall. It enters from off-frame on a curve, and a click is a 0.08 s press to 92% scale. No click rings.

## Grounds and rhythm

- **Dark ground.** `#0a0a0d`, with a radial glow from the bottom centre in a warm tint of the accent at about 20%, reaching 70% of the width. Never a purple or navy field, and never a linear gradient (it bands).
- **Light ground.** Warm off-white `#f4f1ec`, with a soft grey floor shadow under the hero.
- **Rhythm.** About one light scene for every three or four dark ones. Use light for the turn: a revelation, a big number, an outside app.
- **Shots.** Median about 4.5 s, between 1.4 and 9 s. Within a shot, something changes every 1–2 s. Use 3–5 kinds of transition, each caused by something on screen: the card morphing into the next, the clicked thing becoming the next scene, a carry, a blur swap on one stage. A hard cut on a phrase boundary also counts.
- **Scene variety.** Use at least five kinds in a film:
  - the product panel;
  - a phone (lock screen with notifications, a chat thread);
  - a browser window on a known outside site;
  - one big number;
  - a list or comparison;
  - a small diagram (the product among its alternatives);
  - the end card.
  The same card frame on every beat is banned.

## Story and pace (for the writer and the creator)

- Typically 45–80 s, as long as the story needs, at about 4 spoken words a second.
- The reference's spine:
  1. a question hook with curiosity;
  2. "it's not X, not Y";
  3. "picture this", a relatable failure with concrete numbers;
  4. a character's line that changes everything (a quote);
  5. the reframe;
  6. the play, where the product proves it;
  7. the payoff line;
  8. the call to action.
- One real piece of data travels through the film, the way the reference's "$300 a month" does.

## SPEC.md starting lines

```text
OUTPUT:  HyperFrames, 1080 x 1920, 30 fps
LOOK:    dark ground #0a0a0d + accent floor glow 20%; light ground #f4f1ec; ink #ffffff / #141416; unspoken words 40% ink;
         one accent (brand) only on the highlighted word, the payoff and the end card; captions <display face> 800, 84 px, -3%;
         UI from the real product at 1.6-2x, text 20-28 px; cards radius 26 px, shadow 0 40 90 .5, blurred UI layer 12 px 35%
MOTION:  arrive expo.out 0.5-0.7 s; camera power2.inOut; exit power3.in 0.3 s; springs damping 0.75; rows stagger 60 ms;
         words switch on Whisper starts; cursor 88 px, click 0.08 s
BANNED:  (start from references/review.md)
```
