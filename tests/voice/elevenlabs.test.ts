import { describe, expect, it, vi } from 'vitest';
import { createElevenLabsClient } from '../../src/voice/elevenlabs.js';

const KEY = 'sk_test_client_key';
const settings = { stability: 0.38, similarityBoost: 0.75, style: 0, speed: 1.05, speakerBoost: true };

function capture(response: () => Response) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return response();
  }) as unknown as typeof fetch;
  return { calls, client: createElevenLabsClient(fetchImpl) };
}

const timed = () => new Response(JSON.stringify({ audio_base64: Buffer.from('mp3').toString('base64'), alignment: { characters: ['H'], character_start_times_seconds: [0], character_end_times_seconds: [0.1] } }));

describe('ElevenLabs client', () => {
  it('sends each model only the voice settings it takes, plus the take seed and the text around a chunk', async () => {
    const { calls, client } = capture(timed);
    await client.speakTimed(KEY, { text: 'Hi.', voiceId: 'v1', model: 'eleven_v4', settings, seed: 7, previousText: 'Before.', nextText: 'After.' });
    expect(calls[0]!.body).toEqual({ text: 'Hi.', model_id: 'eleven_v4', voice_settings: { stability: 0.38, similarity_boost: 0.75 }, seed: 7, previous_text: 'Before.', next_text: 'After.' });
    await client.speakTimed(KEY, { text: 'Hi.', voiceId: 'v1', model: 'eleven_v3', settings, previousText: 'Before.' });
    expect(calls[1]!.body).toEqual({ text: 'Hi.', model_id: 'eleven_v3', voice_settings: { stability: 0.38 } }); // v3 has no request stitching
    await client.speakTimed(KEY, { text: 'Hi.', voiceId: 'v1', model: 'eleven_multilingual_v2', settings });
    expect(calls[2]!.body.voice_settings).toEqual({ stability: 0.38, similarity_boost: 0.75, style: 0, speed: 1.05, use_speaker_boost: true });
  });

  it('generates sound effects and instrumental music', async () => {
    const { calls, client } = capture(() => new Response(new Uint8Array([1, 2, 3])));
    expect((await client.soundEffect(KEY, { text: 'click', durationSeconds: 0.5 })).length).toBe(3);
    expect(calls[0]!.url).toContain('/v1/sound-generation');
    expect(calls[0]!.body).toEqual({ text: 'click', model_id: 'eleven_text_to_sound_v3', duration_seconds: 0.5 });
    await client.music(KEY, { prompt: 'pulse', lengthMs: 30_000, instrumental: true });
    expect(calls[1]!.url).toContain('/v1/music');
    expect(calls[1]!.body).toEqual({ prompt: 'pulse', music_length_ms: 30_000, model_id: 'music_v2_5', force_instrumental: true });
  });

  it('says how to fix a key that lacks a permission, without echoing the key', async () => {
    const { client } = capture(() => new Response(JSON.stringify({ detail: { message: 'The API key you used is missing the permission music_generation to execute this operation.' } }), { status: 401 }));
    const err = await client.music(KEY, { prompt: 'pulse', lengthMs: 30_000, instrumental: true }).catch((e: Error) => e);
    expect(String(err)).toMatch(/music_generation.*enable that permission/);
    expect(String(err)).not.toContain(KEY);
  });
});
