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
- **Recommendation**: the format, length, hook pattern and posting time to use, and what to avoid, each tied to a finding; one experiment to learn from this batch.

Deliver it as a short baseline document on the baseline issue. It is the writer's brief.

## Stage 3: Copy and script (writer)

Write everything the audience reads or hears, following the brief and the baseline. The creator does not write or change copy.

- **Post copy** for each post: the exact text as it will be published, with the CTA and tracked link, and alt text for each visual.
- **Video script**, scene by scene, in this table (the creator builds the video from it, and the line ids name the voiceover files):

  | id | seconds | on screen (visual) | on-screen text | voiceover line |
  |---|---|---|---|---|
  | scene-1 | 0–3 | title card | Hire for AI skill | Hiring for AI skills? |
  | scene-2 | 3–9 | site, scroll to the example session | Same task, same model | Tokenwise gives every candidate the same task… |

  Voiceover runs at about 2.5 words per second, so a 6 s scene holds about 15 words. Mark the scenes that cut directly and any that need a transition, and why (see video-post-production). Name the voice style you want (e.g. "warm, confident, mid-pace, American").
- **Captions**: the script's lines are the caption text; most social video autoplays muted, so captions are always burned in or shipped as SRT.

Every claim must come from the baseline's allowed claims. Hand the copy and script to the lead for review; once accepted it is frozen: later changes go back through the writer.

## Stage 4: Production (creator)

Produce the media from the accepted script, exactly:

- Footage with `browser-video-capture`, graphics and cards with `motion-graphics`, in the brand and the formats in the brief.
- Voiceover: voice the script's lines word for word with `conductor-voice__voiceover` (`lines`, one file per scene id), using the voice style asked for (`list_voices`). Never write, reword or extend the script; if a line does not fit its scene or reads badly aloud, raise it on the issue with a suggested fix and wait for the writer.
- Edit with `video-post-production`: cut each scene to its voiceover line, choose cuts or transitions per the script, mix the voice, burn in the captions.
- Deliver the package with a manifest (files, sizes, durations, tools, voice id, characters billed) and frames you checked.

## Stage 5: QA and approval (lead)

Check the package against the brief: message, brand, formats, captions, claims (each traceable to the baseline), CTA and link. Then send the approver the exact copy and the final assets together. Publishing happens only after explicit approval of that exact copy and those assets, through the normal publishing process. Record what was published, where and when, and hand the post-publication numbers back to the analyst for the next baseline.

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
