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
 * How the narration is performed. Ads want `energetic`: a quick, lively read (about 3.5–4.5 words a second).
 * eleven_v3 takes only stability (0 creative, 0.5 natural, 1 robust); the other models take every setting.
 */
export const DELIVERIES = {
  energetic: { stability: 0.3, similarityBoost: 0.8, style: 0.45, speed: 1.1, speakerBoost: true },
  conversational: { stability: 0.45, similarityBoost: 0.8, style: 0.25, speed: 1.05, speakerBoost: true },
  calm: { stability: 0.65, similarityBoost: 0.8, style: 0.1, speed: 1.0, speakerBoost: true },
} satisfies Record<string, VoiceSettings>;
type Delivery = keyof typeof DELIVERIES;

const voiceoverArgs = z.strictObject({
  text: z.string().min(1).max(MAX_VOICEOVER_CHARS).optional(),
  lines: z.array(z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'ids are lowercase letters, digits and dashes, e.g. scene-1'),
    text: z.string().min(1).max(MAX_SPEECH_CHARS),
  })).min(1).max(MAX_LINES).optional(),
  voiceId: z.string().regex(/^[A-Za-z0-9]{8,64}$/).optional(),
  model: z.enum(TTS_MODELS).default('eleven_multilingual_v2'),
  delivery: z.enum(['energetic', 'conversational', 'calm']).default('energetic'),
  speed: z.number().min(0.7).max(1.2).optional(),
  path: relPath.optional(),
}).refine((a) => (a.text === undefined) !== (a.lines === undefined), { message: 'give either `text` (one file) or `lines` (one file per line), not both' });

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
    description: 'Turn an approved script into narration with ElevenLabs and save it as MP3 in your workspace. Give `text` for one file, or `lines` ([{ id, text }], one per scene) for a file per line, so each line can be placed on its scene. '
      + 'Next to each MP3 it writes <name>.words.json: every spoken word with its start and end in ms, for captions that land on the word and for timing the picture to the voice. '
      + 'Returns each file with its duration and words per second. Bills ElevenLabs characters (the length of the text), so only voice a final, approved script.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', maxLength: MAX_VOICEOVER_CHARS },
        lines: { type: 'array', maxItems: MAX_LINES, items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string', maxLength: MAX_SPEECH_CHARS } }, required: ['id', 'text'] } },
        voiceId: { type: 'string', description: 'From list_voices. Default: the voice assigned to you in Settings → Voice, else the install default.' },
        model: { type: 'string', enum: [...TTS_MODELS], description: 'eleven_multilingual_v2 (default: natural narration), eleven_v3 (most expressive), eleven_turbo_v2_5 / eleven_flash_v2_5 (fast drafts).' },
        delivery: { type: 'string', enum: ['energetic', 'conversational', 'calm'], description: 'energetic (default; ads and social: quick, lively, about 4 words a second), conversational (explainers), calm (walkthroughs).' },
        speed: { type: 'number', minimum: 0.7, maximum: 1.2, description: 'Override the delivery\'s speed (1 = the voice\'s natural pace).' },
        path: { type: 'string', description: 'Workspace path: an .mp3 file for `text`, a folder for `lines` (default voiceover/).' },
      },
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
  const speakAll = async (ctx: ToolCallContext, text: string, voiceId: string, model: (typeof TTS_MODELS)[number], settings: VoiceSettings): Promise<{ audio: Buffer; words: SpokenWord[] }> => {
    const audio: Buffer[] = [];
    const words: SpokenWord[] = [];
    let offsetMs = 0;
    for (const chunk of chunkScript(text)) {
      const t = await voice.speakTimed({ text: chunk, voiceId, agentId: ctx.agentId, model, settings });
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
    const jobs = a.text !== undefined
      ? [{ id: 'voiceover', text: a.text, file: confine(root, a.path ?? join('voiceover', 'voiceover.mp3'), ctx.workspacePath) }]
      : a.lines!.map((l) => ({ id: l.id, text: l.text, file: confine(root, join(a.path ?? 'voiceover', `${l.id}.mp3`), ctx.workspacePath) }));
    if (new Set(jobs.map((j) => j.id)).size !== jobs.length) throw invalid('line ids must be unique');
    if (jobs.some((j) => !j.file.toLowerCase().endsWith('.mp3'))) throw invalid('the voiceover is MP3, so `path` must end in .mp3 (or be a folder when using `lines`)');
    const settings = settingsFor(a.model, a.delivery, a.speed);
    const files = [];
    for (const j of jobs) {
      const { audio, words } = await speakAll(ctx, j.text, voiceId, a.model, settings);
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
      note: 'Durations are approximate (confirm with ffprobe). ElevenLabs billed about one credit per character. '
        + 'Mix it under the picture with the video-post-production skill (place each line at its scene with adelay, keep music ducked under the voice).',
    });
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
    description: 'Narration for videos: list ElevenLabs voices and turn an approved script into voiceover MP3s (uses the ElevenLabs account in Settings → Voice).',
    // Only offered once the owner has stored an ElevenLabs key.
    tools: async () => ((await voice.status().catch(() => null))?.ready ? TOOLS.map((t) => ({ ...t })) : []),
    async call(ctx, tool, args) {
      switch (tool) {
        case 'voiceover': return voiceoverTool(ctx, args);
        case 'list_voices': return listVoicesTool(ctx, args);
        default: throw notFound('tool', tool);
      }
    },
  };
}
