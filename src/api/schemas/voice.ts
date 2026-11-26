import { z } from 'zod';
import { STT_MODELS, TTS_MODELS } from '../../voice/types.js';
import { boolQ, idStr, intQ, nameStr, secretRef } from './common.js';

const voiceId = z.string().regex(/^[A-Za-z0-9]{8,64}$/, 'not an ElevenLabs voice id');

export const voiceConfigPatch = z.strictObject({
  secretRef: secretRef.optional(),
  defaultVoiceId: voiceId.nullable().optional(),
  ttsModel: z.enum(TTS_MODELS).optional(),
  sttModel: z.enum(STT_MODELS).optional(),
});
export const agentVoice = z.strictObject({ voiceId: voiceId.nullable() });
export const voicesQ = z.object({ refresh: boolQ.optional() });
export const speechQ = z.object({
  text: z.string().trim().min(1).max(2_500),
  agentId: idStr.optional(),
  voiceId: voiceId.optional(),
});
export const audioQ = z.object({ type: z.string().max(200).regex(/^(audio|video)\/[A-Za-z0-9.+-]+(;.*)?$/, 'type must be an audio MIME type').default('audio/webm') });

export const createMeeting = z.strictObject({ title: nameStr.optional(), agentIds: z.array(idStr).min(1).max(6) });
export const meetingsQ = z.object({ limit: intQ(1, 200).optional() });
export const meetingSay = z.strictObject({ text: z.string().trim().min(1).max(4_000) });
export const actionStatus = z.strictObject({ status: z.enum(['proposed', 'dropped']) });
