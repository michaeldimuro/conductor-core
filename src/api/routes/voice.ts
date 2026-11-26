import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Services } from '../../daemon/container.js';
import { ConductorError, invalid } from '../../shared/errors.js';
import { MAX_AUDIO_BYTES } from '../../voice/elevenlabs.js';
import type { MeetingDetail, MeetingDto, MeetingTurnResult, TranscriptResult, VoiceOption, VoiceStatus } from '../../voice/types.js';
import { body, orgOf, param, query, resolveAgent } from '../http.js';
import { actionStatus, agentVoice, audioQ, createMeeting, meetingSay, meetingsQ, speechQ, voiceConfigPatch, voicesQ } from '../schemas/voice.js';

const RAW = 'application/octet-stream';

function present<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new ConductorError('unavailable', `${what} is not supported by this daemon build`);
  return v;
}

function audioBody(req: FastifyRequest): Buffer {
  if (!Buffer.isBuffer(req.body)) throw invalid(`send the recording as the request body with content-type ${RAW}`);
  return req.body;
}

/**
 * Abort the upstream ElevenLabs call when the browser goes away (barge-in, navigation).
 * Watch the response, not the request: a request's `close` fires as soon as its body has been read.
 */
function abortOnClose(reply: FastifyReply): AbortSignal {
  const ac = new AbortController();
  reply.raw.once('close', () => {
    if (!reply.raw.writableFinished) ac.abort();
  });
  return ac.signal;
}

/**
 * Voice: settings, speech in (`/voice/transcribe`), speech out (`/voice/speech`, streamed MP3)
 * and live meetings. The ElevenLabs key stays in the daemon; clients only ever see audio and text.
 */
export function voiceRoutes(app: FastifyInstance, s: Services): void {
  const voice = () => present(s.voice, 'voice');
  const meetings = () => present(s.meetings, 'meetings');

  app.get('/voice', async (): Promise<VoiceStatus> => voice().status());
  app.put('/voice', async (req): Promise<VoiceStatus> => voice().configure(body(req, voiceConfigPatch)));
  app.get('/voice/voices', async (req): Promise<{ voices: VoiceOption[] }> => ({ voices: await voice().listVoices({ refresh: query(req, voicesQ).refresh ?? false }) }));
  app.put('/orgs/:orgId/agents/:agentId/voice', async (req): Promise<VoiceStatus> => {
    const org = orgOf(s, req);
    const agent = resolveAgent(s, org.id, param(req, 'agentId'));
    return voice().setAgentVoice(org.id, agent.id, body(req, agentVoice).voiceId);
  });

  // GET so an <audio> element can stream it directly (the session cookie authenticates).
  app.get('/voice/speech', async (req, reply) => {
    const q = query(req, speechQ);
    const speech = await voice().speak({ text: q.text, agentId: q.agentId ?? null, voiceId: q.voiceId ?? null }, abortOnClose(reply));
    reply.header('content-type', speech.contentType).header('cache-control', 'private, no-store');
    return reply.send(Readable.fromWeb(speech.body as import('node:stream/web').ReadableStream<Uint8Array>));
  });

  // Meeting reads and owner turns.
  app.get('/orgs/:orgId/meetings', async (req): Promise<MeetingDto[]> => meetings().list(orgOf(s, req).id, query(req, meetingsQ)));
  app.post('/orgs/:orgId/meetings', async (req): Promise<MeetingDto> => {
    const org = orgOf(s, req);
    const input = body(req, createMeeting);
    return meetings().create(org.id, { ...(input.title ? { title: input.title } : {}), agentIds: input.agentIds.map((a) => resolveAgent(s, org.id, a).id) });
  });
  app.get('/orgs/:orgId/meetings/:meetingId', async (req): Promise<MeetingDetail> => meetings().get(orgOf(s, req).id, param(req, 'meetingId')));
  app.post('/orgs/:orgId/meetings/:meetingId/turns', async (req): Promise<MeetingTurnResult> =>
    meetings().say(orgOf(s, req).id, param(req, 'meetingId'), body(req, meetingSay).text));
  app.put('/orgs/:orgId/meetings/:meetingId/actions/:actionId', async (req): Promise<MeetingDto> =>
    meetings().setActionStatus(orgOf(s, req).id, param(req, 'meetingId'), param(req, 'actionId'), body(req, actionStatus).status));
  app.post('/orgs/:orgId/meetings/:meetingId/end', async (req): Promise<MeetingDetail> => meetings().end(orgOf(s, req).id, param(req, 'meetingId')));
  app.delete('/orgs/:orgId/meetings/:meetingId', async (req) => {
    meetings().remove(orgOf(s, req).id, param(req, 'meetingId'));
    return { ok: true as const };
  });

  // Raw-audio bodies live in their own scope so the octet-stream parser does not leak to other routes.
  void app.register(async (r) => {
    r.addContentTypeParser(RAW, { parseAs: 'buffer', bodyLimit: MAX_AUDIO_BYTES }, (_req, data, done) => done(null, data));

    r.post('/voice/transcribe', { bodyLimit: MAX_AUDIO_BYTES }, async (req, reply): Promise<TranscriptResult> =>
      voice().transcribe(audioBody(req), query(req, audioQ).type, abortOnClose(reply)));

    r.post('/orgs/:orgId/meetings/:meetingId/audio', { bodyLimit: MAX_AUDIO_BYTES }, async (req): Promise<{ transcript: string; result: MeetingTurnResult | null }> => {
      const org = orgOf(s, req);
      const meetingId = param(req, 'meetingId');
      meetings().get(org.id, meetingId); // 404 before spending on transcription
      const heard = await voice().transcribe(audioBody(req), query(req, audioQ).type);
      if (!heard.text) return { transcript: '', result: null };
      return { transcript: heard.text, result: await meetings().say(org.id, meetingId, heard.text) };
    });
  });
}
