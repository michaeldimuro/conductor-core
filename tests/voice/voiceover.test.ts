import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFake, type Fake } from '../api/fake-services.js';
import type { ToolCallContext } from '../../src/contracts/tools.js';
import { chunkScript, createVoiceService, createVoiceToolProvider, type ElevenLabsClient } from '../../src/voice/index.js';
import type { VoiceOption } from '../../src/voice/types.js';

const KEY = 'sk_test_voice_key_value';

let fake: Fake;
let ws: string;
let speak: ReturnType<typeof vi.fn>;
let provider: ReturnType<typeof createVoiceToolProvider>;
let ctx: ToolCallContext;

const json = (r: { content: { type: string; text?: string }[] }) => JSON.parse(r.content.find((c) => c.type === 'text')!.text!) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

beforeEach(() => {
  fake = createFake();
  ws = mkdtempSync(join(tmpdir(), 'cdr-vo-'));
  // 1 600 bytes of "audio" per request: 100 ms at 128 kbps, with each character timed 10 ms apart.
  speak = vi.fn(async (_key: string, req: { text: string }) => {
    const characters = [...req.text];
    return { audio: Buffer.alloc(1600, 7), characters, starts: characters.map((_, i) => i * 0.01), ends: characters.map((_, i) => i * 0.01 + 0.01) };
  });
  const client: ElevenLabsClient = {
    listVoices: vi.fn(async (): Promise<VoiceOption[]> => [
      { voiceId: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah', category: 'premade', description: 'Warm narration', previewUrl: null, labels: { accent: 'american', use_case: 'narration' } },
      { voiceId: 'CwhRBWXzGAHq8TQ4Fs17', name: 'Roger', category: 'premade', description: null, previewUrl: null, labels: { accent: 'british' } },
    ]),
    speak: vi.fn(),
    speakTimed: speak as unknown as ElevenLabsClient['speakTimed'],
    transcribe: vi.fn(),
  };
  const voice = createVoiceService(fake.kernel, { org: fake.org, client });
  provider = createVoiceToolProvider(fake.kernel, voice);
  ctx = { orgId: 'org_x', agentId: 'agt_rowan', deptId: 'dpt_x', runId: 'run_vo', issueId: null, workspacePath: ws, autonomyLevel: 1 };
});
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
  fake.dispose();
});

describe('conductor-voice tools', () => {
  it('are offered only once an ElevenLabs key is stored', async () => {
    expect(await provider.tools(ctx)).toEqual([]);
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    expect((await provider.tools(ctx)).map((t) => t.name)).toEqual(['list_voices', 'voiceover']);
  });

  it('voices a script into one MP3 in the workspace with the narration model', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    const out = json(await provider.call(ctx, 'voiceover', { text: 'Hiring for AI skills? Watch how candidates really work.', voiceId: 'EXAVITQu4vr4xnSDxMaL' }));
    expect(out.files).toEqual([{
      id: 'voiceover', path: join('voiceover', 'voiceover.mp3'), words: join('voiceover', 'voiceover.words.json'), characters: 55, bytes: 1600, approxDurationMs: 100, wordsPerSecond: 90,
    }]);
    expect(readFileSync(join(ws, 'voiceover', 'voiceover.mp3')).length).toBe(1600);
    // An energetic read by default: lively settings, a little faster than the voice's natural pace.
    expect(speak.mock.calls[0]![1]).toMatchObject({ voiceId: 'EXAVITQu4vr4xnSDxMaL', model: 'eleven_multilingual_v2', settings: { stability: 0.3, style: 0.45, speed: 1.1 } });
    // Every word with its time, for captions that land on the word.
    const timed = JSON.parse(readFileSync(join(ws, 'voiceover', 'voiceover.words.json'), 'utf8')) as { words: Array<{ text: string; startMs: number; endMs: number }> };
    expect(timed.words.slice(0, 2)).toEqual([{ text: 'Hiring', startMs: 0, endMs: 60 }, { text: 'for', startMs: 70, endMs: 100 }]);
    expect(timed.words).toHaveLength(9);
  });

  it('writes one file per scene line, so each can be placed on its scene', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    const out = json(await provider.call(ctx, 'voiceover', { lines: [{ id: 'scene-1', text: 'One.' }, { id: 'scene-2', text: 'Two.' }], path: 'vo', model: 'eleven_v3' }));
    expect(out.files.map((f: { path: string }) => f.path)).toEqual([join('vo', 'scene-1.mp3'), join('vo', 'scene-2.mp3')]);
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak.mock.calls[1]![1]).toMatchObject({ model: 'eleven_v3', settings: { stability: 0 } }); // v3 takes only stability
  });

  it('splits a long script at sentence ends and joins the audio', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    const sentence = 'This sentence is about sixty characters long, give or take. ';
    const out = json(await provider.call(ctx, 'voiceover', { text: sentence.repeat(80), voiceId: 'EXAVITQu4vr4xnSDxMaL' }));
    expect(speak.mock.calls.length).toBe(2);
    expect(out.files[0].bytes).toBe(3200);
    // The second chunk's words are shifted to where its audio starts in the joined file.
    const timed = JSON.parse(readFileSync(join(ws, 'voiceover', 'voiceover.words.json'), 'utf8')) as { words: Array<{ startMs: number }> };
    expect(timed.words.at(-1)!.startMs).toBeGreaterThan(100);
    for (const c of chunkScript(sentence.repeat(80))) expect(c.endsWith('.')).toBe(true);
  });

  it('refuses paths outside the workspace, both or neither of text and lines, and non-MP3 files', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    await expect(provider.call(ctx, 'voiceover', { text: 'Hi.', path: '../out.mp3' })).rejects.toThrow();
    await expect(provider.call(ctx, 'voiceover', { text: 'Hi.', lines: [{ id: 'a', text: 'Hi.' }] })).rejects.toThrow(/either/);
    await expect(provider.call(ctx, 'voiceover', {})).rejects.toThrow(/either/);
    await expect(provider.call(ctx, 'voiceover', { text: 'Hi.', path: 'vo.wav' })).rejects.toThrow(/mp3/i);
    expect(speak).not.toHaveBeenCalled();
  });

  it('lists voices with a filter and names the caller\'s voice', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    const out = json(await provider.call(ctx, 'list_voices', { query: 'narration' }));
    expect(out.voices.map((v: { name: string }) => v.name)).toEqual(['Sarah']);
    expect(typeof out.yourVoice).toBe('string');
  });
});
