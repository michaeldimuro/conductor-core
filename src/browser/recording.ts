import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { ToolResult } from '../contracts/tools.js';
import { errorMessage } from '../shared/errors.js';
import { ATTACH_HINT, saveArtifact } from './artifacts.js';
import { findEncoder, runEncoder, upscaleArgs } from './encoders.js';
import { errorResult, pageResult, parseArgs, workspaceFile, workspaceRelative, type Call } from './tool-runtime.js';

/** A recording in progress on one tab of a run's browser. */
export interface ActiveRecording {
  page: Page;
  /** Absolute path of the finished WebM. */
  file: string;
  /** What the screencast writes: `file` itself, or a layout-size take upscaled into `file` at the end. */
  raw: string;
  /** Size of the delivered video, and the (smaller or equal) size the tab is laid out at. */
  size: Size;
  layout: Size;
  startedAt: number;
  chapters: number;
  /** The tab's viewport before record_start resized it to the video size; put back when recording ends. */
  restoreViewport: { width: number; height: number } | null;
}

type Size = { width: number; height: number };

/** Platform formats: the delivered size and the layout zoom (2 → phone-width layout in a 1080-wide video). */
const ASPECTS: Record<'9:16' | '4:5' | '1:1' | '16:9', Size & { scale: number }> = {
  '9:16': { width: 1080, height: 1920, scale: 2 },
  '4:5': { width: 1080, height: 1350, scale: 2 },
  '1:1': { width: 1080, height: 1080, scale: 2 },
  '16:9': { width: 1920, height: 1080, scale: 1.5 },
};

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

const stamp = (now: number): string => new Date(now).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

const POST_HINT = 'For platform cuts, captions or MP4, post-produce it with ffmpeg when it is installed (`command -v ffmpeg`), e.g. '
  + '`ffmpeg -i in.webm -c:v libx264 -pix_fmt yuv420p -movflags +faststart out.mp4`; without ffmpeg, deliver the WebM as is.';

async function recordStart(c: Call, args: unknown): Promise<ToolResult> {
  const a = parseArgs('record_start', args);
  const current = c.rb.recording;
  if (current && !current.page.isClosed()) {
    return errorResult(`already recording to ${workspaceRelative(c.ctx.workspacePath, current.file)}: call record_stop first`);
  }
  const now = c.env.kernel.clock.now();
  const file = workspaceFile(c.ctx.workspacePath, a.path ?? join('recordings', `recording-${stamp(now)}.webm`), 'write');
  if (!file.toLowerCase().endsWith('.webm')) return errorResult('record_start: the recording is a WebM video, so `path` must end in .webm');
  const viewport = c.page.viewportSize() ?? { width: 1280, height: 800 };
  const preset = a.aspect ? ASPECTS[a.aspect] : null;
  const size = { width: a.width ?? preset?.width ?? viewport.width, height: a.height ?? preset?.height ?? viewport.height };
  const scale = a.scale ?? preset?.scale ?? 1;
  // The screencast captures the page at its CSS size and never scales it up (a smaller tab sits in a corner with
  // grey padding). So the tab is laid out at the video size divided by `scale` (a real responsive layout: phone
  // width for vertical formats) and, when scale > 1, the take is upscaled to the delivered size at record_stop.
  const layout = scale === 1 ? size : { width: even(size.width / scale), height: even(size.height / scale) };
  const raw = scale === 1 ? file : file.replace(/\.webm$/i, '.layout.webm');
  const resized = layout.width !== viewport.width || layout.height !== viewport.height;
  if (resized) await c.page.setViewportSize(layout);
  try {
    await c.page.screencast.start({ path: raw, size: layout, fps: a.fps });
  } catch (e) {
    if (resized) await c.page.setViewportSize(viewport).catch(() => {});
    throw e;
  }
  // Pointer and a soft highlight on the clicked element, but no action title: it would print internal locators
  // ("Click locator('aria-ref=…')") into the video.
  if (a.annotate) {
    await c.page.screencast.showActions({
      cursor: 'pointer', duration: 700,
      style: { highlight: 'outline: 3px solid rgba(255, 255, 255, .85); border-radius: 8px; background: rgba(255, 255, 255, .08)', title: 'display: none' },
    }).catch(() => {});
  }
  c.rb.recording = { page: c.page, file, raw, size, layout, startedAt: now, chapters: 0, restoreViewport: resized ? viewport : null };
  c.env.kernel.audit.record({
    orgId: c.ctx.orgId, actor: { kind: 'agent', id: c.ctx.agentId, runId: c.ctx.runId }, action: 'browser.recording_started', entityKind: 'browser_profile',
    entityId: c.rb.profileId, runId: c.ctx.runId, issueId: c.ctx.issueId ?? undefined, data: { size, layout, fps: a.fps },
  });
  return pageResult(c, {
    recording: true, path: workspaceRelative(c.ctx.workspacePath, file), size, fps: a.fps,
    ...(resized ? { layout: `the tab is laid out at ${layout.width}×${layout.height} while recording (restored at record_stop)${scale > 1 ? `; the video is upscaled to ${size.width}×${size.height} when it stops` : ''}` } : {}),
    note: 'Only this tab is recorded. Drive it with navigate / click / type; give each step a moment so viewers can follow. Call record_stop to save the video.',
  });
}

async function recordChapter(c: Call, args: unknown): Promise<ToolResult> {
  const a = parseArgs('record_chapter', args);
  const rec = c.rb.recording;
  if (!rec || rec.page.isClosed()) return errorResult('record_chapter: nothing is being recorded (call record_start first)');
  await rec.page.screencast.showChapter(a.title, { ...(a.description ? { description: a.description } : {}), duration: a.durationMs });
  // The card is drawn into the page: keep it on screen for its full duration so the video shows it.
  await new Promise((r) => setTimeout(r, a.durationMs));
  rec.chapters += 1;
  return pageResult(c, { chapter: a.title, shownForMs: a.durationMs });
}

/**
 * Finish a recording and leave the video at `rec.file`. Never throws: a run's teardown calls it too, with
 * `upscale: false` (no time for an encode then: the layout-size take is kept under the final name).
 * Returns an error message, or null; `upscaled` tells whether the delivered size was reached.
 */
export async function finishRecording(rec: ActiveRecording, opts: { upscale: boolean } = { upscale: true }): Promise<{ error: string | null; upscaled: boolean }> {
  let error: string | null = null;
  try {
    if (!rec.page.isClosed()) await rec.page.screencast.stop();
  } catch (e) {
    error = errorMessage(e);
  }
  if (rec.restoreViewport && !rec.page.isClosed()) await rec.page.setViewportSize(rec.restoreViewport).catch(() => {});
  if (rec.raw === rec.file || !existsSync(rec.raw)) return { error, upscaled: false };
  const encoder = opts.upscale ? findEncoder() : null;
  if (encoder) {
    try {
      await runEncoder(encoder, upscaleArgs(rec.raw, rec.size, rec.file));
      rmSync(rec.raw, { force: true });
      return { error, upscaled: true };
    } catch (e) {
      error ??= `upscaling failed: ${errorMessage(e)}`;
    }
  }
  renameSync(rec.raw, rec.file);
  return { error, upscaled: false };
}

async function recordStop(c: Call): Promise<ToolResult> {
  const rec = c.rb.recording;
  if (!rec) return errorResult('record_stop: nothing is being recorded');
  c.rb.recording = undefined;
  const { error: failed, upscaled } = await finishRecording(rec);
  if (!existsSync(rec.file)) {
    return errorResult(`the recording could not be saved${rec.page.isClosed() ? ' (its tab was closed while recording)' : ''}${failed ? `: ${failed}` : ''}`);
  }
  const durationMs = c.env.kernel.clock.now() - rec.startedAt;
  const saved = saveArtifact(c, rec.file.split(/[\\/]/).pop() ?? 'recording.webm', { file: rec.file });
  c.env.kernel.audit.record({
    orgId: c.ctx.orgId, actor: { kind: 'agent', id: c.ctx.agentId, runId: c.ctx.runId }, action: 'browser.recording_saved', entityKind: 'browser_profile',
    entityId: c.rb.profileId, runId: c.ctx.runId, issueId: c.ctx.issueId ?? undefined, data: { bytes: statSync(rec.file).size, durationMs, chapters: rec.chapters },
  });
  return pageResult(c, {
    saved: workspaceRelative(c.ctx.workspacePath, rec.file), bytes: statSync(rec.file).size, approxDurationMs: durationMs, format: 'webm',
    size: rec.raw === rec.file || upscaled ? rec.size : rec.layout,
    ...(failed ? { warning: `${failed}; the video was kept at the ${rec.layout.width}×${rec.layout.height} layout size` } : {}),
    ...(saved ? { artifact: saved.path, attach: ATTACH_HINT } : { note: 'Larger than 100 MB: kept in the run workspace only.' }),
    postProduction: POST_HINT,
  });
}

export const recordingHandlers = {
  record_start: recordStart,
  record_chapter: recordChapter,
  record_stop: (c: Call) => recordStop(c),
};
