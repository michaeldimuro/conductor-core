import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedAgent, seedDept, seedOrg } from '../helpers/kernel.js';
import type { Agent, Organization } from '../../src/contracts/rows.js';
import { effectiveFormat, encodeArgs, findBundledFfmpeg, findEncoder, findSystemFfmpeg } from '../../src/browser/encoders.js';
import { BROWSER_TEST_TIMEOUT, createHarness, text, type Harness } from './harness.js';
import { startSite, type TestSite } from './site.js';

const T = BROWSER_TEST_TIMEOUT;
const json = (r: Awaited<ReturnType<Harness['call']>>) => JSON.parse(text(r)) as Record<string, unknown>;

/** A 1-second animation: a box slides right over 1s; a JS timer turns the page red at 500ms. */
const ANIMATION = `<!doctype html><html><head><style>
  html, body { margin: 0; width: 100%; height: 100%; background: rgb(0, 0, 255); }
  #box { position: absolute; top: 0; left: 0; width: 20px; height: 20px; background: white; animation: slide 1s linear forwards; }
  @keyframes slide { from { left: 0; } to { left: 100px; } }
</style></head><body><div id="box"></div>
<script>setTimeout(() => { document.body.style.background = 'rgb(255, 0, 0)'; }, 500);</script></body></html>`;

describe('conductor-browser media and devtools tools', () => {
  let site: TestSite;
  let h: Harness;
  let org: Organization;
  let ada: Agent;

  beforeAll(async () => {
    site = await startSite();
  });
  afterAll(() => site.close());
  beforeEach(() => {
    h = createHarness();
    org = seedOrg(h.k, 'Acme');
    ada = seedAgent(h.k, org.id, seedDept(h.k, org.id).id, 'Ada', { autonomyLevel: 2 });
  });
  afterEach(() => h.dispose());

  it('lists the recording, devtools and render tools for every autonomy level', async () => {
    const names = (await h.svc.toolProvider().tools(h.ctx(ada, 'run_list'))).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['record_start', 'record_chapter', 'record_stop', 'devtools', 'render_video']));
  });

  it('grants a whole-screen share without a prompt, with a synthetic feed instead of the real screen', async () => {
    const ctx = h.ctx(ada, 'run_share');
    await h.call(ctx, 'navigate', { url: site.url('/links') });
    const out = text(await h.call(ctx, 'evaluate', { script: `navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'monitor' }, audio: false })
      .then((s) => { const t = s.getVideoTracks()[0]; const r = { surface: t.getSettings().displaySurface, label: t.label }; t.stop(); return JSON.stringify(r); })
      .catch((e) => 'failed: ' + e.name)` }));
    expect(out).not.toContain('failed');
    expect(out).toContain('monitor');
  }, T);

  it('records a walkthrough of the tab to a WebM in the workspace and keeps it as an artifact', async () => {
    const ctx = h.ctx(ada, 'run_rec');
    await h.call(ctx, 'navigate', { url: site.url('/links') });
    expect(json(await h.call(ctx, 'record_start', { path: 'out/walkthrough.webm', width: 640, height: 400 }))).toMatchObject({ recording: true, size: { width: 640, height: 400 } });
    // A second start while recording is refused rather than silently replacing the first.
    expect((await h.call(ctx, 'record_start', {})).isError).toBe(true);
    expect(json(await h.call(ctx, 'record_chapter', { title: 'Step 1 · Open help', durationMs: 500 }))).toMatchObject({ chapter: 'Step 1 · Open help' });
    await h.call(ctx, 'navigate', { url: site.url('/help') });
    const stopped = json(await h.call(ctx, 'record_stop'));
    expect(stopped).toMatchObject({ saved: join('out', 'walkthrough.webm'), format: 'webm' });
    const file = join(ctx.workspacePath, 'out', 'walkthrough.webm');
    expect(statSync(file).size).toBeGreaterThan(1000);
    expect(text(await h.call(ctx, 'evaluate', { script: 'innerWidth' }))).toContain('1280'); // the tab's own size is back
    expect(existsSync(String(stopped.artifact))).toBe(true);
    expect((await h.call(ctx, 'record_stop')).isError).toBe(true);
    // Paths stay inside the workspace, and the container is always WebM.
    expect((await h.call(ctx, 'record_start', { path: '../escape.webm' })).isError).toBe(true);
    expect((await h.call(ctx, 'record_start', { path: 'clip.mp4' })).isError).toBe(true);
  }, T);

  it('lays the tab out at a larger video size, so the page fills the frame instead of grey padding', async () => {
    const ctx = h.ctx(ada, 'run_rec_big');
    await h.call(ctx, 'navigate', { url: site.url('/help') });
    const started = json(await h.call(ctx, 'record_start', { path: 'big.webm', width: 1920, height: 1080 }));
    expect(String(started.layout)).toContain('1920×1080');
    expect(text(await h.call(ctx, 'evaluate', { script: 'innerWidth' }))).toContain('1920');
    await new Promise((r) => setTimeout(r, 800));
    await h.call(ctx, 'record_stop');
    expect(text(await h.call(ctx, 'evaluate', { script: 'innerWidth' }))).toContain('1280');
    const ffmpeg = findSystemFfmpeg();
    if (!ffmpeg) return;
    const png = join(ctx.workspacePath, 'last.png');
    spawnSync(ffmpeg, ['-v', 'error', '-y', '-sseof', '-0.4', '-i', join(ctx.workspacePath, 'big.webm'), '-frames:v', '1', png]);
    const corner = spawnSync(ffmpeg, ['-v', 'error', '-i', png, '-vf', 'crop=1:1:1900:1060', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
    expect(Math.min(...corner.stdout)).toBeGreaterThan(230); // the white help page, not Playwright's grey padding (126)
  }, T);

  it('records a 9:16 take in the phone layout and delivers it at 1080×1920', async () => {
    const ctx = h.ctx(ada, 'run_rec_vertical');
    await h.call(ctx, 'navigate', { url: site.url('/help') });
    const started = json(await h.call(ctx, 'record_start', { path: 'vertical.webm', aspect: '9:16' }));
    expect(started).toMatchObject({ size: { width: 1080, height: 1920 } });
    expect(String(started.layout)).toContain('540×960');
    expect(text(await h.call(ctx, 'evaluate', { script: 'innerWidth' }))).toContain('540');
    await new Promise((r) => setTimeout(r, 800));
    const t0 = Date.now();
    const stopped = json(await h.call(ctx, 'record_stop'));
    const stopMs = Date.now() - t0;
    expect(stopped).toMatchObject({ saved: 'vertical.webm', size: { width: 1080, height: 1920 } });
    expect(stopped.warning).toBeUndefined();
    expect(stopMs).toBeLessThan(30_000);
    expect(existsSync(join(ctx.workspacePath, 'vertical.layout.webm'))).toBe(false);
    expect(text(await h.call(ctx, 'evaluate', { script: 'innerWidth' }))).toContain('1280');
    const ffmpeg = findSystemFfmpeg();
    if (!ffmpeg) return;
    const probe = spawnSync(ffmpeg.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', join(ctx.workspacePath, 'vertical.webm')], { encoding: 'utf8' });
    expect(probe.stdout.trim()).toBe('1080,1920');
    const png = join(ctx.workspacePath, 'v.png');
    spawnSync(ffmpeg, ['-v', 'error', '-y', '-sseof', '-0.4', '-i', join(ctx.workspacePath, 'vertical.webm'), '-frames:v', '1', png]);
    const corner = spawnSync(ffmpeg, ['-v', 'error', '-i', png, '-vf', 'crop=1:1:1060:1900', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
    expect(Math.min(...corner.stdout)).toBeGreaterThan(230); // page fills the frame
  }, T);

  it('finishes a recording left running when the run ends', async () => {
    const ctx = h.ctx(ada, 'run_rec_end');
    await h.call(ctx, 'navigate', { url: site.url('/help') });
    await h.call(ctx, 'record_start', { path: 'left-open.webm' });
    await h.svc.endRun('run_rec_end');
    expect(statSync(join(ctx.workspacePath, 'left-open.webm')).size).toBeGreaterThan(0);
  }, T);

  it('scrolls to an element, by pixels and to the top, smoothly', async () => {
    const ctx = h.ctx(ada, 'run_scroll');
    await h.call(ctx, 'navigate', { url: site.url('/tall') });
    const toFigure = json(await h.call(ctx, 'scroll', { selector: '#figure' }));
    expect(toFigure.scrollY).toBeGreaterThan(2500);
    expect(text(await h.call(ctx, 'evaluate', { script: 'Math.abs(document.querySelector("#figure").getBoundingClientRect().top - innerHeight / 2) < 60' }))).toContain('true');
    const down = json(await h.call(ctx, 'scroll', { by: 400, smooth: false }));
    expect(down.scrollY).toBe(Number(toFigure.scrollY) + 400);
    expect(json(await h.call(ctx, 'scroll', { to: 'top' })).scrollY).toBe(0);
    expect((await h.call(ctx, 'scroll', {})).isError).toBe(true);
  }, T);

  it('devtools brand reads the colours, fonts, primary button and logo a page really uses', async () => {
    const ctx = h.ctx(ada, 'run_brand');
    await h.call(ctx, 'navigate', { url: site.url('/brand') });
    const brand = json(await h.call(ctx, 'devtools', { panel: 'brand' }));
    expect(brand.cssTokens).toEqual({ '--bg': '#08061a', '--cyan': '#22d3ee', '--f-display': '"Brandface", system-ui, sans-serif' }); // --gap is neither
    expect(brand.page).toMatchObject({ backgroundColor: 'rgb(8, 6, 26)' });
    expect(brand.heading).toMatchObject({ color: 'rgb(238, 243, 251)' });
    expect(brand.primaryButton).toMatchObject({ text: 'Book a demo', backgroundColor: 'rgb(34, 211, 238)', borderRadius: '999px' });
    expect(JSON.stringify(brand.logos)).toContain('#22d3ee');
  }, T);

  it('devtools shows console messages, page errors, network requests and performance', async () => {
    const ctx = h.ctx(ada, 'run_dev');
    await h.call(ctx, 'navigate', { url: site.url('/noisy') });
    await new Promise((r) => setTimeout(r, 300));
    const consoleOut = json(await h.call(ctx, 'devtools', { panel: 'console' }));
    const texts = (consoleOut.entries as Array<{ type: string; text: string }>).map((e) => `${e.type}: ${e.text}`);
    expect(texts).toEqual(expect.arrayContaining(['log: hello from the page', 'error: something broke']));
    expect(texts.some((t) => t.startsWith('pageerror: Error: boom later'))).toBe(true);
    expect(consoleOut.errors).toBeGreaterThanOrEqual(2);

    const net = json(await h.call(ctx, 'devtools', { panel: 'network', filter: 'missing' }));
    expect(net.entries).toEqual([expect.objectContaining({ method: 'GET', url: site.url('/missing.json'), status: 404 })]);
    expect(net.failed).toBe(1);

    // clear empties the panel; only new entries show afterwards.
    await h.call(ctx, 'devtools', { panel: 'console', clear: true });
    expect(json(await h.call(ctx, 'devtools', { panel: 'console' })).total).toBe(0);

    const perf = json(await h.call(ctx, 'devtools', { panel: 'performance' }));
    expect(perf.url).toBe(site.url('/noisy'));
    expect(perf.chromeMetrics).toHaveProperty('Nodes');
    expect(perf.timings).toHaveProperty('navigation');
  }, T);

  it('renders an HTML animation frame by frame in deterministic time', async () => {
    const ctx = h.ctx(ada, 'run_render');
    writeFileSync(join(ctx.workspacePath, 'anim.html'), ANIMATION);
    const out = json(await h.call(ctx, 'render_video', { source: 'anim.html', width: 200, height: 100, durationMs: 1000, fps: 10, format: 'png-frames' }));
    expect(out).toMatchObject({ format: 'png-frames', frames: 10, saved: join('renders', 'anim-200x100-frames') });
    const dir = join(ctx.workspacePath, 'renders', 'anim-200x100-frames');
    expect(readdirSync(dir)).toHaveLength(10);

    // Read pixels back through a page: the box position follows the CSS timeline; the timer fired at 500ms of virtual time.
    const ffmpeg = findSystemFfmpeg();
    if (!ffmpeg) return;
    const pixel = (frame: number, x: number): string => {
      const r = spawnSync(ffmpeg, ['-v', 'error', '-i', join(dir, `frame-${String(frame).padStart(5, '0')}.png`), '-vf', `crop=1:1:${x}:5`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
      return [...r.stdout].join(',');
    };
    expect(pixel(1, 5)).toBe('255,255,255'); // t=0: box at x=0
    expect(pixel(1, 150)).toBe('0,0,255'); // blue before the timer
    expect(pixel(6, 55)).toBe('255,255,255'); // t=500ms: box at x=50
    expect(pixel(6, 5)).toBe('255,0,0'); // timer fired: red, and the box moved off x=5
  }, T);

  it('steps embedded footage frame by frame: a <video> follows data-start and data-from', async () => {
    const ffmpeg = findSystemFfmpeg();
    if (!ffmpeg) return;
    const ctx = h.ctx(ada, 'run_render_video');
    // A 2 s clip: red for the first second, then blue.
    const made = spawnSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1:r=30', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1:r=30',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '30', '-pix_fmt', 'yuv420p', join(ctx.workspacePath, 'clip.webm')]);
    expect(made.status).toBe(0);
    writeFileSync(join(ctx.workspacePath, 'comp.html'), `<!doctype html><style>html,body{margin:0;width:200px;height:100px;background:#fff}
      video{position:absolute;top:0;width:64px;height:64px}</style>
      <video id="a" src="clip.webm" data-start="500" style="left:0"></video>
      <video id="b" src="clip.webm" data-from="1.5" style="left:100px"></video>`);
    const out = json(await h.call(ctx, 'render_video', { source: 'comp.html', width: 200, height: 100, durationMs: 2000, fps: 10, format: 'png-frames' }));
    expect(out.notes).toBeUndefined(); // the clip loaded
    const dir = join(ctx.workspacePath, String(out.saved));
    const pixel = (frame: number, x: number): number[] => {
      const r = spawnSync(ffmpeg, ['-v', 'error', '-i', join(dir, `frame-${String(frame).padStart(5, '0')}.png`), '-vf', `crop=1:1:${x}:30`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { encoding: 'buffer' });
      return [...r.stdout];
    };
    const isRed = (p: number[]) => p[0]! > 200 && p[2]! < 60;
    const isBlue = (p: number[]) => p[2]! > 200 && p[0]! < 60;
    expect(isRed(pixel(1, 30))).toBe(true); // t=0: clip A holds its first frame until it starts at 500 ms
    expect(isRed(pixel(12, 30))).toBe(true); // t=1100: A is 0.6 s in, still red
    expect(isBlue(pixel(17, 30))).toBe(true); // t=1600: A is 1.1 s in, blue
    expect(isBlue(pixel(1, 130))).toBe(true); // B starts 1.5 s into the clip: blue from the first frame
    expect(isBlue(pixel(20, 130))).toBe(true); // and holds its last frame past the end
  }, T);

  it('renders the ui-story ad template on a voiceover\'s word timings without page errors', async () => {
    const ctx = h.ctx(ada, 'run_story');
    const words = 'Four finalists. One offer.'.split(' ').map((text, i) => ({ text, startMs: 100 + i * 250, endMs: 300 + i * 250 }));
    const tpl = readFileSync(join('src', 'assets', 'skills', 'motion-graphics', 'assets', 'templates', 'ui-story.html'), 'utf8')
      .replace('{"durationMs": 0, "words": []}', JSON.stringify({ durationMs: 1200, words }));
    writeFileSync(join(ctx.workspacePath, 'story.html'), tpl);
    const out = json(await h.call(ctx, 'render_video', { source: 'story.html', width: 1080, height: 1920, durationMs: 1200, fps: 5, format: 'png-frames' }));
    expect(out.frames).toBe(6);
    expect(out.notes).toBeUndefined(); // no page errors, no broken images
  }, T);

  it('encodes renders with the best encoder available, falling back to WebM without ffmpeg', async () => {
    const ctx = h.ctx(ada, 'run_encode');
    writeFileSync(join(ctx.workspacePath, 'anim.html'), ANIMATION);
    const encoder = findEncoder();
    if (!encoder) return;
    const out = json(await h.call(ctx, 'render_video', { source: 'anim.html', width: 200, height: 100, durationMs: 500, fps: 10 }));
    const format = effectiveFormat(encoder, 'mp4');
    expect(out).toMatchObject({ format, frames: 5, saved: join('renders', `anim-200x100.${format}`) });
    expect(statSync(join(ctx.workspacePath, String(out.saved))).size).toBeGreaterThan(100);
    expect(existsSync(String(out.artifact))).toBe(true);

    // Bad input is refused up front.
    expect((await h.call(ctx, 'render_video', { source: 'anim.html', width: 201, height: 100, durationMs: 500 })).isError).toBe(true);
    expect((await h.call(ctx, 'render_video', { source: 'anim.html', width: 200, height: 100, durationMs: 120_000, fps: 60 })).isError).toBe(true);
    expect((await h.call(ctx, 'render_video', { source: '../x.html', width: 200, height: 100, durationMs: 500 })).isError).toBe(true);
  }, T);

  it('finds the bundled encoder and builds codec arguments per encoder', () => {
    const bundled = findBundledFfmpeg();
    if (bundled) expect(bundled).toMatch(/ffmpeg-\d+/);
    expect(findSystemFfmpeg({ CONDUCTOR_FFMPEG: '/no/such/ffmpeg' })).toBeNull();
    expect(effectiveFormat({ kind: 'bundled', bin: 'x' }, 'mp4')).toBe('webm');
    expect(encodeArgs({ kind: 'system', bin: 'x' }, 'mp4', 30, 'o.mp4')).toEqual(expect.arrayContaining(['libx264', 'png', '+faststart']));
    expect(encodeArgs({ kind: 'bundled', bin: 'x' }, 'webm', 30, 'o.webm')).toEqual(expect.arrayContaining(['libvpx-vp9', 'mjpeg']));
  });
});
