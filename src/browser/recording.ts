import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { ToolResult } from '../contracts/tools.js';
import { errorMessage } from '../shared/errors.js';
import { ATTACH_HINT, saveArtifact } from './artifacts.js';
import { errorResult, pageResult, parseArgs, workspaceFile, workspaceRelative, type Call } from './tool-runtime.js';

/** A recording in progress on one tab of a run's browser. */
export interface ActiveRecording {
  page: Page;
  /** Absolute path of the WebM being written. */
  file: string;
  startedAt: number;
  chapters: number;
  /** The tab's viewport before record_start resized it to the video size; put back when recording ends. */
  restoreViewport: { width: number; height: number } | null;
}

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
  const size = { width: a.width ?? viewport.width, height: a.height ?? viewport.height };
  // The screencast does not scale the page into the video: a smaller tab is drawn in a corner with grey
  // padding around it. Lay the tab out at the video size instead (a real responsive layout), until record_stop.
  const resized = size.width !== viewport.width || size.height !== viewport.height;
  if (resized) await c.page.setViewportSize(size);
  try {
    await c.page.screencast.start({ path: file, size, fps: a.fps });
  } catch (e) {
    if (resized) await c.page.setViewportSize(viewport).catch(() => {});
    throw e;
  }
  if (a.annotate) await c.page.screencast.showActions({ cursor: 'pointer', duration: 700, position: 'top-right' }).catch(() => {});
  c.rb.recording = { page: c.page, file, startedAt: now, chapters: 0, restoreViewport: resized ? viewport : null };
  c.env.kernel.audit.record({
    orgId: c.ctx.orgId, actor: { kind: 'agent', id: c.ctx.agentId, runId: c.ctx.runId }, action: 'browser.recording_started', entityKind: 'browser_profile',
    entityId: c.rb.profileId, runId: c.ctx.runId, issueId: c.ctx.issueId ?? undefined, data: { size, fps: a.fps },
  });
  return pageResult(c, {
    recording: true, path: workspaceRelative(c.ctx.workspacePath, file), size, fps: a.fps,
    ...(resized ? { viewport: `the tab is laid out at ${size.width}×${size.height} while recording (restored at record_stop)` } : {}),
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

/** Finish a recording and leave the video on disk. Never throws: a run's teardown calls it too. */
export async function finishRecording(rec: ActiveRecording): Promise<string | null> {
  let failed: string | null = null;
  try {
    if (!rec.page.isClosed()) await rec.page.screencast.stop();
  } catch (e) {
    failed = errorMessage(e);
  }
  if (rec.restoreViewport && !rec.page.isClosed()) await rec.page.setViewportSize(rec.restoreViewport).catch(() => {});
  return failed;
}

async function recordStop(c: Call): Promise<ToolResult> {
  const rec = c.rb.recording;
  if (!rec) return errorResult('record_stop: nothing is being recorded');
  c.rb.recording = undefined;
  const failed = await finishRecording(rec);
  if (failed || !existsSync(rec.file)) {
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
    ...(saved ? { artifact: saved.path, attach: ATTACH_HINT } : { note: 'Larger than 100 MB: kept in the run workspace only.' }),
    postProduction: POST_HINT,
  });
}

export const recordingHandlers = {
  record_start: recordStart,
  record_chapter: recordChapter,
  record_stop: (c: Call) => recordStop(c),
};
