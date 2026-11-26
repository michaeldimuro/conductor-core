/**
 * Browser side of voice: capture speech from the mic (with simple voice-activity
 * detection so a turn ends when you stop talking), and play agent replies as
 * streamed speech from the daemon. The ElevenLabs key never reaches the browser.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from './api.js';

export { speakable, speechChunks } from './speech-text.js';
import { speakable, speechChunks } from './speech-text.js';

/* ── Speech out ── */

const SILENCE = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

export interface SpeakerState {
  speaking: boolean;
  /** Who is talking (agent id), so the UI can highlight them. */
  speaker: string | null;
}

interface Utterance { text: string; agentId: string | null; resolve: () => void }

/**
 * One speech queue for the whole tab. Two <audio> elements alternate so the next
 * sentence downloads while the current one plays; `stop()` cuts speech off at once (barge-in).
 */
class Speaker {
  private readonly els: HTMLAudioElement[] = [];
  private queue: Array<{ url: string; agentId: string | null; done?: () => void }> = [];
  private playing: HTMLAudioElement | null = null;
  private state: SpeakerState = { speaking: false, speaker: null };
  private readonly listeners = new Set<() => void>();
  private generation = 0;

  private el(i: number): HTMLAudioElement {
    if (!this.els[i]) {
      const a = new Audio();
      a.preload = 'auto';
      this.els[i] = a;
    }
    return this.els[i]!;
  }

  /** Call from a click/tap handler: Safari only lets audio play from elements first started by a gesture. */
  unlock(): void {
    for (const i of [0, 1]) {
      const a = this.el(i);
      if (a.dataset.unlocked) continue;
      a.src = SILENCE;
      void a.play().then(() => { a.dataset.unlocked = '1'; }, () => {});
    }
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = () => this.state;
  private set(next: SpeakerState): void {
    if (next.speaking === this.state.speaking && next.speaker === this.state.speaker) return;
    this.state = next;
    for (const l of this.listeners) l();
  }

  /** Queue `text` (Markdown is fine) in the agent's voice. Resolves when it has been spoken or cut off. */
  say(text: string, agentId: string | null = null): Promise<void> {
    const clean = speakable(text);
    if (!clean) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const chunks = speechChunks(clean);
      chunks.forEach((c, i) => this.queue.push({
        url: api.speechUrl(c, agentId ? { agentId } : {}), agentId,
        ...(i === chunks.length - 1 ? { done: resolve } : {}),
      }));
      if (!this.playing) this.next();
    });
  }

  stop(): void {
    this.generation++;
    const pending = this.queue;
    this.queue = [];
    for (const a of this.els) {
      a.pause();
      a.removeAttribute('src');
      a.load();
    }
    this.playing = null;
    for (const p of pending) p.done?.();
    this.set({ speaking: false, speaker: null });
  }

  private next(): void {
    const item = this.queue.shift();
    if (!item) {
      this.playing = null;
      this.set({ speaking: false, speaker: null });
      return;
    }
    const gen = this.generation;
    const a = this.playing === this.el(0) ? this.el(1) : this.el(0);
    this.playing = a;
    const finish = () => {
      a.onended = a.onerror = null;
      item.done?.();
      if (gen === this.generation) this.next();
    };
    a.onended = finish;
    a.onerror = finish;
    if (a.src !== item.url) a.src = item.url;
    this.set({ speaking: true, speaker: item.agentId });
    void a.play().catch(finish);
    // Start downloading the following sentence on the other element.
    const upcoming = this.queue[0];
    const other = a === this.el(0) ? this.el(1) : this.el(0);
    if (upcoming && other.src !== upcoming.url) other.src = upcoming.url;
  }
}

export const speaker = new Speaker();

export function useSpeaker(): SpeakerState {
  return useSyncExternalStore(speaker.subscribe, speaker.snapshot);
}

/* ── Speech in ── */

export type MicPhase = 'off' | 'listening' | 'hearing';

export interface ListenOptions {
  /** A finished utterance (speech followed by silence). */
  onUtterance: (audio: Blob) => void;
  /** Speech started: use it to interrupt playback (barge-in). */
  onSpeechStart?: () => void;
  onPhase?: (phase: MicPhase) => void;
  /** Keep listening after an utterance (hands-free) instead of stopping. */
  continuous?: boolean;
  /** Quiet time that ends a turn. */
  silenceMs?: number;
}

const MAX_UTTERANCE_MS = 90_000;
/** Without speech, restart the recording this often so uploads carry little leading silence. */
const IDLE_RESET_MS = 3_000;
const SPEECH_ONSET_MS = 120;

function recorderMime(): string {
  for (const t of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4', 'audio/webm']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}

export const micSupported = (): boolean => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

/**
 * Microphone with energy-based voice-activity detection. The noise floor adapts,
 * so a fan or a café does not count as speech; echo cancellation keeps the agent's
 * own voice from the speakers out of the mic.
 */
export class Mic {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private recorder: { rec: MediaRecorder; chunks: Blob[] } | null = null;
  private timer: number | null = null;
  private opts: ListenOptions | null = null;
  private phase: MicPhase = 'off';
  private paused = false;
  private guard = false;

  get active(): boolean {
    return this.stream !== null;
  }

  async start(opts: ListenOptions): Promise<void> {
    this.stop(false);
    this.opts = opts;
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    this.ctx = new Ctx();
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    this.ctx.createMediaStreamSource(this.stream).connect(analyser);
    const buf = new Float32Array(analyser.fftSize);

    let floor = 0.01;
    let speaking = false;
    let loudSince = 0;
    let quietSince = 0;
    let segmentStart = performance.now();
    this.record();
    this.setPhase('listening');

    const tick = () => {
      if (!this.stream) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      // While an agent is speaking, only clearly louder speech counts (the speakers can bleed into the mic).
      const threshold = Math.max(0.015, floor * 3) * (this.guard ? 2.5 : 1);
      if (this.paused) {
        speaking = false;
        loudSince = 0;
      } else if (!speaking) {
        floor = floor * 0.95 + Math.min(rms, 0.05) * 0.05;
        if (rms > threshold) {
          loudSince ||= now;
          if (now - loudSince >= SPEECH_ONSET_MS) {
            speaking = true;
            quietSince = 0;
            this.setPhase('hearing');
            this.opts?.onSpeechStart?.();
          }
        } else {
          loudSince = 0;
          if (now - segmentStart > IDLE_RESET_MS) {
            this.restart(false);
            segmentStart = now;
          }
        }
      } else if (rms < threshold * 0.6) {
        quietSince ||= now;
        if (now - quietSince >= (this.opts?.silenceMs ?? 900)) {
          speaking = false;
          loudSince = 0;
          this.endUtterance();
          segmentStart = performance.now();
        }
      } else {
        quietSince = 0;
        if (now - segmentStart > MAX_UTTERANCE_MS) {
          speaking = false;
          this.endUtterance();
          segmentStart = performance.now();
        }
      }
      this.timer = window.setTimeout(tick, 30);
    };
    tick();
  }

  /** Raise the bar for speech while playback is running, so only a real interruption barges in. */
  setGuard(on: boolean): void {
    this.guard = on;
  }

  /** Ignore the mic for a while (e.g. while a typed turn is sent) without releasing it. */
  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  /** End the current turn now (push-to-talk "done"), keeping whatever was said. */
  finish(): void {
    if (this.phase === 'hearing') this.endUtterance();
    else if (!this.opts?.continuous) this.stop(false);
  }

  /** Release the mic. `flush` keeps a turn that was in progress. */
  stop(flush = false): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.close(flush && this.phase === 'hearing', false);
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.setPhase('off');
  }

  private setPhase(p: MicPhase): void {
    if (p === this.phase) return;
    this.phase = p;
    this.opts?.onPhase?.(p);
  }

  private record(): void {
    if (!this.stream) return;
    const mime = recorderMime();
    const rec = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    // Each recording owns its chunks: the final `dataavailable` fires after stop(), when the next recording has begun.
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    rec.start(250);
    this.recorder = { rec, chunks };
  }

  /** Close the current recording (delivering it when `keep`) and, when `again`, start the next one. */
  private close(keep: boolean, again: boolean): void {
    const cur = this.recorder;
    this.recorder = null;
    if (cur) {
      const type = cur.rec.mimeType || 'audio/webm';
      const onUtterance = this.opts?.onUtterance;
      cur.rec.onstop = () => {
        if (keep && cur.chunks.length) onUtterance?.(new Blob(cur.chunks, { type }));
      };
      if (cur.rec.state !== 'inactive') cur.rec.stop();
    }
    if (again && this.stream) this.record();
  }

  private restart(keep: boolean): void {
    this.close(keep, true);
  }

  private endUtterance(): void {
    if (!this.opts?.continuous) {
      this.stop(true);
      return;
    }
    this.restart(true);
    this.setPhase('listening');
  }
}

/* ── Status ── */

/** Whether voice is configured on the daemon (key stored). Cheap; re-checked when settings change. */
export function useVoiceReady(): { ready: boolean; loading: boolean } {
  const [state, setState] = useState<{ ready: boolean; loading: boolean }>({ ready: false, loading: true });
  useEffect(() => {
    let live = true;
    api.voiceStatus().then((s) => live && setState({ ready: s.ready, loading: false }), () => live && setState({ ready: false, loading: false }));
    return () => { live = false; };
  }, []);
  return state;
}

const PREF = 'conductor.voice.autoplay';
export function readAutoplay(): boolean {
  try {
    return localStorage.getItem(PREF) === '1';
  } catch {
    return false;
  }
}
export function writeAutoplay(on: boolean): void {
  try {
    localStorage.setItem(PREF, on ? '1' : '0');
  } catch {
    /* private mode */
  }
}
