import { eq } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import type { OrgService } from '../contracts/org-work.js';
import { OWNER } from '../contracts/types.js';
import { settings } from '../db/schema/index.js';
import { ConductorError, invalid } from '../shared/errors.js';
import { createElevenLabsClient, MAX_AUDIO_BYTES, MAX_SPEECH_CHARS, type ElevenLabsClient, type MusicRequest, type SoundEffectRequest, type SpeechStream, type TimedSpeech, type VoiceSettings } from './elevenlabs.js';
import { STT_MODELS, TTS_MODELS, type TranscriptResult, type TtsModel, type VoiceConfig, type VoiceConfigPatch, type VoiceOption, type VoiceStatus } from './types.js';

export const VOICE_SETTING_KEY = 'voice.config';
export const DEFAULT_VOICE_SECRET_REF = 'voice/elevenlabs';
/** ElevenLabs' "George": a warm, clear premade voice every account has. */
export const FALLBACK_VOICE_ID = 'JBFqnCBsd6RMkjVDRZzb';
const VOICES_TTL_MS = 10 * 60_000;
const SECRET_REF = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,200}$/;
const VOICE_ID = /^[A-Za-z0-9]{8,64}$/;

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  provider: 'elevenlabs',
  secretRef: DEFAULT_VOICE_SECRET_REF,
  defaultVoiceId: null,
  ttsModel: 'eleven_flash_v2_5',
  sttModel: 'scribe_v2',
  agentVoices: {},
};

export interface VoiceService {
  status(): Promise<VoiceStatus>;
  configure(patch: VoiceConfigPatch): Promise<VoiceStatus>;
  /** Give an agent its own voice (`null` returns it to the default). */
  setAgentVoice(orgId: string, agentId: string, voiceId: string | null): Promise<VoiceStatus>;
  /** The voice an agent speaks with (its own, else the default, else a premade fallback). */
  voiceFor(agentId: string | null): string;
  listVoices(opts?: { refresh?: boolean }): Promise<VoiceOption[]>;
  /** `model` overrides the install's chat TTS model (e.g. a higher-quality one for video narration). */
  speak(req: { text: string; agentId?: string | null; voiceId?: string | null; model?: TtsModel }, signal?: AbortSignal): Promise<SpeechStream>;
  /** Speech plus the time each character is spoken, with optional voice settings (narration for videos). */
  speakTimed(
    req: { text: string; agentId?: string | null; voiceId?: string | null; model?: TtsModel; settings?: VoiceSettings; seed?: number; previousText?: string; nextText?: string },
    signal?: AbortSignal,
  ): Promise<TimedSpeech>;
  transcribe(audio: Buffer, mime: string, signal?: AbortSignal): Promise<TranscriptResult>;
  soundEffect(req: SoundEffectRequest, signal?: AbortSignal): Promise<Buffer>;
  music(req: MusicRequest, signal?: AbortSignal): Promise<Buffer>;
}

/** Parse a stored config defensively: a hand-edited or older row never breaks voice. */
export function readVoiceConfig(raw: unknown): VoiceConfig {
  const c = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<VoiceConfig>;
  const voices: Record<string, string> = {};
  if (c.agentVoices && typeof c.agentVoices === 'object') {
    for (const [k, v] of Object.entries(c.agentVoices)) if (typeof v === 'string' && VOICE_ID.test(v)) voices[k] = v;
  }
  return {
    provider: 'elevenlabs',
    secretRef: typeof c.secretRef === 'string' && SECRET_REF.test(c.secretRef) && !c.secretRef.includes('..') ? c.secretRef : DEFAULT_VOICE_SECRET_REF,
    defaultVoiceId: typeof c.defaultVoiceId === 'string' && VOICE_ID.test(c.defaultVoiceId) ? c.defaultVoiceId : null,
    ttsModel: (TTS_MODELS as readonly string[]).includes(c.ttsModel as string) ? (c.ttsModel as VoiceConfig['ttsModel']) : DEFAULT_VOICE_CONFIG.ttsModel,
    sttModel: (STT_MODELS as readonly string[]).includes(c.sttModel as string) ? (c.sttModel as VoiceConfig['sttModel']) : DEFAULT_VOICE_CONFIG.sttModel,
    agentVoices: voices,
  };
}

/**
 * Speech in and out for every surface. The ElevenLabs key is read from the
 * secret store on each call and never leaves the daemon: the browser sends
 * audio here and streams speech back from here.
 */
export function createVoiceService(k: Kernel, deps: { org: OrgService; client?: ElevenLabsClient }): VoiceService {
  const client = deps.client ?? createElevenLabsClient();
  let voicesCache: { at: number; voices: VoiceOption[] } | null = null;

  const load = (): VoiceConfig => readVoiceConfig(k.db.select().from(settings).where(eq(settings.key, VOICE_SETTING_KEY)).get()?.value);

  const save = (config: VoiceConfig, audit: Record<string, unknown>): void => {
    const now = k.clock.now();
    k.db.insert(settings).values({ key: VOICE_SETTING_KEY, value: config, updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { value: config, updatedAt: now } }).run();
    k.audit.record({ orgId: null, actor: OWNER, action: 'config.changed', entityKind: 'setting', entityId: VOICE_SETTING_KEY, data: audit });
  };

  const status = async (): Promise<VoiceStatus> => {
    const config = load();
    const ready = await k.secrets.has(config.secretRef).catch(() => false);
    return { ...config, ready };
  };

  const apiKey = async (): Promise<string> => {
    const { secretRef } = load();
    const key = await k.secrets.get(secretRef).catch(() => null);
    if (!key) throw new ConductorError('unavailable', `voice is not set up: store your ElevenLabs API key in the secret "${secretRef}" (Settings → Voice)`);
    return key;
  };

  const voiceFor = (agentId: string | null): string => {
    const c = load();
    return (agentId ? c.agentVoices[agentId] : undefined) ?? c.defaultVoiceId ?? FALLBACK_VOICE_ID;
  };

  const checkSpeech = (req: { text: string; agentId?: string | null; voiceId?: string | null }): { text: string; voiceId: string } => {
    const text = req.text.trim();
    if (!text) throw invalid('text is empty');
    if (text.length > MAX_SPEECH_CHARS) throw invalid(`text is longer than ${MAX_SPEECH_CHARS} characters; split it into sentences`);
    const voiceId = req.voiceId ?? voiceFor(req.agentId ?? null);
    if (!VOICE_ID.test(voiceId)) throw invalid('voiceId is not an ElevenLabs voice id');
    return { text, voiceId };
  };

  return {
    status,
    voiceFor,

    async configure(patch) {
      const next: VoiceConfig = { ...load() };
      if (patch.secretRef !== undefined) {
        if (!SECRET_REF.test(patch.secretRef) || patch.secretRef.includes('..')) throw invalid('secretRef must be a path like voice/elevenlabs');
        next.secretRef = patch.secretRef;
        voicesCache = null;
      }
      if (patch.defaultVoiceId !== undefined) {
        if (patch.defaultVoiceId !== null && !VOICE_ID.test(patch.defaultVoiceId)) throw invalid('defaultVoiceId is not an ElevenLabs voice id');
        next.defaultVoiceId = patch.defaultVoiceId;
      }
      if (patch.ttsModel !== undefined) next.ttsModel = patch.ttsModel;
      if (patch.sttModel !== undefined) next.sttModel = patch.sttModel;
      save(next, { secretRef: next.secretRef, defaultVoiceId: next.defaultVoiceId, ttsModel: next.ttsModel, sttModel: next.sttModel });
      return status();
    },

    async setAgentVoice(orgId, agentId, voiceId) {
      deps.org.getAgent(orgId, agentId); // 404 for an agent of another org
      if (voiceId !== null && !VOICE_ID.test(voiceId)) throw invalid('voiceId is not an ElevenLabs voice id');
      const next = load();
      const voices = { ...next.agentVoices };
      if (voiceId === null) delete voices[agentId];
      else voices[agentId] = voiceId;
      save({ ...next, agentVoices: voices }, { agentId, voiceId });
      return status();
    },

    async listVoices(opts = {}) {
      if (!opts.refresh && voicesCache && k.clock.now() - voicesCache.at < VOICES_TTL_MS) return voicesCache.voices;
      const voices = await client.listVoices(await apiKey());
      voices.sort((a, b) => a.name.localeCompare(b.name));
      voicesCache = { at: k.clock.now(), voices };
      return voices;
    },

    async speak(req, signal) {
      const { text, voiceId } = checkSpeech(req);
      return client.speak(await apiKey(), { text, voiceId, model: req.model ?? load().ttsModel }, signal);
    },

    async speakTimed(req, signal) {
      const { text, voiceId } = checkSpeech(req);
      return client.speakTimed(await apiKey(), {
        text, voiceId, model: req.model ?? load().ttsModel,
        ...(req.settings ? { settings: req.settings } : {}),
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
        ...(req.previousText ? { previousText: req.previousText } : {}),
        ...(req.nextText ? { nextText: req.nextText } : {}),
      }, signal);
    },

    async soundEffect(req, signal) {
      if (!req.text.trim() || req.text.length > 500) throw invalid('describe the sound in 1–500 characters');
      return client.soundEffect(await apiKey(), req, signal);
    },

    async music(req, signal) {
      if (!req.prompt.trim() || req.prompt.length > 2000) throw invalid('describe the music in 1–2000 characters');
      return client.music(await apiKey(), req, signal);
    },

    async transcribe(audio, mime, signal) {
      if (audio.length === 0) throw invalid('the recording is empty');
      if (audio.length > MAX_AUDIO_BYTES) throw invalid('the recording is too long');
      if (!/^(audio|video)\/[a-z0-9.+-]+(;.*)?$/i.test(mime)) throw invalid('type must be an audio MIME type');
      return client.transcribe(await apiKey(), audio, { model: load().sttModel, mime, ...(signal ? { signal } : {}) });
    },
  };
}
