import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedAgent, seedDept, seedOrg } from '../helpers/kernel.js';
import { startGateways, type Gateways } from '../../src/gateways/index.js';
import { DEFAULT_INTENTS, INTENT_MESSAGE_CONTENT } from '../../src/gateways/platforms/discord-gateway.js';
import type { Gateway, Organization } from '../../src/contracts/rows.js';
import { createFakeServices, insertGateway, updateGateway, waitFor, type FakeServices } from './fake-services.js';
import { startDiscordMock, type DiscordMock } from './mock-servers.js';

const BOT_TOKEN = 'discord-bot-token-for-tests';
const BOT_ID = '42';
const APP_ID = '123456789012345678';
const DM = '111';
const CHANNEL = '222';
const OTHER_CHANNEL = '333';
const USER = '900800700600';

interface Frame { op: number; d: Record<string, unknown> }
type Socket = { send(data: string): void; close(code?: number, reason?: string): void; on(event: 'message', fn: (data: Buffer) => void): void };

/** A Discord Gateway stand-in: HELLO, IDENTIFY → READY, RESUME → RESUMED, and dispatches on demand. */
async function startFakeGateway(opts: { refuseContentIntent?: boolean } = {}) {
  const sockets: Socket[] = [];
  const frames: Frame[] = [];
  let seq = 0;
  const app = Fastify();
  await app.register(websocket);
  app.get('/', { websocket: true }, (socket: Socket) => {
    sockets.push(socket);
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Frame;
      frames.push(frame);
      if (frame.op === 2) {
        if (opts.refuseContentIntent && (Number(frame.d.intents) & INTENT_MESSAGE_CONTENT)) return socket.close(4014, 'Disallowed intent(s).');
        socket.send(JSON.stringify({ op: 0, t: 'READY', s: ++seq, d: { session_id: 'sess-1', resume_gateway_url: url, user: { id: BOT_ID, bot: true }, application: { id: APP_ID } } }));
      }
      if (frame.op === 6) socket.send(JSON.stringify({ op: 0, t: 'RESUMED', s: ++seq, d: {} }));
    });
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    url, sockets, frames,
    dispatch: (t: string, d: Record<string, unknown>) => sockets.at(-1)!.send(JSON.stringify({ op: 0, t, s: ++seq, d })),
    send: (frame: Record<string, unknown>) => sockets.at(-1)!.send(JSON.stringify(frame)),
    close: () => app.close(),
  };
}

const message = (channel: string, content: string, extra: Record<string, unknown> = {}) => ({
  id: String(Math.floor(Math.random() * 1e9)), type: 0, channel_id: channel, content, author: { id: USER, username: 'owner' }, mentions: [], ...extra,
});

describe('gateways / discord over the Gateway', () => {
  let f: FakeServices;
  let discord: DiscordMock;
  let fake: Awaited<ReturnType<typeof startFakeGateway>>;
  let gw: Gateways | null;
  let acme: Organization;
  let row: Gateway;

  const posted = () => discord.calls.filter((c) => c.method === 'POST' && /^\/channels\/\d+\/messages$/.test(c.path));
  const setup = async (opts: Parameters<typeof startFakeGateway>[0] = {}, config: Record<string, unknown> = {}) => {
    fake = await startFakeGateway(opts);
    discord.setGatewayUrl(fake.url);
    row = insertGateway(f.k, { kind: 'discord', orgId: acme.id, authRef: 'discord-bot', config: { apiBaseUrl: discord.url, allowedChatIds: [DM, CHANNEL], ...config } });
    gw = await startGateways(f.services, { pollMs: 0 });
    return gw;
  };

  beforeEach(async () => {
    f = createFakeServices();
    discord = await startDiscordMock(BOT_TOKEN);
    gw = null;
    await f.k.secrets.set('discord-bot', BOT_TOKEN);
    acme = seedOrg(f.k, 'Acme');
    seedAgent(f.k, acme.id, seedDept(f.k, acme.id).id, 'Ada');
  });
  afterEach(async () => {
    await gw?.stop();
    await fake?.close();
    await discord.close();
    f.dispose();
  });

  it('identifies with the message intents, needs no public key, and registers commands for the app it learns', async () => {
    const g = await setup();
    expect(g.status().find((s) => s.id === row.id)).toMatchObject({ status: 'active', lastError: null });
    const identify = fake.frames.find((x) => x.op === 2)!;
    expect(identify.d).toMatchObject({ token: BOT_TOKEN, intents: DEFAULT_INTENTS });
    expect(discord.calls.some((c) => c.method === 'PUT' && c.path === `/applications/${APP_ID}/commands`)).toBe(true);
  });

  it('delivers a plain direct message and replies, with a typing indicator', async () => {
    await setup();
    fake.dispatch('MESSAGE_CREATE', message(DM, 'What is blocked today?'));
    await waitFor(() => posted().find((c) => c.path === `/channels/${DM}/messages` && c.body.content === 'echo: What is blocked today?'), 'DM reply');
    expect(discord.calls.some((c) => c.path === `/channels/${DM}/typing`)).toBe(true);
    expect(f.comments.map((c) => c.body)).toContain('What is blocked today?');
  });

  it('chats freely in an allow-listed server channel, strips the @mention, and ignores itself, other bots and unpaired channels', async () => {
    await setup();
    fake.dispatch('MESSAGE_CREATE', message(CHANNEL, 'free chat in the channel', { guild_id: '9' }));
    await waitFor(() => posted().find((c) => c.body.content === 'echo: free chat in the channel'), 'channel reply');

    fake.dispatch('MESSAGE_CREATE', message(CHANNEL, `<@${BOT_ID}> summarise the week`, { guild_id: '9', mentions: [{ id: BOT_ID }] }));
    await waitFor(() => posted().find((c) => c.body.content === 'echo: summarise the week'), 'mention reply');

    const before = discord.calls.length;
    fake.dispatch('MESSAGE_CREATE', { ...message(CHANNEL, 'my own echo', { guild_id: '9' }), author: { id: BOT_ID, bot: true } });
    fake.dispatch('MESSAGE_CREATE', { ...message(CHANNEL, 'another bot', { guild_id: '9' }), author: { id: '77', bot: true } });
    fake.dispatch('MESSAGE_CREATE', message(OTHER_CHANNEL, 'chatter the bot can see', { guild_id: '9' }));
    fake.dispatch('MESSAGE_CREATE', message(CHANNEL, 'joined', { guild_id: '9', type: 7 }));
    // A sentinel proves the earlier dispatches were processed (and ignored) before we look.
    fake.dispatch('MESSAGE_CREATE', message(DM, 'sentinel'));
    await waitFor(() => posted().find((c) => c.body.content === 'echo: sentinel'), 'sentinel');
    const since = discord.calls.slice(before).filter((c) => c.method === 'POST' && /messages$/.test(c.path));
    expect(since.map((c) => c.body.content)).toEqual(['echo: sentinel']);

    // An @mention in a channel that is not paired gets the refusal, not silence.
    fake.dispatch('MESSAGE_CREATE', message(OTHER_CHANNEL, `<@!${BOT_ID}> hello?`, { guild_id: '9', mentions: [{ id: BOT_ID }] }));
    await waitFor(() => posted().find((c) => c.path === `/channels/${OTHER_CHANNEL}/messages`), 'refusal');
  });

  it('with requireMention, only @mentions get through in server channels; DMs still do', async () => {
    await setup({}, { requireMention: true });
    fake.dispatch('MESSAGE_CREATE', message(CHANNEL, 'not for the bot', { guild_id: '9' }));
    fake.dispatch('MESSAGE_CREATE', message(CHANNEL, `<@${BOT_ID}> for the bot`, { guild_id: '9', mentions: [{ id: BOT_ID }] }));
    fake.dispatch('MESSAGE_CREATE', message(DM, 'direct'));
    await waitFor(() => posted().find((c) => c.body.content === 'echo: direct'), 'DM');
    await waitFor(() => posted().find((c) => c.body.content === 'echo: for the bot'), 'mention');
    expect(posted().some((c) => c.body.content === 'echo: not for the bot')).toBe(false);
  });

  it('answers slash commands that arrive over the Gateway with an interaction callback', async () => {
    await setup();
    fake.dispatch('INTERACTION_CREATE', {
      id: '777', token: 'tok-abc', type: 2, channel_id: DM, user: { id: USER },
      data: { name: 'chat', options: [{ type: 3, name: 'text', value: 'via slash' }] },
    });
    await waitFor(() => discord.calls.find((c) => c.path === '/interactions/777/tok-abc/callback'), 'callback');
    expect(discord.calls.find((c) => c.path === '/interactions/777/tok-abc/callback')!.body).toEqual({ type: 4, data: { content: 'On it.', flags: 64 } });
    await waitFor(() => posted().find((c) => c.body.content === 'echo: via slash'), 'reply');
  });

  it('falls back to DMs and @mentions when Discord refuses the Message Content intent', async () => {
    const g = await setup({ refuseContentIntent: true });
    expect(g.status().find((s) => s.id === row.id)).toMatchObject({ status: 'active' });
    const identifies = fake.frames.filter((x) => x.op === 2).map((x) => Number(x.d.intents));
    expect(identifies).toEqual([DEFAULT_INTENTS, DEFAULT_INTENTS & ~INTENT_MESSAGE_CONTENT]);
  });

  it('resumes the session when Discord asks it to reconnect', async () => {
    await setup();
    fake.send({ op: 7, d: null });
    await waitFor(() => fake.frames.find((x) => x.op === 6), 'resume', 10_000);
    expect(fake.frames.find((x) => x.op === 6)!.d).toMatchObject({ token: BOT_TOKEN, session_id: 'sess-1' });
    expect(fake.sockets).toHaveLength(2);
    fake.dispatch('MESSAGE_CREATE', message(DM, 'after the resume'));
    await waitFor(() => posted().find((c) => c.body.content === 'echo: after the resume'), 'reply after resume');
  });

  it('surfaces a rejected token as the gateway error', async () => {
    fake = await startFakeGateway();
    discord.setGatewayUrl(fake.url);
    await f.k.secrets.set('discord-bad', 'not-the-token');
    const bad = insertGateway(f.k, { kind: 'discord', orgId: acme.id, authRef: 'discord-bad', config: { apiBaseUrl: discord.url } });
    gw = await startGateways(f.services, { pollMs: 0 });
    expect(gw.status().find((s) => s.id === bad.id)).toMatchObject({ status: 'error' });
    updateGateway(f.k, bad.id, { status: 'disabled' });
  });
});
