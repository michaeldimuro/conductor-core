import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import type { Kernel } from '../contracts/kernel.js';
import { jsonResult, type BuiltinToolProvider, type ToolCallContext, type ToolDef, type ToolResult } from '../contracts/tools.js';
import { confine } from '../connectors/files/provider.js';
import { parseWith } from '../connectors/config.js';
import { invalid, notFound } from '../shared/errors.js';
import { MAX_SPEECH_CHARS, type TimedSpeech, type VoiceSettings } from './elevenlabs.js';
import type { VoiceService } from './service.js';
import { TTS_MODELS } from './types.js';

/** Most text one voiceover call turns into speech (split into ElevenLabs-sized chunks at sentence ends). */
export const MAX_VOICEOVER_CHARS = 10_000;
const MAX_LINES = 40;
/** mp3_44100_128 is constant bitrate: 16 bytes per millisecond. */
const BYTES_PER_MS = 128_000 / 8 / 1000;

const relPath = z.string().min(1).max(1000);

/**
 * How the narration is performed. Ads want `energetic`: a lively, human read.
 * ElevenLabs' guidance: low-but-not-too-low stability gives range (too high is monotone, too low rushes and glitches),
 * style stays 0 (it destabilises), and speeds far from 1 sound processed. eleven_v4 takes stability and similarity only;
 * eleven_v3 takes stability alone (0 creative, 0.5 natural, 1 robust). Energy comes from the script and audio tags.
 */
export const DELIVERIES = {
  energetic: { stability: 0.38, similarityBoost: 0.75, style: 0, speed: 1.05, speakerBoost: true },
  conversational: { stability: 0.45, similarityBoost: 0.75, style: 0, speed: 1.0, speakerBoost: true },
  calm: { stability: 0.6, similarityBoost: 0.75, style: 0, speed: 1.0, speakerBoost: true },
} satisfies Record<string, VoiceSettings>;
/** Most takes one call makes: each is a full read with its own seed, billed in full. */
const MAX_TAKES = 4;
type Delivery = keyof typeof DELIVERIES;

const voiceoverArgs = z.strictObject({
  text: z.string().min(1).max(MAX_VOICEOVER_CHARS).optional(),
  lines: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'ids are lowercase letters, digits and dashes, e.g. scene-1'),
    text: z.string().min(1).max(MAX_SPEECH_CHARS),
  })).min(1).max(MAX_LINES).optional(),
  voiceId: z.string().regex(/^[A-Za-z0-9]{8,64}$/).optional(),
  model: z.enum(TTS_MODELS).default('eleven_v4'),
  delivery: z.enum(['energetic', 'conversational', 'calm']).default('energetic'),
  speed: z.number().min(0.7).max(1.2).optional(),
  takes: z.number().int().min(1).max(MAX_TAKES).default(1),
  path: relPath.optional(),
}).refine((a) => (a.text === undefined) !== (a.lines === undefined), { message: 'give either `text` (one file) or `lines` (one file per line), not both' })
  .refine((a) => a.takes === 1 || a.text !== undefined, { message: '`takes` works with `text` (one narration), not `lines`' });

const soundArgs = z.strictObject({
  text: z.string().min(1).max(500),
  durationSeconds: z.number().min(0.5).max(30).optional(),
  loop: z.boolean().default(false),
  path: relPath,
});
const musicArgs = z.strictObject({
  prompt: z.string().min(1).max(2000),
  durationSeconds: z.number().min(3).max(600),
  instrumental: z.boolean().default(true),
  path: relPath,
});

const listArgs = z.strictObject({ query: z.string().max(100).optional(), limit: z.number().int().min(1).max(100).default(30) });

const TOOLS: ToolDef[] = [
  {
    name: 'list_voices',
    description: 'List the ElevenLabs voices available to this Conductor install (id, name, accent, age, gender, use case), optionally filtered. Shows which voice is assigned to you.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Filter on name, description or labels, e.g. "narration", "british", "female".' }, limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    risk: 'read',
  },
  {
    name: 'voiceover',
    description: 'Turn an approved script into narration with ElevenLabs and save it as MP3 in your workspace. For an ad or any continuous narration give the whole script as `text`: one read keeps one flow. '
      + '`lines` ([{ id, text }]) writes a file per line, only for pieces cut from separate shots; stitched lines sound robotic. '
      + 'Next to each MP3 it writes <name>.words.json: every spoken word with its start and end in ms, for captions that land on the word and for timing the picture to the voice. '
      + 'Returns each file with its duration and words per second. Bills ElevenLabs characters (the length of the text), so only voice a final, approved script.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: MAX_VOICEOVER_CHARS },
        lines: { type: 'array', maxItems: MAX_LINES, items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string', maxLength: MAX_SPEECH_CHARS } }, required: ['id', 'text'] } },
        voiceId: { type: 'string', description: 'From list_voices. Default: the voice assigned to you in Settings → Voice, else the install default.' },
        model: { type: 'string', enum: [...TTS_MODELS], description: 'eleven_v4 (default: the most natural and expressive; reads audio tags like [excited] or [curious], CAPS for emphasis, … for a pause), eleven_multilingual_v2 (steady long reads, no tags), eleven_v3 (previous generation), eleven_flash_v2_5 (fast drafts; misreads numbers).' },
        delivery: { type: 'string', enum: ['energetic', 'conversational', 'calm'], description: 'energetic (default; ads and social), conversational (explainers), calm (walkthroughs). The energy itself comes from the script and tags, not from speed.' },
        speed: { type: 'number', minimum: 0.7, maximum: 1.2, description: 'Override the speed (1 = the voice\'s natural pace; ignored by eleven_v4). Fast speeds sound processed: write tighter lines instead.' },
        takes: { type: 'integer', minimum: 1, maximum: MAX_TAKES, description: 'Full reads with different seeds, written as <name>.take1.mp3 … (with `text` only). Each take bills its characters again. Make 3 for a final narration and keep the best one.' },
        path: { type: 'string', description: 'Workspace path: an .mp3 file for `text`, a folder for `lines` (default voiceover/).' },
      },
    },
    risk: 'write',
  },
  {
    name: 'sound_effect',
    description: 'Generate one sound effect with ElevenLabs from a description and save it as MP3: a soft UI click, a short whoosh, a pop as a chip lands, a riser into an impact. Describe the sound, not the scene ("short airy whoosh, left to right, 0.4 s"). '
      + 'Bills ElevenLabs credits per generation. HyperFrames also ships free effects (click, pop, whoosh, riser and more) in its media-use skill: use those first.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: 500 },
        durationSeconds: { type: 'number', minimum: 0.5, maximum: 30, description: 'Default: chosen from the description.' },
        loop: { type: 'boolean', description: 'A seamless loop (room tone, a bed of ambience).' },
        path: { type: 'string', description: 'Workspace .mp3 path, e.g. sfx/whoosh-1.mp3.' },
      },
      required: ['text', 'path'],
    },
    risk: 'write',
  },
  {
    name: 'music',
    description: 'Generate a music bed with ElevenLabs Music and save it as MP3. Describe feel, tempo and arc, not the subject ("confident minimal electronic pulse, 118 bpm, warm bass, builds at 20 s, clean ending"). '
      + 'Make it a little longer than the film and cut it on a bar line. Instrumental by default (a voiceover sits over it). Bills ElevenLabs credits by length; needs the music permission on the install\'s API key.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', maxLength: 2000 },
        durationSeconds: { type: 'number', minimum: 3, maximum: 600 },
        instrumental: { type: 'boolean', description: 'Default true.' },
        path: { type: 'string', description: 'Workspace .mp3 path, e.g. music/bed.mp3.' },
      },
      required: ['prompt', 'durationSeconds', 'path'],
    },
    risk: 'write',
  },
];

/** Split text into chunks ElevenLabs accepts, at sentence (else word) boundaries. */
export function chunkScript(text: string, max = MAX_SPEECH_CHARS - 100): string[] {
  const sentences = text.replace(/\s+/g, ' ').trim().match(/[^.!?…]+[.!?…]+["')\]]*\s*|[^.!?…]+$/g) ?? [text];
  const chunks: string[] = [];
  let cur = '';
  const push = (piece: string) => {
    if ((cur + piece).length <= max) { cur += piece; return; }
    if (cur.trim()) chunks.push(cur.trim());
    cur = '';
    while (piece.length > max) {
      const cut = piece.lastIndexOf(' ', max) > max / 2 ? piece.lastIndexOf(' ', max) : max;
      chunks.push(piece.slice(0, cut).trim());
      piece = piece.slice(cut);
    }
    cur = piece;
  };
  for (const s of sentences) push(s);
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

export interface SpokenWord { text: string; startMs: number; endMs: number }

/** Group ElevenLabs' per-character times into words, shifted by `offsetMs` (where this chunk starts in the file). */
export function wordsOf(t: Pick<TimedSpeech, 'characters' | 'starts' | 'ends'>, offsetMs = 0): SpokenWord[] {
  const words: SpokenWord[] = [];
  let cur: SpokenWord | null = null;
  t.characters.forEach((ch, i) => {
    if (/\s/.test(ch)) { if (cur) words.push(cur); cur = null; return; }
    const start = Math.round((t.starts[i] ?? 0) * 1000) + offsetMs;
    const end = Math.round((t.ends[i] ?? t.starts[i] ?? 0) * 1000) + offsetMs;
    if (cur) { cur.text += ch; cur.endMs = end; } else cur = { text: ch, startMs: start, endMs: end };
  });
  if (cur) words.push(cur);
  return words;
}

const settingsFor = (model: (typeof TTS_MODELS)[number], delivery: Delivery, speed?: number): VoiceSettings => {
  const s = { ...DELIVERIES[delivery], ...(speed !== undefined ? { speed } : {}) };
  if (model === 'eleven_v3') s.stability = delivery === 'energetic' ? 0 : delivery === 'conversational' ? 0.5 : 1;
  return s;
};

/** `conductor-voice`: narration for videos from the install's ElevenLabs account (Settings → Voice). */
export function createVoiceToolProvider(kernel: Kernel, voice: VoiceService): BuiltinToolProvider {
  const speakAll = async (
    ctx: ToolCallContext, text: string, voiceId: string, model: (typeof TTS_MODELS)[number], settings: VoiceSettings, seed?: number,
  ): Promise<{ audio: Buffer; words: SpokenWord[] }> => {
    const audio: Buffer[] = [];
    const words: SpokenWord[] = [];
    let offsetMs = 0;
    const chunks = chunkScript(text);
    for (const [i, chunk] of chunks.entries()) {
      // The neighbouring text keeps one flow across chunks, so a long narration does not reset its intonation at each seam.
      const t = await voice.speakTimed({
        text: chunk, voiceId, agentId: ctx.agentId, model, settings,
        ...(seed !== undefined ? { seed } : {}),
        ...(i > 0 ? { previousText: chunks.slice(0, i).join(' ') } : {}),
        ...(i < chunks.length - 1 ? { nextText: chunks.slice(i + 1).join(' ') } : {}),
      });
      words.push(...wordsOf(t, offsetMs));
      audio.push(t.audio);
      offsetMs += Math.round(t.audio.length / BYTES_PER_MS);
    }
    return { audio: Buffer.concat(audio), words }; // MP3 frames concatenate cleanly
  };

  async function voiceoverTool(ctx: ToolCallContext, raw: unknown): Promise<ToolResult> {
    const a = parseWith(voiceoverArgs, raw, 'voiceover arguments');
    const voiceId = a.voiceId ?? voice.voiceFor(ctx.agentId);
    let root: string;
    try { root = realpathSync(ctx.workspacePath); } catch { throw invalid('this run has no workspace directory'); }
    const one = a.text !== undefined ? confine(root, a.path ?? join('voiceover', 'voiceover.mp3'), ctx.workspacePath) : '';
    const jobs: Array<{ id: string; text: string; file: string; seed?: number }> = a.text !== undefined
      ? (a.takes === 1
        ? [{ id: 'voiceover', text: a.text, file: one }]
        : Array.from({ length: a.takes }, (_, i) => ({ id: `take${i + 1}`, text: a.text!, file: one.replace(/(\.mp3)?$/i, `.take${i + 1}.mp3`), seed: 1000 + i * 7919 })))
      : a.lines!.map((l) => ({ id: l.id, text: l.text, file: confine(root, join(a.path ?? 'voiceover', `${l.id}.mp3`), ctx.workspacePath) }));
    if (new Set(jobs.map((j) => j.id)).size !== jobs.length) throw invalid('line ids must be unique');
    if (jobs.some((j) => !j.file.toLowerCase().endsWith('.mp3'))) throw invalid('the voiceover is MP3, so `path` must end in .mp3 (or be a folder when using `lines`)');
    const settings = settingsFor(a.model, a.delivery, a.speed);
    const files = [];
    for (const j of jobs) {
      const { audio, words } = await speakAll(ctx, j.text, voiceId, a.model, settings, j.seed);
      const durationMs = Math.round(audio.length / BYTES_PER_MS);
      const wordsFile = j.file.replace(/\.mp3$/i, '.words.json');
      await mkdir(dirname(j.file), { recursive: true });
      await writeFile(j.file, audio);
      await writeFile(wordsFile, JSON.stringify({ text: j.text, durationMs, words }, null, 1));
      files.push({
        id: j.id, path: relative(root, j.file), words: relative(root, wordsFile), characters: j.text.length, bytes: audio.length, approxDurationMs: durationMs,
        wordsPerSecond: durationMs > 0 ? Math.round((words.length / (durationMs / 1000)) * 10) / 10 : 0,
      });
    }
    const characters = files.reduce((n, f) => n + f.characters, 0);
    kernel.audit.record({
      orgId: ctx.orgId, actor: { kind: 'agent', id: ctx.agentId, runId: ctx.runId }, action: 'voice.voiceover_generated', entityKind: 'agent', entityId: ctx.agentId,
      runId: ctx.runId, issueId: ctx.issueId ?? undefined, data: { voiceId, model: a.model, delivery: a.delivery, files: files.length, characters },
    });
    return jsonResult({
      voiceId, model: a.model, delivery: a.delivery, files, characters,
      note: 'Durations are approximate (confirm with ffprobe). ElevenLabs billed about one credit per character, per take. '
        + (files.length > 1 && a.text !== undefined
          ? 'Pick one take: transcribe each with Whisper, drop any that misreads a word or speaks a tag aloud, then keep the one with the most life in it that fits the length. '
          : '')
        + 'Polish and mix it under the music with the video-post-production skill.',
    });
  }

  async function soundTool(ctx: ToolCallContext, raw: unknown, kind: 'sound_effect' | 'music'): Promise<ToolResult> {
    let root: string;
    try { root = realpathSync(ctx.workspacePath); } catch { throw invalid('this run has no workspace directory'); }
    const a = kind === 'music' ? parseWith(musicArgs, raw, 'music arguments') : parseWith(soundArgs, raw, 'sound_effect arguments');
    const file = confine(root, a.path, ctx.workspacePath);
    if (!file.toLowerCase().endsWith('.mp3')) throw invalid('`path` must end in .mp3');
    const audio = 'prompt' in a
      ? await voice.music({ prompt: a.prompt, lengthMs: Math.round(a.durationSeconds * 1000), instrumental: a.instrumental })
      : await voice.soundEffect({ text: a.text, loop: a.loop, ...(a.durationSeconds !== undefined ? { durationSeconds: a.durationSeconds } : {}) });
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, audio);
    kernel.audit.record({
      orgId: ctx.orgId, actor: { kind: 'agent', id: ctx.agentId, runId: ctx.runId }, action: kind === 'music' ? 'voice.music_generated' : 'voice.sound_generated',
      entityKind: 'agent', entityId: ctx.agentId, runId: ctx.runId, issueId: ctx.issueId ?? undefined,
      data: { path: relative(root, file), bytes: audio.length, ...('prompt' in a ? { seconds: a.durationSeconds } : {}) },
    });
    return jsonResult({ path: relative(root, file), bytes: audio.length, approxDurationMs: Math.round(audio.length / BYTES_PER_MS), note: 'Check it with `hyperframes audio <file> --json` (where it peaks, how loud) before placing it.' });
  }

  async function listVoicesTool(ctx: ToolCallContext, raw: unknown): Promise<ToolResult> {
    const a = parseWith(listArgs, raw, 'list_voices arguments');
    const q = a.query?.toLowerCase();
    const voices = (await voice.listVoices())
      .filter((v) => !q || [v.name, v.description ?? '', v.category ?? '', ...Object.values(v.labels)].join(' ').toLowerCase().includes(q))
      .slice(0, a.limit)
      .map((v) => ({ voiceId: v.voiceId, name: v.name, category: v.category, description: v.description, labels: v.labels }));
    return jsonResult({ yourVoice: voice.voiceFor(ctx.agentId), voices });
  }

  return {
    id: 'conductor-voice',
    description: 'Sound for videos: list ElevenLabs voices, turn an approved script into voiceover MP3s, and generate sound effects and music beds (uses the ElevenLabs account in Settings → Voice).',
    // Only offered once the owner has stored an ElevenLabs key.
    tools: async () => ((await voice.status().catch(() => null))?.ready ? TOOLS.map((t) => ({ ...t })) : []),
    async call(ctx, tool, args) {
      switch (tool) {
        case 'voiceover': return voiceoverTool(ctx, args);
        case 'list_voices': return listVoicesTool(ctx, args);
        case 'sound_effect': return soundTool(ctx, args, 'sound_effect');
        case 'music': return soundTool(ctx, args, 'music');
        default: throw notFound('tool', tool);
      }
    },
  };
}
