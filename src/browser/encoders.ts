import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Video encoders for browser recordings and motion-graphics renders.
 *
 * - `system`: an ffmpeg the owner installed (Homebrew, apt…). Full codec set: H.264 MP4, VP9 WebM.
 * - `bundled`: the minimal ffmpeg Playwright installs next to its Chromium (MJPEG in, VP9 WebM out).
 *   Always present wherever the browser works, so rendering never needs extra setup.
 */
export interface Encoder {
  kind: 'system' | 'bundled';
  bin: string;
}

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** An ffmpeg installed on this machine: `$CONDUCTOR_FFMPEG`, then PATH, then the usual Homebrew prefixes. */
export function findSystemFfmpeg(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.CONDUCTOR_FFMPEG?.trim();
  if (explicit) return isExecutable(explicit) ? explicit : null;
  const name = platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const dirs = [...(env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const dir of dirs) {
    if (!dir) continue;
    const file = join(dir, name);
    if (isExecutable(file)) return file;
  }
  return null;
}

function playwrightCacheDir(env: NodeJS.ProcessEnv): string {
  const configured = env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (configured && configured !== '0') return configured;
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  if (platform() === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
}

/** Playwright's own ffmpeg (`ms-playwright/ffmpeg-<rev>/ffmpeg-<os>`), newest revision first. */
export function findBundledFfmpeg(env: NodeJS.ProcessEnv = process.env): string | null {
  const root = playwrightCacheDir(env);
  if (!existsSync(root)) return null;
  const binName = platform() === 'darwin' ? 'ffmpeg-mac' : platform() === 'win32' ? 'ffmpeg-win64.exe' : 'ffmpeg-linux';
  const revisions = readdirSync(root)
    .filter((d) => /^ffmpeg-\d+$/.test(d))
    .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
  for (const dir of revisions) {
    const file = join(root, dir, binName);
    if (isExecutable(file)) return file;
  }
  return null;
}

/** The best encoder available: the system ffmpeg when installed, else Playwright's bundled one. */
export function findEncoder(env: NodeJS.ProcessEnv = process.env): Encoder | null {
  const system = findSystemFfmpeg(env);
  if (system) return { kind: 'system', bin: system };
  const bundled = findBundledFfmpeg(env);
  return bundled ? { kind: 'bundled', bin: bundled } : null;
}

export type VideoFormat = 'mp4' | 'webm';

/** What a format can actually be produced as with this encoder (the bundled one only writes WebM). */
export function effectiveFormat(encoder: Encoder, wanted: VideoFormat): VideoFormat {
  return encoder.kind === 'bundled' ? 'webm' : wanted;
}

/** ffmpeg arguments that read a pipe of JPEG (bundled) or PNG (system) frames and write `out`. */
export function encodeArgs(encoder: Encoder, format: VideoFormat, fps: number, out: string): string[] {
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', encoder.kind === 'system' ? 'png' : 'mjpeg', '-i', 'pipe:0'];
  const vp9 = ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p'];
  const h264 = ['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
  return [...input, ...(format === 'mp4' ? h264 : vp9), out];
}

/** Run ffmpeg on files (no stdin) and wait; rejects with ffmpeg's own error text. */
export function runEncoder(encoder: Encoder, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(encoder.bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim() || 'no output'}`))));
  });
}

/** Upscale a VP9 WebM recording to an exact size (lanczos), as VP9 WebM: both the system and the bundled ffmpeg can. */
export function upscaleArgs(input: string, size: { width: number; height: number }, out: string): string[] {
  return ['-i', input, '-vf', `scale=${size.width}:${size.height}:flags=lanczos,setsar=1`, '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '26', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p', '-an', out];
}

/** A running encoder process fed one image per frame. */
export interface FrameSink {
  write(frame: Buffer): Promise<void>;
  /** Close the input and wait for the file; rejects with ffmpeg's own error text. */
  finish(): Promise<void>;
  kill(): void;
}

export function startEncoder(encoder: Encoder, args: string[]): FrameSink {
  const child = spawn(encoder.bin, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim() || 'no output'}`))));
  });
  exited.catch(() => {}); // surfaced through write()/finish()
  return {
    async write(frame) {
      if (!child.stdin.writable) await exited;
      if (!child.stdin.write(frame)) {
        await new Promise<void>((resolve, reject) => {
          child.stdin.once('drain', resolve);
          exited.then(resolve, reject);
        });
      }
    },
    async finish() {
      child.stdin.end();
      await exited;
    },
    kill() {
      child.kill('SIGKILL');
    },
  };
}
