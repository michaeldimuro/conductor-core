import { errorMessage } from '../../shared/errors.js';
import { abortableSleep, asRecord, asString } from '../util.js';

/** Gateway intents: servers, server messages, direct messages, and the privileged message text. */
export const INTENT_GUILDS = 1 << 0;
export const INTENT_GUILD_MESSAGES = 1 << 9;
export const INTENT_DIRECT_MESSAGES = 1 << 12;
export const INTENT_MESSAGE_CONTENT = 1 << 15;
export const DEFAULT_INTENTS = INTENT_GUILDS | INTENT_GUILD_MESSAGES | INTENT_DIRECT_MESSAGES | INTENT_MESSAGE_CONTENT;

/** Close codes after which reconnecting with the same settings cannot succeed. */
const FATAL_CLOSE: Record<number, string> = {
  4004: 'Discord rejected the bot token. Reset it under Bot in the Developer Portal and paste the new one.',
  4010: 'Discord rejected the shard settings.',
  4011: 'This bot is in too many servers to run without sharding.',
  4012: 'Discord rejected the gateway API version.',
  4013: 'Discord rejected the gateway intents.',
  4014: 'Discord refused the Message Content intent. Turn on MESSAGE CONTENT INTENT under Bot → Privileged Gateway Intents in the Developer Portal.',
};

export class DiscordGatewayClosed extends Error {
  constructor(readonly code: number, reason: string) {
    super(FATAL_CLOSE[code] ?? `discord gateway closed (${code}${reason ? `: ${reason}` : ''})`);
  }
}

export interface DiscordReady {
  botUserId: string | null;
  applicationId: string | null;
  /** False when Discord refused MESSAGE_CONTENT: only DMs and @mentions carry text. */
  messageContent: boolean;
}

export interface DiscordGatewayOptions {
  /** `GET /gateway/bot` → the wss:// URL to connect to. */
  url(): Promise<string>;
  token: string;
  intents?: number;
  onDispatch(type: string, data: Record<string, unknown>): void;
  health(error: string | null): void;
  signal: AbortSignal;
  /** How long a connection may take to reach READY (default 20 s). */
  readyTimeoutMs?: number;
}

const OPEN = 1;
const withQuery = (base: string) => `${base.replace(/\/+$/, '')}/?v=10&encoding=json`;

/**
 * The Discord Gateway over Node's global WebSocket: how a bot receives
 * ordinary messages and @mentions (interactions alone carry only slash
 * commands and button presses). Resolves on the first READY; afterwards it
 * heartbeats, resumes the session after drops, and reconnects with backoff.
 */
export async function startDiscordGateway(o: DiscordGatewayOptions): Promise<DiscordReady> {
  let intents = o.intents ?? DEFAULT_INTENTS;
  let socket: WebSocket | null = null;
  let sessionId: string | null = null;
  let resumeUrl: string | null = null;
  let seq: number | null = null;
  let gatewayUrl = '';
  const ready: DiscordReady = { botUserId: null, applicationId: null, messageContent: true };

  const connect = (resume: boolean): Promise<void> => new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(withQuery(resume && resumeUrl ? resumeUrl : gatewayUrl));
    socket = ws;
    let settled = false;
    let acked = true;
    let beatTimer: NodeJS.Timeout | null = null;
    const readyTimer = setTimeout(() => ws.close(4000, 'no READY'), o.readyTimeoutMs ?? 20_000);
    readyTimer.unref?.();
    const send = (op: number, d: unknown) => {
      if (ws.readyState === OPEN) ws.send(JSON.stringify({ op, d }));
    };
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      o.health(null);
      resolve();
    };
    const scheduleBeat = (ms: number, interval: number) => {
      beatTimer = setTimeout(() => {
        // No ACK since the last beat: the connection is a zombie. Drop it and resume.
        if (!acked) return ws.close(4000, 'heartbeat not acknowledged');
        acked = false;
        send(1, seq);
        scheduleBeat(interval, interval);
      }, ms);
      beatTimer.unref?.();
    };

    ws.addEventListener('message', (event) => {
      let frame: Record<string, unknown>;
      try {
        frame = asRecord(JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)));
      } catch {
        return;
      }
      if (typeof frame.s === 'number') seq = frame.s;
      const d = asRecord(frame.d);
      switch (frame.op) {
        case 10: { // HELLO
          const interval = typeof d.heartbeat_interval === 'number' && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;
          scheduleBeat(Math.floor(interval * Math.random()), interval);
          if (resume && sessionId) send(6, { token: o.token, session_id: sessionId, seq });
          else send(2, { token: o.token, intents, properties: { os: process.platform, browser: 'conductor', device: 'conductor' } });
          return;
        }
        case 11: acked = true; return; // HEARTBEAT ACK
        case 1: send(1, seq); return; // the server asks for a beat now
        case 7: ws.close(4000, 'reconnect requested'); return;
        case 9: // INVALID SESSION: `d` says whether it can be resumed
          if (frame.d !== true) {
            sessionId = null;
            seq = null;
          }
          setTimeout(() => ws.close(4000, 'invalid session'), 1_000 + Math.floor(Math.random() * 4_000)).unref?.();
          return;
        case 0: {
          const type = asString(frame.t) ?? '';
          if (type === 'READY') {
            sessionId = asString(d.session_id);
            resumeUrl = asString(d.resume_gateway_url);
            ready.botUserId = asString(asRecord(d.user).id);
            ready.applicationId = asString(asRecord(d.application).id);
            settle();
            return;
          }
          if (type === 'RESUMED') return settle();
          try {
            o.onDispatch(type, d);
          } catch {
            /* handlers log their own failures */
          }
        }
      }
    });
    ws.addEventListener('error', () => { /* a close event always follows */ });
    ws.addEventListener('close', (event) => {
      clearTimeout(readyTimer);
      if (beatTimer) clearTimeout(beatTimer);
      if (socket === ws) socket = null;
      if (!settled) {
        settled = true;
        reject(new DiscordGatewayClosed(event.code, event.reason));
        return;
      }
      if (o.signal.aborted) return;
      if (FATAL_CLOSE[event.code]) {
        o.health(FATAL_CLOSE[event.code]!);
        if (event.code !== 4014 || !(intents & INTENT_MESSAGE_CONTENT)) return;
        intents &= ~INTENT_MESSAGE_CONTENT;
        ready.messageContent = false;
      }
      void reconnect();
    });
  });

  /** First connection, dropping the privileged intent if Discord refuses it. */
  const identify = async (): Promise<void> => {
    gatewayUrl = await o.url();
    if (!/^wss?:\/\//.test(gatewayUrl)) throw new Error('discord returned an invalid gateway URL');
    try {
      await connect(false);
    } catch (err) {
      if (!(err instanceof DiscordGatewayClosed) || err.code !== 4014 || !(intents & INTENT_MESSAGE_CONTENT)) throw err;
      intents &= ~INTENT_MESSAGE_CONTENT;
      ready.messageContent = false;
      await connect(false);
    }
  };

  const reconnect = async (): Promise<void> => {
    let backoff = 1_000;
    while (!o.signal.aborted) {
      await abortableSleep(backoff, o.signal);
      if (o.signal.aborted) return;
      try {
        if (sessionId) await connect(true);
        else await identify();
        return;
      } catch (err) {
        if (err instanceof DiscordGatewayClosed && err.code === 4004) {
          o.health(errorMessage(err));
          return;
        }
        o.health(errorMessage(err));
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  };

  o.signal.addEventListener('abort', () => socket?.close(1000, 'stopping'), { once: true });
  await identify();
  return ready;
}
