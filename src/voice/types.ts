/**
 * Voice: talking with agents (speech in, speech out) and live voice meetings.
 * These types are shared by the daemon, the API client and the web UI.
 */
import type { MeetingActionItem, MeetingStatus } from '../db/schema/voice.js';

export type { MeetingActionItem, MeetingStatus };

export const TTS_MODELS = ['eleven_flash_v2_5', 'eleven_turbo_v2_5', 'eleven_multilingual_v2', 'eleven_v3', 'eleven_v4'] as const;
export type TtsModel = (typeof TTS_MODELS)[number];
export const STT_MODELS = ['scribe_v1', 'scribe_v2'] as const;
export type SttModel = (typeof STT_MODELS)[number];

/** Install-level voice configuration (`settings["voice.config"]`). Only a secret *reference* is stored. */
export interface VoiceConfig {
  provider: 'elevenlabs';
  /** Secret-store ref holding the ElevenLabs API key. */
  secretRef: string;
  /** Voice used for agents without their own. */
  defaultVoiceId: string | null;
  ttsModel: TtsModel;
  sttModel: SttModel;
  /** agentId → ElevenLabs voice id. */
  agentVoices: Record<string, string>;
}

export interface VoiceStatus extends VoiceConfig {
  /** True when the API key is in the secret store. */
  ready: boolean;
}

export type VoiceConfigPatch = Partial<Pick<VoiceConfig, 'secretRef' | 'defaultVoiceId' | 'ttsModel' | 'sttModel'>>;

export interface VoiceOption {
  voiceId: string;
  name: string;
  category: string | null;
  description: string | null;
  previewUrl: string | null;
  labels: Record<string, string>;
}

export interface TranscriptResult {
  text: string;
  languageCode: string | null;
}

export interface MeetingDto {
  id: string;
  orgId: string;
  title: string;
  agentIds: string[];
  status: MeetingStatus;
  summary: string | null;
  actionItems: MeetingActionItem[];
  costUsd: number;
  startedAt: number;
  endedAt: number | null;
  updatedAt: number;
}

export interface MeetingTurnDto {
  id: string;
  meetingId: string;
  /** `owner` or an agent id. */
  speaker: string;
  source: 'owner' | 'live' | 'run';
  text: string;
  status: 'done' | 'working' | 'failed';
  runId: string | null;
  error: string | null;
  createdAt: number;
}

export interface MeetingDetail {
  meeting: MeetingDto;
  turns: MeetingTurnDto[];
}

/** What one owner utterance produced: the transcript line, the agents' spoken replies, and anything handed off. */
export interface MeetingTurnResult {
  owner: MeetingTurnDto;
  replies: MeetingTurnDto[];
  /** Agent runs started for questions that need real work; each reports back as a `meeting.turn` event. */
  handoffs: MeetingTurnDto[];
  actionItems: MeetingActionItem[];
}

export interface CreateMeetingInput {
  title?: string;
  agentIds: string[];
}
