import { ConductorError } from '../shared/errors.js';
import type { SttModel, TranscriptResult, TtsModel, VoiceOption } from './types.js';

const API = 'https://api.elevenlabs.io';
/** Longest text sent in one speech request; the UI splits longer replies into sentences. */
export const MAX_SPEECH_CHARS = 2_500;
/** Largest recorded utterance accepted for transcription (about 10 minutes of Opus). */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** ElevenLabs voice_settings. Lower stability and higher style sound livelier; speed runs 0.7–1.2. */
export interface VoiceSettings {
  stability: number;
  similarityBoost: number;
  style: number;
  speed: number;
  speakerBoost: boolean;
}

export interface SpeechRequest {
  text: string;
  voiceId: string;
  model: TtsModel;
  settings?: VoiceSettings;
}

/** Speech with the time each character is spoken (seconds from the start of `audio`). */
export interface TimedSpeech {
  audio: Buffer;
  characters: string[];
  starts: number[];
  ends: number[];
}

/** A streamed audio response: pipe `body` straight to the client. */
export interface SpeechStream {
  contentType: string;
  body: ReadableStream<Uint8Array>;
}

export interface ElevenLabsClient {
  listVoices(apiKey: string): Promise<VoiceOption[]>;
  speak(apiKey: string, req: SpeechRequest, signal?: AbortSignal): Promise<SpeechStream>;
  speakTimed(apiKey: string, req: SpeechRequest, signal?: AbortSignal): Promise<TimedSpeech>;
  transcribe(apiKey: string, audio: Buffer, opts: { model: SttModel; mime: string; signal?: AbortSignal }): Promise<TranscriptResult>;
}

interface RawVoice {
  voice_id: string;
  name?: string;
  category?: string | null;
  description?: string | null;
  preview_url?: string | null;
  labels?: Record<string, string> | null;
}

/** ElevenLabs answers errors as `{ detail: { message } }` or `{ detail: "..." }`; never echo the key. */
async function failure(res: Response, what: string): Promise<ConductorError> {
  let message = `HTTP ${res.status}`;
  try {
    const j = (await res.json()) as { detail?: { message?: string; status?: string } | string };
    const d = j.detail;
    if (typeof d === 'string') message = d;
    else if (d?.message) message = d.message;
  } catch {
    /* body was not JSON */
  }
  if (res.status === 401) return new ConductorError('unavailable', `ElevenLabs rejected the API key (${what}): ${message}`);
  if (res.status === 429) return new ConductorError('unavailable', `ElevenLabs rate limit or quota reached (${what}): ${message}`);
  if (res.status >= 400 && res.status < 500) return new ConductorError('validation', `ElevenLabs could not ${what}: ${message}`);
  return new ConductorError('unavailable', `ElevenLabs failed to ${what}: ${message}`);
}

const extOf = (mime: string): string => {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4') || mime.includes('m4a') || mime.includes('aac')) return 'm4a';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  return 'webm';
};

const settingsBody = (s: VoiceSettings | undefined): Record<string, unknown> => (s ? {
  voice_settings: { stability: s.stability, similarity_boost: s.similarityBoost, style: s.style, speed: s.speed, use_speaker_boost: s.speakerBoost },
} : {});

/** Thin REST client for the ElevenLabs endpoints Conductor uses. `fetchImpl` is injectable for tests. */
export function createElevenLabsClient(fetchImpl: typeof fetch = (i, init) => fetch(i, init)): ElevenLabsClient {
  return {
    async listVoices(apiKey) {
      const res = await fetchImpl(`${API}/v1/voices`, { headers: { 'xi-api-key': apiKey, accept: 'application/json' } });
      if (!res.ok) throw await failure(res, 'list voices');
      const j = (await res.json()) as { voices?: RawVoice[] };
      return (j.voices ?? []).map((v) => ({
        voiceId: v.voice_id,
        name: v.name ?? v.voice_id,
        category: v.category ?? null,
        description: v.description ?? null,
        previewUrl: v.preview_url ?? null,
        labels: v.labels ?? {},
      }));
    },

    async speak(apiKey, req, signal) {
      const url = `${API}/v1/text-to-speech/${encodeURIComponent(req.voiceId)}/stream?output_format=mp3_44100_128`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'audio/mpeg' },
        body: JSON.stringify({ text: req.text.slice(0, MAX_SPEECH_CHARS), model_id: req.model, ...settingsBody(req.settings) }),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok || !res.body) throw await failure(res, 'synthesize speech');
      return { contentType: res.headers.get('content-type') ?? 'audio/mpeg', body: res.body };
    },

    async speakTimed(apiKey, req, signal) {
      const url = `${API}/v1/text-to-speech/${encodeURIComponent(req.voiceId)}/with-timestamps?output_format=mp3_44100_128`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ text: req.text.slice(0, MAX_SPEECH_CHARS), model_id: req.model, ...settingsBody(req.settings) }),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) throw await failure(res, 'synthesize speech');
      const j = (await res.json()) as {
        audio_base64?: string;
        alignment?: { characters?: string[]; character_start_times_seconds?: number[]; character_end_times_seconds?: number[] } | null;
      };
      if (!j.audio_base64) throw new ConductorError('unavailable', 'ElevenLabs returned no audio');
      const a = j.alignment ?? {};
      return { audio: Buffer.from(j.audio_base64, 'base64'), characters: a.characters ?? [], starts: a.character_start_times_seconds ?? [], ends: a.character_end_times_seconds ?? [] };
    },

    async transcribe(apiKey, audio, opts) {
      const form = new FormData();
      form.append('model_id', opts.model);
      form.append('tag_audio_events', 'false');
      form.append('file', new Blob([new Uint8Array(audio)], { type: opts.mime }), `utterance.${extOf(opts.mime)}`);
      const res = await fetchImpl(`${API}/v1/speech-to-text`, {
        method: 'POST',
        headers: { 'xi-api-key': apiKey, accept: 'application/json' },
        body: form,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      if (!res.ok) throw await failure(res, 'transcribe audio');
      const j = (await res.json()) as { text?: string; language_code?: string | null };
      return { text: (j.text ?? '').trim(), languageCode: j.language_code ?? null };
    },
  };
}
