---
name: marketing-production-pipeline
description: How a marketing team turns a direction into publishable content in four handoffs. The lead sets the direction, the analyst sets the evidence baseline, the writer writes the copy and the video script, the content creator produces the media, and the lead runs QA and gets approval before anything is published. Use for any campaign, post, video, carousel or LinkedIn content, whichever of the four roles you hold.
---

## The pipeline

Every piece of marketing content goes through the same five stages, each with one owner and one handoff. No stage is skipped and nobody does another stage's job.

| # | Stage | Owner | Hands off |
|---|---|---|---|
| 1 | Direction | Marketing lead | Direction brief |
| 2 | Baseline | Growth analyst | Baseline: what to make, what not to make, and the evidence for it |
| 3 | Copy and script | Content writer | Post copy, video script with scene-by-scene voiceover, captions |
| 4 | Production | Content creator | Finished media package (video with voiceover, stills, cuts) |
| 5 | QA and approval | Marketing lead | Package and exact copy to the approver; publishes only once approved |

If your team names the roles differently, map them: the lead is whoever directs marketing, the analyst whoever measures it, the writer whoever owns copy, the creator whoever produces media.

## Stage 1: Direction (lead)

Open one parent issue per campaign or content batch with the **direction brief**:

- Objective and the one metric that says it worked (with its time window).
- Audience: who, the problem they have, what they believe today.
- Channel(s) and formats (e.g. LinkedIn: 1 native vertical video + 2 text/image posts).
- The message in one sentence, the call to action and its exact tracked link.
- Constraints: claims that need evidence, approvals that apply, deadline, budgets (ElevenLabs characters, generation credits).
- For ads and videos: what of the product to show (the internals the customer gets, from a demo workspace with sample data, not the marketing site) and where that footage comes from, plus any reference videos to match (links or files: the writer and creator break them down with the `video-analysis` skill).

Then create the three child issues in one go, each with the lead as reviewer, in status **todo**, chained with `blockedBy`:

1. Baseline → analyst.
2. Copy and script → writer, `blockedBy` the baseline.
3. Production → creator, `blockedBy` the copy and script.

Leave them in todo: an issue with open `blockedBy` waits on its own, and Conductor wakes its owner the moment the issue it waits on is done. Never set a waiting stage to `blocked` by hand; that stops the automatic start and someone then has to clear it.

Put everything a stage needs in its issue body when you create it (the brief excerpt, inputs, constraints, capture targets, budgets), so nobody has to be told again later. Review every handoff before the next stage starts, with the review action: accept it, or reject it with all the fixes in one note.

## Stage 2: Baseline (analyst)

Establish what kind of content can and should be made, from evidence, before anything is written:

- **What has worked**: the top and bottom performers on this channel (impressions, engagement rate, clicks, signups), with sources and the time window. Say "unknown" where data is missing; never estimate.
- **Audience signal**: the questions, objections and words buyers actually use (sales notes, replies, comments, search terms).
- **Allowed claims**: the product facts and figures that are verified and where each comes from; claims that must not be made.
- **Figures for graphics**: the numbers a chart or stat card may show, each with its source, or the product's own labelled sample data (and the label to show).
- **Recommendation**: the format, length, hook pattern (the outcome buyers want most, in their own words, for a desire hook) and posting time to use, and what to avoid, each tied to a finding; one experiment to learn from this batch.

Deliver it as a short baseline document on the baseline issue. It is the writer's brief.

## Stage 3: Copy and script (writer)

Write everything the audience reads or hears, following the brief and the baseline. The creator does not write or change copy.

- **Post copy** for each post: the exact text as it will be published, with the CTA and tracked link, and alt text for each visual.
- **Video script**: one continuous narration, written to be spoken fast and with energy, then broken into beats. The creator voices the narration in one take and builds the video on it in HyperFrames, to the ad standard below. When the brief names a reference video, break it down first (`video-analysis`) and match its pace and shape, not its words:

  **The narration.** Spoken, conversational and punchy: short sentences, "you", concrete numbers, no corporate phrasing. About 4 words a second (a 45 s ad is about 180 words). Tell a story, not a feature list:
  1. Hook (0–3 s): a desire hook, often as a question ("Four finalists, one offer: who actually uses AI well?").
  2. The wrong answers or the pain, fast ("Not the résumé. Not the interview. Everyone says they use AI.").
  3. "Picture this": a concrete scenario with numbers and a relatable character (a clearly framed scenario or labelled sample data).
  4. The turn: the moment it clicks, ideally one quotable line.
  5. The product doing it, as steps or a before and after, with proof (real figures or labelled sample data).
  6. A punchline, then the CTA.

  **The beats**, in this table (the creator builds one card per beat; a beat lasts 2–4 s):

  | beat | starts on the word | card: what the product UI shows | moves on cue | highlight words | narration |
  |---|---|---|---|---|---|
  | 1 | Four | finalists list: 4 sample candidates, "1 offer" badge | rows pop in one by one; badge pulses on "offer" | AI | Four finalists. One offer. Who actually uses AI well? |
  | 2 | Give | "same conditions" card: task, model, budget | each row appears as it is named | same | Give every finalist the same real task, the same model, the same budget. |
  | 3 | Sam | token-budget meter for one candidate | count to 1,000,000 tokens; bar fills to half; "10:00" appears on "minutes" | half | Sam burns half the budget in ten minutes. |

  Every beat names the product screen it is rebuilt from, so the card shows real labels. Mark one or two beats as light scenes for contrast. Name the voice ("energetic, warm, mid-30s, American").
- **Captions**: the script's lines are the caption text; most social video autoplays muted, so captions are always burned in or shipped as SRT.

### Hooks: the desire hook

The first line of every video and post is a hook, and it decides who keeps watching. Write desire hooks, not info hooks:

1. **Lead with the outcome the viewer wants**, not with information. An info hook teases tips or secrets ("3 ways to test AI skills in interviews"); it draws curious viewers who rarely buy. A desire hook names a result the buyer secretly wants ("Here's how to know which finalist actually uses AI well, before you make the offer"); it draws the people who have the problem. Be specific: a concrete result, a number, a timeframe.
2. **Tie the outcome to a relatable character**: the viewer ("you"), the buyer's situation ("a hiring manager with four finalists and one offer"), or a third party. A character makes the outcome feel real.
3. **Leave the how unanswered in the hook.** When the path to the outcome isn't obvious, the rest of the video (and the product) is what they want.

Truth still rules: the outcome must be one the product verifiably delivers, from the baseline's allowed claims. A third party is a real customer with written approval, or clearly framed as a scenario ("Picture…") or labelled sample data; never invent a named person's results. Write two or three candidate hooks and mark the one you recommend; the lead picks.

**Script shape that follows a desire hook**: the hook (outcome + character, 0–3 s) → the method named, if there is one → numbered steps, each shown with a weak and a strong example or a before and after → proof (a real result, or the product producing one) → the CTA. Number the steps on screen so the viewer always knows where they are.

Every claim must come from the baseline's allowed claims. Hand the copy and script to the lead for review; once accepted it is frozen: later changes go back through the writer.

## Stage 4: Production (creator)

Produce the media from the accepted script, exactly, with the plugins attached to you (the Plugins page lists them):

| Job | Tool | Skill |
|---|---|---|
| Study a reference video | yt-dlp, ffmpeg, Whisper | `video-analysis` |
| Real product screens, as reference for the scenes or as footage | Conductor's browser | `browser-video-capture` |
| Voiceover | ElevenLabs (`conductor-voice__voiceover`, delivery energetic) | `video-post-production` |
| Word timings and captions | Whisper | `whisper-captions` |
| Motion graphics: the scenes, kinetic captions, data, transitions | HyperFrames | `hyperframes`, `hyperframes-registry`, `media-use`, `hyperframes-cli` |
| Cuts, joins, mix, loudness, formats | ffmpeg | `video-post-production` |

- Build the video as a HyperFrames composition timed on the narration's Whisper transcript, to the ad standard below. Start from the `hyperframes` skill's work loop and use registry blocks before hand-building a visual. Rebuild the product's screens as scenes from the real app (its labels, figures and labelled sample data); recordings are reference, or footage placed inside a scene.
- Run HyperFrames, Whisper and yt-dlp with `conductor-plugins__run`; never through npx or an install of your own.
- Voiceover: voice the narration word for word in one take. Never write, reword or extend the script; if a line reads badly aloud or does not fit its beat, raise it on the issue with a suggested fix and wait for the writer.
- Check with `hyperframes check --json` and `snapshot` frames, render, then finish with ffmpeg (audio, loudness, formats).
- Deliver the package with a manifest (files, sizes, durations, tools and versions, voice id, characters billed), the HyperFrames project, the measured standard (words per second, contact sheet) and the frames you checked.

## The ad standard

Taken from the reference ads the owner approved. An ad that misses one of these goes back.

| | Standard | Not acceptable |
|---|---|---|
| Voice | energetic, 3.5–4.5 words a second, one continuous narration | a flat read at about 2 words a second, or one stilted clip per slide |
| Picture | something new every 2–3 s (a new scene, a row popping in, a number counting, a click); nothing ever still | a card or screenshot held 4–6 s with nothing moving |
| Captions | kinetic, word by word on the Whisper timings, key words highlighted in the brand accent, large and inside safe areas | small subtitles along the bottom, or none |
| Visuals | purpose-built scenes rebuilt from the real product, simplified to what the line needs, readable at phone size | raw screenshots or recordings shrunk into the frame, empty space |
| Cause and effect | the voice says a number and it counts up; names an action and the cursor clicks it | picture and words unrelated |
| Rhythm | dark scenes with one or two light ones; the accent only on what matters | one static colour field |
| Length | 30–60 s, as long as the story needs | — |

Measure before handing in: `wordsPerSecond` from the Whisper transcript, a contact sheet at two frames a second with a change at least every 3 s (`video-analysis` measure script), captions landing on the spoken words, text readable with the frame shrunk to 360 px wide.

## Stage 5: QA and approval (lead)

Check the package against the brief: message, brand, formats, captions, claims (each traceable to the baseline), CTA and link. The script opens on a desire hook (an outcome the buyer wants, tied to a character, not a tip or teaser); send back any that opens on information. Hold the video to the ad standard above (measure it, do not eyeball it): an energetic voice at 3.5 words a second or faster, word-timed kinetic captions, something new on screen every 2–3 s, readable purpose-built scenes, and nothing still. Send back anything that plays like slides or a screen recording. Watch the whole video at full size and check that it shows the product's internals as planned (not just the marketing site), that no frame cuts text off at its edges, that motion is smooth, that sample data is labelled, and that the voice and captions land on their scenes. Then send the approver the exact copy and the final assets together. Publishing happens only after explicit approval of that exact copy and those assets, through the normal publishing process. Record what was published, where and when, and hand the post-publication numbers back to the analyst for the next baseline.

## Working on the issues: quiet, by status

Every comment that @mentions someone starts a paid run for them. Handoffs move by status, not by mentions:

- Finishing a stage: attach the work, post **one** handoff comment (what is attached, what changed, open questions), and submit it for review. That wakes the lead; do not also @mention them.
- Accepting a stage (review action) closes it, and the next stage's owner is woken automatically. Rejecting returns it to its owner with your note. Neither needs a comment or a mention.
- When all children are done, the parent's owner is woken automatically.
- @mention someone only to ask for an action they would not otherwise be woken for, such as a question on a line or a missing input. Never @mention to acknowledge, confirm, thank, agree or restate; if you have nothing new to add, add nothing.
- Do not comment on another stage's issue unless you are asked a question there.
- A blocker only the owner can clear (billing, access, approval): block the issue once with the reason; do not repeat it in comments.

## Rules for everyone

- One owner per stage. If you are asked to do another stage's work, hand it to its owner through the lead instead.
- Nothing is published, posted, scheduled or sent externally before stage 5 approval.
- Truth: no invented customers, results, figures or features. Every claim traces to the baseline.
- Keep the work on the issues: briefs, baselines, scripts, packages and decisions live there, not in private notes.
