import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Page } from 'playwright';
import type { ToolCallContext, ToolResult } from '../contracts/tools.js';
import { ATTACH_HINT, saveArtifact } from './artifacts.js';
import { checkNavigation } from './domains.js';
import { effectiveFormat, encodeArgs, findEncoder, startEncoder, type Encoder, type FrameSink } from './encoders.js';
import { errorResult, parseArgs, workspaceFile, workspaceRelative, type ToolEnv } from './tool-runtime.js';

/**
 * Put every animation of the page at time `t` (ms since the first frame): each animation is paused and seeked
 * relative to the frame it first appeared on, so CSS animations, transitions and Web Animations started later
 * (by a timer, a class toggle) play from their own start. Every <video> is paused and seeked to its own time:
 * `data-start` (ms on the timeline when it starts, default 0), `data-from` (seconds into the clip, default 0)
 * and `data-rate` (playback speed, default 1); it holds its first frame before and its last frame after.
 * Then the page's own hook draws anything else.
 */
const SEEK_JS = `async (t) => {
  const seen = window.__conductorSeen || (window.__conductorSeen = new WeakMap());
  for (const a of document.getAnimations()) {
    if (!seen.has(a)) { seen.set(a, t); a.pause(); }
    a.currentTime = t - seen.get(a);
  }
  await Promise.all([...document.querySelectorAll('video')].map((v) => {
    if (!v.paused) v.pause();
    if (v.readyState < 1 || v.error) return null;
    const num = (k, d) => { const n = parseFloat(v.dataset[k]); return Number.isFinite(n) ? n : d; };
    const local = Math.max(0, (t - num('start', 0)) / 1000) * num('rate', 1) + num('from', 0);
    const target = Math.min(local, Math.max(0, v.duration - 0.001));
    if (Math.abs(v.currentTime - target) < 0.0005 && !v.seeking) return null;
    return new Promise((resolve) => { v.addEventListener('seeked', resolve, { once: true }); v.currentTime = target; });
  }));
  if (typeof window.conductorRender === 'function') await window.conductorRender(t);
}`;

const READY_JS = `(async () => {
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  await Promise.all([...document.images].map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; })));
  const videos = [...document.querySelectorAll('video')];
  await Promise.all(videos.map((v) => {
    v.muted = true; v.autoplay = false; v.preload = 'auto';
    if (v.readyState >= 2 || v.error) return null;
    return new Promise((r) => { v.addEventListener('loadeddata', r, { once: true }); v.addEventListener('error', r, { once: true }); v.load(); });
  }));
  const broken = [...document.images].filter((i) => i.naturalWidth === 0).map((i) => i.getAttribute('src'))
    .concat(videos.filter((v) => v.error || v.readyState < 2).map((v) => (v.currentSrc || v.getAttribute('src') || 'video') + ' (video: use WebM/VP9; this browser cannot decode H.264 MP4)'));
  return { images: document.images.length, videos: videos.length, broken: broken.slice(0, 10) };
})()`;

interface RenderPlan {
  page: Page;
  frames: number;
  fps: number;
  /** Receives each frame as PNG (system ffmpeg, frame folder) or JPEG (bundled ffmpeg). */
  emit: (frame: Buffer, index: number) => Promise<void>;
  jpeg: boolean;
}

async function captureFrames(p: RenderPlan): Promise<void> {
  let clockAt = 0;
  for (let i = 0; i < p.frames; i++) {
    const t = Math.round((i * 1000) / p.fps);
    if (t > clockAt) {
      await p.page.clock.runFor(t - clockAt); // timers, requestAnimationFrame, Date and performance.now
      clockAt = t;
    }
    await p.page.evaluate(`(${SEEK_JS})(${t})`);
    const frame = await p.page.screenshot(p.jpeg ? { type: 'jpeg', quality: 95 } : { type: 'png' });
    await p.emit(frame, i);
  }
}

/** Default output under `renders/`: `<source>-<w>x<h>.<ext>` (a folder for frames). */
function defaultOut(source: string, w: number, h: number, ext: string | null): string {
  const stem = basename(source, extname(source)).replace(/[^A-Za-z0-9._-]+/g, '_') || 'render';
  return join('renders', ext ? `${stem}-${w}x${h}.${ext}` : `${stem}-${w}x${h}-frames`);
}

/** `render_video`: deterministic, frame-by-frame render of a workspace HTML file in a fresh headless browser. */
export async function renderVideo(env: ToolEnv, ctx: ToolCallContext, args: unknown): Promise<ToolResult> {
  const a = parseArgs('render_video', args);
  const ws = ctx.workspacePath;
  const source = workspaceFile(ws, a.source, 'read');
  if (!/\.html?$/i.test(source)) return errorResult('render_video: `source` must be an .html file in the run workspace');
  const frames = Math.max(1, Math.round((a.durationMs / 1000) * a.fps));

  let encoder: Encoder | null = null;
  let format: 'mp4' | 'webm' | 'png-frames' = a.format;
  if (a.format !== 'png-frames') {
    encoder = findEncoder();
    if (!encoder) return errorResult('render_video: no video encoder found (neither ffmpeg nor Playwright\'s bundled ffmpeg). Use format "png-frames", or ask the owner to run `npx playwright install chromium ffmpeg`.');
    format = effectiveFormat(encoder, a.format);
  }
  const ext = format === 'png-frames' ? null : format;
  let out = workspaceFile(ws, a.path ?? defaultOut(a.source, a.width, a.height, ext), 'write');
  if (ext && extname(out).toLowerCase() !== `.${ext}`) out = `${out.slice(0, out.length - extname(out).length)}.${ext}`;

  const allowlist = env.engine.profileFor(ctx.orgId, ctx.agentId).domainAllowlist;
  const browser = await chromium.launch({ headless: true });
  let sink: FrameSink | null = null;
  try {
    const context = await browser.newContext({ viewport: { width: a.width, height: a.height }, deviceScaleFactor: 1 });
    // Local files always load; the web only within the agent's browser allowlist when it has one.
    if (allowlist.length > 0) {
      await context.route('**/*', (route) => {
        const url = route.request().url();
        if (/^(file|data|blob):/i.test(url) || checkNavigation(url, allowlist).ok) return route.continue();
        return route.abort('blockedbyclient');
      });
    }
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.clock.install();
    await page.goto(pathToFileURL(source).href, { waitUntil: 'load' });
    const ready = (await page.evaluate(READY_JS)) as { images: number; videos: number; broken: string[] };

    let emit: RenderPlan['emit'];
    if (format === 'png-frames') {
      rmSync(out, { recursive: true, force: true });
      mkdirSync(out, { recursive: true });
      emit = async (frame, i) => writeFileSync(join(out, `frame-${String(i + 1).padStart(5, '0')}.png`), frame);
    } else {
      sink = startEncoder(encoder!, encodeArgs(encoder!, format, a.fps, out));
      const s = sink;
      emit = (frame) => s.write(frame);
    }
    await captureFrames({ page, frames, fps: a.fps, emit, jpeg: encoder?.kind === 'bundled' });
    if (sink) await sink.finish();
    sink = null;

    const rel = workspaceRelative(ws, out);
    const notes: string[] = [];
    if (a.format === 'mp4' && format === 'webm') notes.push('ffmpeg is not installed on this machine, so the video was written as WebM (VP9) with Playwright\'s bundled encoder.');
    if (ready.broken.length > 0) notes.push(`media that failed to load: ${ready.broken.join(', ')}`);
    if (errors.length > 0) notes.push(`page errors: ${errors.slice(0, 3).join(' | ')}`);
    const saved = format === 'png-frames' ? null : saveArtifact({ ctx, env }, basename(out), { file: out });
    env.kernel.audit.record({
      orgId: ctx.orgId, actor: { kind: 'agent', id: ctx.agentId, runId: ctx.runId }, action: 'browser.video_rendered', entityKind: 'issue',
      entityId: ctx.issueId ?? ctx.runId, runId: ctx.runId, issueId: ctx.issueId ?? undefined,
      data: { format, frames, width: a.width, height: a.height, encoder: encoder?.kind ?? null },
    });
    const summary = {
      saved: rel, format, width: a.width, height: a.height, fps: a.fps, frames, durationMs: Math.round((frames * 1000) / a.fps),
      encoder: encoder ? `${encoder.kind} ffmpeg` : null, ...(format === 'png-frames' ? {} : { bytes: statSync(out).size }),
      ...(saved ? { artifact: saved.path, attach: ATTACH_HINT } : {}), ...(notes.length ? { notes } : {}),
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
  } finally {
    sink?.kill();
    await browser.close().catch(() => {});
  }
}
