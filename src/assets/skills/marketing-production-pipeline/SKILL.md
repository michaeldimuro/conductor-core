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
| 4a | Look (video) | Content creator | Style frames: 3–4 finished stills beside the reference, the storyline and SPEC.md |
| 4b | Production | Content creator | Finished media package (video with voiceover, music and sound, stills, cuts) |
| 5 | QA and approval | Marketing lead | Package and exact copy to the approver; publishes only once approved |

If your team names the roles differently, map them: the lead is whoever directs marketing, the analyst whoever measures it, the writer whoever owns copy, the creator whoever produces media.

## Stage 1: Direction (lead)

Open one parent issue per campaign or content batch with the **direction brief**:

- Objective and the one metric that says it worked (with its time window).
- Audience: who, the problem they have, what they believe today.
- Channel(s) and formats (e.g. LinkedIn: 1 native vertical video + 2 text/image posts).
- The message in one sentence, the call to action and its exact tracked link.
- Constraints: claims that need evidence, approvals that apply, deadline, budgets (ElevenLabs characters, generation credits).
- For ads and videos: what of the product to show (the internals the customer gets, from a demo workspace with sample data, not the marketing site) and where that footage comes from, plus the reference video to match: attach the file (or link) to the writer's and creator's issues. For product ads the standard is the owner's approved UI-story reference (`ui-story-ads`); the writer and creator break it down with `video-analysis`.

Then create the child issues in one go, each with the lead as reviewer, in status **todo**, chained with `blockedBy`:

1. Baseline → analyst.
2. Copy and script → writer, `blockedBy` the baseline.
3. For a video, Look → creator, `blockedBy` the copy and script: the style frames, reviewed before anything is animated.
4. Production → creator, `blockedBy` the look (or the copy and script when there is no video).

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

  **The narration.** Spoken like a person telling a friend: short sentences, contractions, "you", concrete numbers, no corporate phrasing and no lists of nouns ("the same desk-role task, model, and budget" is a list; "everyone gets the same job, the same AI and the same budget, and you watch what they do with it" is speech). About 4 words a second; length follows the story, typically 45–80 s (180–320 words). Tell a story, not a feature list. The reference's spine:
  1. Hook (0–3 s): a desire hook as a question with the outcome in it ("Four finalists, one offer: how do you know who actually uses AI well?").
  2. The wrong answers, fast ("It's not the résumé. It's not the interview.").
  3. "Picture this": a relatable situation that fails, with concrete numbers and a character the buyer recognises (a clearly framed scenario or labelled sample data).
  4. The turn: the moment it clicks, as one quotable line someone says.
  5. The reframe: the insight in one or two sentences.
  6. The play: what to do instead, with the product proving each step on screen (real figures or labelled sample data).
  7. The punchline, then the call to action.
  One real detail travels through the whole script (a number, a name, a deadline) the way the reference's "$300 a month" does.

  **The beats**, in this table (the creator builds one scene per beat; a scene lasts 2–6 s and changes inside every 1–2 s):

  | beat | starts on the word | scene: the real screen or known app it shows | what changes on cue | the one highlight word | narration |
  |---|---|---|---|---|---|
  | 1 | Four | Tokenwise candidates list: 4 sample finalists with status chips, "1 offer" | rows land one by one; "1 offer" chip lands on "offer" | AI | Four finalists, one offer: how do you know who actually uses AI well? |
  | 2 | It's | a résumé page and an interview calendar invite (known apps) | "AI-proficient" on the résumé gets struck through | not | It's not the résumé. It's not the interview. |
  | 3 | Picture | phone lock screen: "Offer accepted" notification, then a Slack thread "she can't do the work" | notification drops in; thread messages land | three | Picture this: you hire the best talker, and three weeks later… |

  Every beat names the real screen it is rebuilt from, so the scene shows real labels. Mark one or two beats as light scenes for contrast. One highlight word per beat at most. Name the voice ("energetic, warm, mid-30s, American, sounds like a founder talking, not an announcer").
- **Captions**: the script's lines are the caption text; most social video autoplays muted, so captions are always burned in or shipped as SRT.

### Hooks: the desire hook

The first line of every video and post is a hook, and it decides who keeps watching. Write desire hooks, not info hooks:

1. **Lead with the outcome the viewer wants**, not with information. An info hook teases tips or secrets ("3 ways to test AI skills in interviews"); it draws curious viewers who rarely buy. A desire hook names a result the buyer secretly wants ("Here's how to know which finalist actually uses AI well, before you make the offer"); it draws the people who have the problem. Be specific: a concrete result, a number, a timeframe.
2. **Tie the outcome to a relatable character**: the viewer ("you"), the buyer's situation ("a hiring manager with four finalists and one offer"), or a third party. A character makes the outcome feel real.
3. **Leave the how unanswered in the hook.** When the path to the outcome isn't obvious, the rest of the video (and the product) is what they want.

Truth still rules: the outcome must be one the product verifiably delivers, from the baseline's allowed claims. A third party is a real customer with written approval, or clearly framed as a scenario ("Picture…") or labelled sample data; never invent a named person's results. Write two or three candidate hooks and mark the one you recommend; the lead picks.

**Script shape that follows a desire hook**: the hook (outcome + character, 0–3 s) → the method named, if there is one → numbered steps, each shown with a weak and a strong example or a before and after → proof (a real result, or the product producing one) → the CTA. Number the steps on screen so the viewer always knows where they are.

Every claim must come from the baseline's allowed claims. Hand the copy and script to the lead for review; once accepted it is frozen: later changes go back through the writer.

## Stage 4: Look and production (creator)

Produce the media from the accepted script, exactly, with the plugins attached to you (the Plugins page lists them). For an ad, follow `ui-story-ads` step by step: it holds the measured house look, the order of work, the sound recipe and the review.

| Job | Tool | Skill |
|---|---|---|
| Break down the reference | yt-dlp, ffmpeg, Whisper | `video-analysis` |
| Real product screens and brand tokens | Conductor's browser, `hyperframes capture` | `browser-video-capture`, `hyperframes` |
| Storylines, SPEC.md, style frames, the film | HyperFrames | `ui-story-ads`, `hyperframes`, `hyperframes-registry`, `media-use` |
| Voiceover (takes, picked, polished) | ElevenLabs (`conductor-voice__voiceover`, eleven_v4) | `ui-story-ads` (sound) |
| Music bed and sound effects | ElevenLabs (`conductor-voice__music`, `sound_effect`), HyperFrames' effects | `ui-story-ads` (sound) |
| Word timings and captions | Whisper | `whisper-captions` |
| Cuts, mix, loudness, formats | ffmpeg | `video-post-production` |

- **4a, the look.** Before anything is animated, hand in 3–4 finished style frames, each beside its reference frame (`ui-story-ads` `scripts/side_by_side.py`), with `STORYLINES.md` and `SPEC.md`. The lead accepts the look or rejects it here, where a change is cheap.
- **4b, the film.** Build to the accepted look and spec in HyperFrames, timed on the Whisper transcript of the chosen voiceover take, with music and effects. Run HyperFrames, Whisper and yt-dlp with `conductor-plugins__run`, never through npx or an install of your own.
- **The script is frozen.** Never write, reword or extend it. If a line reads badly aloud or does not fit its beat, raise it on the issue with a suggested fix and wait for the writer. Preparing the performance copy (numbers spelled as spoken, a tag or a pause) is yours; changing words is not.
- **Before handing in, review it yourself** (`ui-story-ads` `references/review.md`). Fix every P0. Write `REVIEW.md`.
- **Deliver the package:**
  - the render;
  - the HyperFrames project;
  - the side-by-side sheet;
  - the measurements (words per second, silences, loudness, `check` warnings);
  - a manifest: files, sizes, durations, tools and versions, voice id and take, characters billed for all takes, music and effects with their sources.

## The ad standard

The full standard is `ui-story-ads`; this is its summary. An ad that misses one of these goes back, however good its numbers.

| | Standard | Not acceptable |
|---|---|---|
| Story | a relatable situation, a turn, a reframe and the product proving the play | a feature list |
| Voice | sounds like a person telling a friend, energetic, about 4 words a second, one read picked from several takes | flat or announcer-like; per-scene clips stitched together |
| Sound | a music bed under the whole film, effects on visible actions, no gaps | silence between lines, voice alone |
| Picture | dense, real product screens and known outside apps, with depth, acting out every line; a change every 1–2 s inside each scene | boxes, labels and grey bars; the same card on every beat |
| Captions | big, at the top, words turning from grey to white as spoken, one accent word | a highlight on every keyword, small subtitles |
| Rhythm | near-black scenes broken by warm light ones; at least five kinds of scene | one colour field throughout |
| Length | 45–80 s, as long as the story needs | padding, or a story cut short |

## Stage 5: QA and approval (lead)

Check the package against the brief: message, brand, formats, captions, claims (each traceable to the baseline), CTA and link. The script opens on a desire hook (an outcome the buyer wants, tied to a character, not a tip or teaser); send back any that opens on information. Judge the video against the reference, then measure it (`ui-story-ads` `references/review.md`). Put it beside the reference (`scripts/side_by_side.py`) and answer the questions there at phone width. Reject any cut with an open P0, such as a banned item, a frame a stranger could not read as software, silence, or a stitched or flat voice, however well it meets the numbers. The numbers (words per second, loudness, `check` warnings) are necessary, never sufficient: a cut that passes them can still be dull, and dull goes back. Review the style frames (stage 4a) the same way, before anything is animated. Send back anything that plays like slides or a screen recording. Watch the whole video at full size and check that it shows the product's internals as planned (not just the marketing site), that no frame cuts text off at its edges, that motion is smooth, that sample data is labelled, and that the voice and captions land on their scenes. Then send the approver the exact copy and the final assets together. Publishing happens only after explicit approval of that exact copy and those assets, through the normal publishing process. Record what was published, where and when, and hand the post-publication numbers back to the analyst for the next baseline.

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
