import { z } from 'zod';
import type { ToolDef, ToolRisk } from '../contracts/tools.js';
import { AUTONOMY } from '../contracts/types.js';

const ref = z.string().regex(/^(?:f\d+)?e\d+$/).describe('Element ref from the latest `snapshot`, e.g. "e12" (or "f1e3" inside an iframe).');
const selector = z.string().min(1).max(2000).describe('CSS (or Playwright) selector. Use when you have no ref.');
const target = { ref: ref.optional(), selector: selector.optional() };
const workspacePath = z.string().min(1).max(1000);

/** Ceiling on one render_video call's frame count (2 minutes at 30 fps). */
export const MAX_RENDER_FRAMES = 3600;

export const schemas = {
  navigate: z.strictObject({
    url: z.string().min(1).max(4000).describe('Absolute http(s) URL.'),
    waitUntil: z.enum(['load', 'domcontentloaded', 'networkidle']).default('load'),
  }),
  snapshot: z.strictObject({}),
  click: z.strictObject({
    ...target,
    button: z.enum(['left', 'right', 'middle']).default('left'),
    doubleClick: z.boolean().default(false),
  }),
  scroll: z.strictObject({
    ...target,
    by: z.number().int().min(-20_000).max(20_000).optional().describe('Scroll the page by this many CSS pixels (negative scrolls up). Ignored when an element is given.'),
    to: z.enum(['top', 'bottom']).optional().describe('Scroll the page to its top or bottom. Ignored when an element is given.'),
    block: z.enum(['start', 'center', 'end']).default('center').describe('With an element: where it lands in the viewport.'),
    smooth: z.boolean().default(true).describe('Animate the scroll like a person would (for recordings); false jumps instantly.'),
  }).refine((a) => a.ref !== undefined || a.selector !== undefined || a.by !== undefined || a.to !== undefined, { message: 'give an element (ref or selector), `by` or `to`' }),
  type: z.strictObject({
    ...target,
    text: z.string().max(20_000),
    clear: z.boolean().default(true).describe('Replace the current value (default) instead of appending keystrokes.'),
    submit: z.boolean().default(false).describe('Press Enter afterwards.'),
  }),
  select: z.strictObject({
    ...target,
    values: z.array(z.string().max(1000)).min(1).max(50).describe('Option values or labels to select.'),
  }),
  screenshot: z.strictObject({
    ...target,
    fullPage: z.boolean().default(false),
    format: z.enum(['png', 'jpeg']).default('png'),
  }),
  extract: z.strictObject({
    ...target,
    kind: z.enum(['text', 'links', 'tables', 'attribute']).default('text'),
    attribute: z.string().min(1).max(100).optional().describe('Attribute name; required when kind is "attribute".'),
    all: z.boolean().default(false).describe('With a selector: return every match instead of the first.'),
    maxChars: z.number().int().min(100).max(200_000).default(40_000),
  }),
  download: z.strictObject({
    ...target,
    url: z.string().min(1).max(4000).optional().describe('Direct URL to fetch with the profile\'s cookies (alternative to clicking an element).'),
    path: workspacePath.optional().describe('Destination relative to the run workspace. Defaults to downloads/<suggested name>.'),
  }),
  upload: z.strictObject({
    ...target,
    paths: z.array(workspacePath).min(1).max(20).describe('Files relative to the run workspace.'),
  }),
  tabs: z.strictObject({
    action: z.enum(['list', 'new', 'switch', 'close']).default('list'),
    index: z.number().int().min(0).max(200).optional().describe('Tab index from `list` (switch / close).'),
    url: z.string().min(1).max(4000).optional().describe('URL to open in the new tab.'),
  }),
  evaluate: z.strictObject({
    ...target,
    script: z.string().min(1).max(20_000).describe('JavaScript expression or function. With ref/selector the function receives that element.'),
  }),
  fill_secret: z.strictObject({
    field: z.string().min(1).max(2000).describe('The input to fill: an element ref from `snapshot` or a CSS selector.'),
    secret_ref: z.string().min(1).max(500).describe('Secret reference: org/<org>/… from the secret store, or a 1Password reference op://<vault>/<item>/<field> when the owner allowed that vault. The value is never shown to you.'),
  }),
  record_start: z.strictObject({
    path: workspacePath.optional().describe('Where to save the video, relative to the run workspace. Defaults to recordings/recording-<time>.webm.'),
    aspect: z.enum(['9:16', '4:5', '1:1', '16:9']).optional().describe('Platform format: records the page in the layout that fits it and delivers the video at full size. 9:16 → 1080×1920 (phone layout, Shorts/Reels/TikTok), 4:5 → 1080×1350 and 1:1 → 1080×1080 (phone layout, feeds), 16:9 → 1920×1080 (laptop layout, YouTube/landing pages). Record each format you deliver this way instead of cropping or padding another.'),
    width: z.number().int().min(320).max(3840).multipleOf(2).optional().describe('Video width in pixels (default: from `aspect`, else the tab\'s viewport width).'),
    height: z.number().int().min(240).max(3840).multipleOf(2).optional().describe('Video height in pixels (default: from `aspect`, else the tab\'s viewport height).'),
    scale: z.number().min(1).max(3).optional().describe('Layout zoom: the tab is laid out at width/scale × height/scale and the video is upscaled to width × height when recording stops (default: from `aspect`, else 1). 2 gives a phone-width layout in a 1080-wide video.'),
    fps: z.number().int().min(5).max(60).default(25),
    annotate: z.boolean().default(true).describe('Draw a pointer and a highlight on every click and keystroke, so viewers can follow the walkthrough.'),
  }),
  record_chapter: z.strictObject({
    title: z.string().trim().min(1).max(120).describe('Title card shown over the page in the recording, e.g. "Step 2 · Review the report".'),
    description: z.string().trim().max(300).optional(),
    durationMs: z.number().int().min(500).max(10_000).default(2000),
  }),
  record_stop: z.strictObject({}),
  devtools: z.strictObject({
    panel: z.enum(['console', 'network', 'performance', 'brand']).describe('console: messages and uncaught errors; network: finished and failed requests; performance: Chrome metrics and page timings of the active tab; brand: the colours (CSS tokens, page, heading, primary button), loaded fonts and logo/icon URLs the active page really uses.'),
    filter: z.string().max(200).optional().describe('Only entries whose text, URL, type or status contains this (case-insensitive).'),
    limit: z.number().int().min(1).max(500).default(100).describe('Most recent entries to return.'),
    clear: z.boolean().default(false).describe('Empty the panel after reading, so the next read shows only new entries.'),
  }),
  render_video: z.strictObject({
    source: workspacePath.describe('HTML file in the run workspace to render (it can load images, fonts, CSS and scripts next to it).'),
    width: z.number().int().min(64).max(3840).multipleOf(2).describe('Frame width in pixels (even). 1080 for 1:1, 4:5 and 9:16; 1920 for 16:9.'),
    height: z.number().int().min(64).max(3840).multipleOf(2).describe('Frame height in pixels (even). 1080 (1:1), 1350 (4:5), 1920 (9:16), 1080 (16:9).'),
    durationMs: z.number().int().min(100).max(120_000),
    fps: z.number().int().min(1).max(60).default(30),
    format: z.enum(['mp4', 'webm', 'png-frames']).default('mp4').describe('mp4 (H.264) needs ffmpeg on this machine; without it the video is written as WebM. png-frames writes one PNG per frame.'),
    path: workspacePath.optional().describe('Output file (or folder for png-frames), relative to the run workspace. Defaults to renders/<source name>-<width>x<height>.<ext>.'),
  }).refine((a) => (a.durationMs / 1000) * a.fps <= MAX_RENDER_FRAMES, { message: `durationMs × fps is more than ${MAX_RENDER_FRAMES} frames: render in shorter segments and join them in post-production` }),
  restart: z.strictObject({}),
  request_human: z.strictObject({
    reason: z.string().trim().min(1).max(500).describe('What the human needs to do (log in, MFA code, CAPTCHA, consent…).'),
  }),
} as const;

export type ToolName = keyof typeof schemas;
export type ToolArgs<K extends ToolName> = z.infer<(typeof schemas)[K]>;

/** Ceiling on one `evaluate` call; past it the tab is replaced and the call fails. */
export const EVALUATE_TIMEOUT_MS = 90_000;
/** Ceiling on any other browser tool call (navigate, click, download…). */
export const TOOL_TIMEOUT_MS = 180_000;
/** Ceiling on one render_video call (frame capture plus encoding). */
export const RENDER_TIMEOUT_MS = 15 * 60_000;

const TARGET_NOTE = ' Identify the element with `ref` (from snapshot) or `selector`.';

const META: Record<ToolName, { risk: ToolRisk; description: string }> = {
  navigate: { risk: 'external_read', description: 'Open a URL in the active tab. Blocked when the host is not on the profile\'s domain allowlist.' },
  snapshot: { risk: 'external_read', description: 'Accessibility tree of the active tab with stable element refs ([ref=e12]) that the other tools accept. Take a new snapshot after the page changes.' },
  scroll: { risk: 'external_read', description: `Scroll the page: bring an element into view (ref or selector), or scroll by pixels or to the top/bottom. Smooth by default, so walkthrough recordings show the movement.` },
  click: { risk: 'external_write', description: `Click an element.${TARGET_NOTE} Submits / purchases / sends on sensitive domains need board approval first.` },
  type: { risk: 'external_write', description: `Type text into an input.${TARGET_NOTE} Never type passwords: use fill_secret.` },
  select: { risk: 'external_write', description: `Choose option(s) in a <select>.${TARGET_NOTE}` },
  screenshot: { risk: 'external_read', description: 'Screenshot of the active tab (or one element) as an image. Also saved as a run artifact you can attach to your result comment.' },
  extract: { risk: 'external_read', description: 'Extract text, links, tables or an attribute from the page or from one element (ref / selector).' },
  download: { risk: 'external_read', description: 'Download a file into the run workspace, by URL or by clicking the element that triggers the download. Also kept as a run artifact you can attach to your result comment.' },
  upload: { risk: 'external_write', description: `Attach workspace files to a file input.${TARGET_NOTE}` },
  tabs: { risk: 'external_read', description: 'List, open, switch or close browser tabs.' },
  evaluate: { risk: 'high', description: `Run JavaScript in the page. Policy-gated: autonomy level 2+, and always needs approval on sensitive domains. A script must finish within ${EVALUATE_TIMEOUT_MS / 1000}s or it is stopped and its tab replaced: keep each call to one small batch, and give every fetch its own timeout (\`signal: AbortSignal.timeout(15000)\`).` },
  record_start: { risk: 'external_read', description: 'Start recording the active tab to a video file (headless; no screen-recording permission needed). Then drive the page with the other tools, add title cards with record_chapter, and finish with record_stop. Use this for product walkthroughs instead of screencapture or ffmpeg screen capture, which cannot see this browser.' },
  record_chapter: { risk: 'external_read', description: 'While recording: show a title card (and optional description) over the page, to narrate the steps of a walkthrough.' },
  record_stop: { risk: 'external_read', description: 'Stop the recording and save the WebM video in the run workspace. Also kept as a run artifact you can attach to your result comment.' },
  devtools: { risk: 'external_read', description: 'Chrome DevTools panels for this browser: console messages and page errors, network requests (status, type, timing, failures), performance metrics of the active tab, and the brand the page ships (colours, fonts, logo). Use it to debug pages, verify what a page loaded, or match graphics to a real brand.' },
  render_video: { risk: 'write', description: 'Render an HTML animation from the run workspace into a video, frame by frame and in deterministic time: CSS animations and transitions, Web Animations, timers and requestAnimationFrame are all stepped to each frame (define window.conductorRender(ms) for anything else, e.g. canvas). Use it for motion graphics, animated screenshots, title cards and captioned explainers. Runs in a fresh browser, not your logged-in one.' },
  restart: { risk: 'external_read', description: 'Close and relaunch your browser on the same profile (logins are kept). Use it when browser tools keep timing out, a page stops responding, or the browser is in a state you cannot get out of. Then navigate again.' },
  fill_secret: { risk: 'external_write', description: 'Fill a credential into a field by secret reference. You never see the value; only the reference is recorded.' },
  request_human: { risk: 'write', description: 'Ask the owner to take over this browser tab (login, MFA, CAPTCHA, consent). Pauses the run until they hand control back; then continue from the same page.' },
};

/** Tools visible to a caller. `evaluate` is hidden (and refused) below autonomy level 2. */
export function toolDefs(autonomyLevel: number): ToolDef[] {
  return (Object.keys(schemas) as ToolName[])
    .filter((name) => name !== 'evaluate' || autonomyLevel >= AUTONOMY.AUTONOMOUS)
    .map((name) => {
      const { $schema: _schema, ...inputSchema } = z.toJSONSchema(schemas[name], { io: 'input' }) as Record<string, unknown>;
      return { name, description: META[name].description, inputSchema, risk: META[name].risk };
    });
}

export function isToolName(name: string): name is ToolName {
  return Object.prototype.hasOwnProperty.call(schemas, name);
}
