# Sound: voice, music, effects, mix

The reference never goes silent: in 78 s there is one gap of more than a quarter of a second. Our rejected cut had nine. A voice that sounds like a person, over a bed that never stops, with a sound on what moves, is half of what makes it feel produced.

## The voice

The writer's script is frozen. You choose how it is performed.

1. **Model and voice.**
   - Use `conductor-voice__voiceover` with `model: "eleven_v4"`, the default and ElevenLabs' most natural model.
   - Pick a voice whose own samples already sound upbeat and conversational, a person talking to a friend, not an announcer. Find candidates with `conductor-voice__list_voices` (social and conversational voices such as Brian, Liam, Jessica, Sarah, or the voice the brief names).
   - Audition up to three on the hook line alone (a few hundred characters) before voicing the whole script.
2. **Text as spoken.** Prepare a performance copy of the script, without changing a word of its meaning:
   - Spell out numbers the way they are said ("six hundred ninety-six thousand", or the script's own rounding). Spell out symbols and acronyms the way they are said.
   - On v4, add at most one audio tag per beat, from `[excited]`, `[curious]`, `[confident]` and `[warm]`.
   - Use CAPS on at most one or two key words, and an ellipsis for a real pause, such as before the call to action.
   - Keep the original wording for captions and the SRT.
3. **One narration, several takes.** Voice the whole script in one call as `text` with `takes: 3`. Never use `lines` (one file per scene) for an ad: each file restarts its intonation and the joins sound robotic.
4. **Pick the take.**
   - Transcribe each take with Whisper (`whisper-captions`). Reject any take that misreads a word, speaks a tag aloud, rushes the ending or clips a word.
   - Of the rest, keep the one with the most life in it that fits the length (3.5–4.5 words a second).
   - Record the voice, the take and the characters billed, all takes included, in the manifest.
5. **Polish** (ffmpeg, on the chosen take):
   `highpass=f=80,equalizer=f=250:t=q:w=1:g=-2,equalizer=f=3500:t=q:w=1:g=2,deesser=i=0.4,acompressor=threshold=-18dB:ratio=3:attack=5:release=80:makeup=3`

## Music

- **Every ad gets a bed under the whole film.** The owner's track comes first, if one is given. Else generate one with `conductor-voice__music`. Describe feel, tempo and arc, not the subject: "confident minimal electronic pulse, 118 bpm, warm sub bass, lifts at the turn, clean ending". Make it about 3 s longer than the film, enter on a strong bar, and end on a bar under the end card.
- **If music generation is refused** (the API key lacks the music permission), say so on the issue in one line and ask the lead to have the owner enable it. Do not deliver a silent ad as finished.
- **Let the music act out the story.** It sits back during the failure, opens at the turn, and lifts into the payoff.

## Effects

- **Start with HyperFrames' free effects**, from the `media-use` skill folder `audio/assets/sfx/`: click, click-soft, pop, whoosh, whoosh-short, whoosh-cinematic, riser, impact-bass, key-press, notification, sparkle. Generate others with `conductor-voice__sound_effect` only when nothing there fits.
- **Every effect has a cause on screen:**
  - a click on a real cursor click;
  - a pop when a chip, badge or number lands;
  - a whoosh on a scene change or a big card move;
  - a soft key tick on text arriving;
  - one riser into the payoff, once in the film;
  - a notification sound on a phone notification.
- **Placement.** Put each peak one frame after its picture (`hyperframes audio <file> --json` shows where a file peaks). Rotate two or three takes of any repeated sound. Hits sit 3–6 dB over the bed.
- **Put the audio in the HyperFrames composition** (voice, music and effects each on their own `<audio>` with an `id`, effects on one lane), so the render comes out mixed. Otherwise mix with ffmpeg.

## The mix

- **Levels.** Voice on top; music about 14–18 dB under the voice while it speaks, coming back up in gaps and under the end card. Use HyperFrames' ducking (`media-use` `references/mixing.md`) or ffmpeg:
  `[1:a]volume=-14dB[m];[m][0:a]sidechaincompress=threshold=0.05:ratio=6:attack=20:release=300[duck];[duck][0:a]amix=inputs=2:normalize=0`
- **Final pass.** `loudnorm=I=-14:TP=-1:LRA=7`, two-pass. True peak at −1 dBTP or below.
- **Check.**
  - `hyperframes audio <render> --json`: sound present, hits where the picture hits.
  - `ffmpeg -af silencedetect=noise=-45dB:d=0.25`: no gaps except a deliberate one.
  - Say in the delivery note that the mix was measured, not heard.
