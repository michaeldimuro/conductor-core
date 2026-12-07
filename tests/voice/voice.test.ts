import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiServer, type ApiServer } from '../../src/api/index.js';
import { createFake, stub, type Fake } from '../api/fake-services.js';
import type { MemoryService } from '../../src/contracts/services.js';
import type { UtilityModel } from '../../src/contracts/kernel.js';
import { createMeetingService, createVoiceService, type ElevenLabsClient, type MeetingRuntime } from '../../src/voice/index.js';

const KEY = 'sk_test_voice_key_value';

function fakeClient(): ElevenLabsClient & { calls: { speak: unknown[]; transcribe: unknown[] } } {
  const calls = { speak: [] as unknown[], transcribe: [] as unknown[] };
  return {
    calls,
    listVoices: vi.fn(async (key: string) => {
      expect(key).toBe(KEY);
      return [{ voiceId: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah', category: 'premade', description: null, previewUrl: null, labels: {} },
        { voiceId: 'CwhRBWXzGAHq8TQ4Fs17', name: 'Roger', category: 'premade', description: null, previewUrl: null, labels: {} }];
    }),
    speak: vi.fn(async (key: string, req) => {
      expect(key).toBe(KEY);
      calls.speak.push(req);
      return { contentType: 'audio/mpeg', body: new Blob([new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3])]).stream() };
    }),
    speakTimed: vi.fn(async () => ({ audio: Buffer.alloc(0), characters: [], starts: [], ends: [] })),
    soundEffect: vi.fn(async () => Buffer.alloc(0)),
    music: vi.fn(async () => Buffer.alloc(0)),
    transcribe: vi.fn(async (key: string, audio: Buffer, opts) => {
      expect(key).toBe(KEY);
      calls.transcribe.push({ bytes: audio.length, ...opts });
      return { text: 'Ada, how is the launch going?', languageCode: 'eng' };
    }),
  };
}

let fake: Fake;
let api: ApiServer;
let client: ReturnType<typeof fakeClient>;
let utility: { complete: ReturnType<typeof vi.fn> };
let runtime: MeetingRuntime & { chat: ReturnType<typeof vi.fn> };
let meetings: ReturnType<typeof createMeetingService>;

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  api.app.inject({ method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${fake.ownerToken}`, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });

beforeEach(async () => {
  fake = createFake();
  client = fakeClient();
  utility = { complete: vi.fn() };
  runtime = { chat: vi.fn(async () => ({ reply: 'Signups are at 412, up 9 percent this week.', runId: 'run_handoff' })) };
  const memory = stub<MemoryService>({ getProfileDoc: () => 'Launch is set for March 3.' });
  fake.services.voice = createVoiceService(fake.kernel, { org: fake.org, client });
  meetings = createMeetingService(fake.kernel, { org: fake.org, work: fake.work, memory, utility: utility as unknown as UtilityModel, runtime });
  fake.services.meetings = meetings;
  api = await createApiServer(fake.services, { uiDir: '/nonexistent/conductor-ui' });
});
afterEach(async () => {
  await meetings.settle();
  await api.close();
  fake.dispose();
});

describe('voice settings', () => {
  it('is not ready until the key is stored, and never returns the key', async () => {
    let res = await call('GET', '/voice');
    expect(res.json()).toMatchObject({ provider: 'elevenlabs', secretRef: 'voice/elevenlabs', ready: false, ttsModel: 'eleven_flash_v2_5' });
    expect((await call('GET', '/voice/voices')).statusCode).toBe(503);

    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    res = await call('GET', '/voice');
    expect(res.json().ready).toBe(true);
    expect(res.body).not.toContain(KEY);
  });

  it('validates and saves the config and per-agent voices', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    const put = await call('PUT', '/voice', { defaultVoiceId: 'EXAVITQu4vr4xnSDxMaL', ttsModel: 'eleven_turbo_v2_5' });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ defaultVoiceId: 'EXAVITQu4vr4xnSDxMaL', ttsModel: 'eleven_turbo_v2_5' });
    expect((await call('PUT', '/voice', { ttsModel: 'robot' })).statusCode).toBe(400);
    expect((await call('PUT', '/voice', { secretRef: '../etc' })).statusCode).toBe(400);

    const agentVoice = await call('PUT', `/orgs/${fake.orgA.slug}/agents/${fake.agent.id}/voice`, { voiceId: 'CwhRBWXzGAHq8TQ4Fs17' });
    expect(agentVoice.json().agentVoices).toEqual({ [fake.agent.id]: 'CwhRBWXzGAHq8TQ4Fs17' });
    // An agent of another org is not reachable through this org.
    expect((await call('PUT', `/orgs/${fake.orgB.slug}/agents/${fake.agent.id}/voice`, { voiceId: 'CwhRBWXzGAHq8TQ4Fs17' })).statusCode).toBe(404);

    const voices = await call('GET', '/voice/voices');
    expect(voices.json().voices.map((v: { name: string }) => v.name)).toEqual(['Roger', 'Sarah']);
  });

  it('streams speech in the agent\'s voice and transcribes raw audio', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    await call('PUT', `/orgs/${fake.orgA.slug}/agents/${fake.agent.id}/voice`, { voiceId: 'CwhRBWXzGAHq8TQ4Fs17' });

    const speech = await call('GET', `/voice/speech?text=${encodeURIComponent('Hello there.')}&agentId=${fake.agent.id}`);
    expect(speech.statusCode).toBe(200);
    expect(speech.headers['content-type']).toBe('audio/mpeg');
    expect(speech.rawPayload.subarray(0, 3).toString()).toBe('ID3');
    expect(client.calls.speak[0]).toEqual({ text: 'Hello there.', voiceId: 'CwhRBWXzGAHq8TQ4Fs17', model: 'eleven_flash_v2_5' });
    expect((await call('GET', '/voice/speech?text=')).statusCode).toBe(400);

    const heard = await api.app.inject({
      method: 'POST', url: '/api/v1/voice/transcribe?type=audio/webm;codecs=opus',
      headers: { authorization: `Bearer ${fake.ownerToken}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('fake-opus-bytes'),
    });
    expect(heard.statusCode).toBe(200);
    expect(heard.json()).toEqual({ text: 'Ada, how is the launch going?', languageCode: 'eng' });
    expect(client.calls.transcribe[0]).toMatchObject({ bytes: 15, mime: 'audio/webm;codecs=opus', model: 'scribe_v2' });
  });

  it('does not abort transcription once the upload has been read (real socket)', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    client.transcribe = vi.fn(async (_key: string, _audio: Buffer, opts: { signal?: AbortSignal }) => {
      await new Promise((r) => setTimeout(r, 30));
      if (opts.signal?.aborted) throw new Error('aborted too early');
      return { text: 'still here', languageCode: 'eng' };
    });
    await api.listen('127.0.0.1', 0);
    const { port } = api.app.server.address() as import('node:net').AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/voice/transcribe?type=audio/webm`, {
      method: 'POST', headers: { authorization: `Bearer ${fake.ownerToken}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(2048),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'still here', languageCode: 'eng' });
  });
});

describe('meetings', () => {
  const start = async () => (await call('POST', `/orgs/${fake.orgA.slug}/meetings`, { agentIds: [fake.agent.slug] })).json();

  it('answers live in the agent\'s persona and records action items', async () => {
    utility.complete.mockResolvedValue({
      text: '', tokensIn: 10, tokensOut: 10, costUsd: 0.002, offline: false,
      json: { replies: [{ agent: fake.agent.slug, text: 'On track for March 3.' }], handoffs: [], actions: [{ agent: fake.agent.name, title: 'Send the launch checklist', detail: 'A one-page checklist' }] },
    });
    const m = await start();
    expect(m).toMatchObject({ status: 'live', agentIds: [fake.agent.id] });

    const res = await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/turns`, { text: 'How is the launch going?' });
    expect(res.statusCode).toBe(200);
    const out = res.json();
    expect(out.owner).toMatchObject({ speaker: 'owner', text: 'How is the launch going?' });
    expect(out.replies).toEqual([expect.objectContaining({ speaker: fake.agent.id, source: 'live', text: 'On track for March 3.' })]);
    expect(out.actionItems).toEqual([expect.objectContaining({ agentId: fake.agent.id, title: 'Send the launch checklist', status: 'proposed' })]);
    const req = utility.complete.mock.calls[0]![0];
    expect(req).toMatchObject({ purpose: 'chat', json: true, orgId: fake.orgA.id });
    expect(req.prompt).toContain('Launch is set for March 3.');
    expect(runtime.chat).not.toHaveBeenCalled();
  });

  it('hands real work to an agent run that reports back into the meeting', async () => {
    utility.complete.mockResolvedValue({
      text: '', tokensIn: 1, tokensOut: 1, costUsd: 0, offline: false,
      json: { replies: [{ agent: fake.agent.slug, text: 'Let me pull the numbers.' }], handoffs: [{ agent: fake.agent.slug, request: 'Get this week\'s signup count' }], actions: [] },
    });
    const events: unknown[] = [];
    fake.kernel.bus.on('meeting.turn', (p) => { events.push(p); });
    const m = await start();
    const out = (await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/turns`, { text: 'How many signups this week?' })).json();
    expect(out.handoffs).toEqual([expect.objectContaining({ speaker: fake.agent.id, source: 'run', status: 'working' })]);
    await meetings.settle();
    expect(runtime.chat).toHaveBeenCalledWith(fake.orgA.id, fake.agent.id, expect.stringContaining('Get this week\'s signup count'), { history: false });
    const detail = (await call('GET', `/orgs/${fake.orgA.slug}/meetings/${m.id}`)).json();
    expect(detail.turns.at(-1)).toMatchObject({ source: 'run', status: 'done', text: 'Signups are at 412, up 9 percent this week.', runId: 'run_handoff' });
    expect(events.at(-1)).toMatchObject({ meetingId: m.id, status: 'done' });
  });

  it('falls back to a real agent run when the live model gives nothing usable', async () => {
    utility.complete.mockResolvedValue({ text: 'not json', json: null, tokensIn: 0, tokensOut: 0, costUsd: 0, offline: true });
    const m = await start();
    const out = (await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/turns`, { text: 'What did you ship yesterday?' })).json();
    expect(out.replies).toHaveLength(1);
    expect(out.handoffs).toHaveLength(1);
    await meetings.settle();
    expect(runtime.chat).toHaveBeenCalledWith(fake.orgA.id, fake.agent.id, expect.stringContaining('What did you ship yesterday?'), { history: false });
  });

  it('takes a spoken turn as raw audio', async () => {
    await fake.kernel.secrets.set('voice/elevenlabs', KEY);
    utility.complete.mockResolvedValue({ text: '', json: { replies: [{ agent: fake.agent.slug, text: 'Going well.' }] }, tokensIn: 0, tokensOut: 0, costUsd: 0, offline: false });
    const m = await start();
    const res = await api.app.inject({
      method: 'POST', url: `/api/v1/orgs/${fake.orgA.slug}/meetings/${m.id}/audio?type=audio/webm`,
      headers: { authorization: `Bearer ${fake.ownerToken}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('opus'),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ transcript: 'Ada, how is the launch going?', result: { replies: [{ text: 'Going well.' }] } });
  });

  it('ends with a summary and files kept action items as issues', async () => {
    utility.complete
      .mockResolvedValueOnce({
        text: '', costUsd: 0, tokensIn: 0, tokensOut: 0, offline: false,
        json: { replies: [{ agent: fake.agent.slug, text: 'Will do.' }], actions: [{ agent: fake.agent.slug, title: 'Draft the press note', detail: '' }, { agent: fake.agent.slug, title: 'Book a venue', detail: '' }] },
      })
      .mockResolvedValueOnce({ text: 'We agreed on the launch plan.', json: null, costUsd: 0.001, tokensIn: 0, tokensOut: 0, offline: false });
    const m = await start();
    const turn = (await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/turns`, { text: 'Please draft the press note and book a venue.' })).json();
    const drop = turn.actionItems[1].id;
    expect((await call('PUT', `/orgs/${fake.orgA.slug}/meetings/${m.id}/actions/${drop}`, { status: 'dropped' })).statusCode).toBe(200);

    const ended = await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/end`);
    expect(ended.statusCode).toBe(200);
    const { meeting } = ended.json();
    expect(meeting).toMatchObject({ status: 'ended', summary: 'We agreed on the launch plan.' });
    expect(meeting.actionItems.map((a: { status: string }) => a.status)).toEqual(['created', 'dropped']);
    expect(fake.work.createIssue).toHaveBeenCalledTimes(1);
    expect(fake.work.createIssue.mock.calls[0]![1]).toMatchObject({ title: 'Draft the press note', assigneeAgentId: fake.agent.id, status: 'todo' });

    expect((await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/turns`, { text: 'one more thing' })).statusCode).toBe(409);
    expect((await call('POST', `/orgs/${fake.orgA.slug}/meetings/${m.id}/end`)).statusCode).toBe(409);
  });

  it('keeps meetings inside their org and validates invitations', async () => {
    const m = await start();
    expect((await call('GET', `/orgs/${fake.orgB.slug}/meetings/${m.id}`)).statusCode).toBe(404);
    expect((await call('POST', `/orgs/${fake.orgA.slug}/meetings`, { agentIds: [] })).statusCode).toBe(400);
    expect((await call('POST', `/orgs/${fake.orgA.slug}/meetings`, { agentIds: [fake.agentB.id] })).statusCode).toBe(404);
    expect((await call('GET', `/orgs/${fake.orgA.slug}/meetings`)).json()).toHaveLength(1);
    expect((await call('DELETE', `/orgs/${fake.orgA.slug}/meetings/${m.id}`)).statusCode).toBe(200);
    expect((await call('GET', `/orgs/${fake.orgA.slug}/meetings`)).json()).toHaveLength(0);
  });
});
