import type { Page, Request } from 'playwright';
import type { ToolResult } from '../contracts/tools.js';
import { truncate } from '../shared/util.js';
import { pageResult, parseArgs, publicUrl, type Call } from './tool-runtime.js';
import { brandPanel } from './brand.js';

/** Entries each panel keeps per run (oldest dropped first). */
export const DEVTOOLS_BUFFER = 500;

export interface ConsoleEntry {
  at: number;
  type: string;
  text: string;
  url: string;
}

export interface NetworkEntry {
  at: number;
  method: string;
  url: string;
  resourceType: string;
  status: number | null;
  durationMs: number | null;
  failure?: string;
}

/** What the `devtools` tool reads: captured from every tab of the run's browser since launch. */
export interface DevtoolsLog {
  console: ConsoleEntry[];
  network: NetworkEntry[];
}

export const newDevtoolsLog = (): DevtoolsLog => ({ console: [], network: [] });

const push = <T>(list: T[], entry: T): void => {
  list.push(entry);
  if (list.length > DEVTOOLS_BUFFER) list.splice(0, list.length - DEVTOOLS_BUFFER);
};

const durationOf = (r: Request): number | null => {
  const t = r.timing();
  return t.responseEnd >= 0 ? Math.round(t.responseEnd) : null;
};

/** Start capturing a tab's console and network activity into the run's log. URLs lose their query (tokens live there). */
export function watchPage(log: DevtoolsLog, page: Page, now: () => number): void {
  page.on('console', (m) => push(log.console, { at: now(), type: m.type(), text: truncate(m.text(), 2000), url: publicUrl(m.location().url || page.url()) }));
  page.on('pageerror', (e) => push(log.console, {
    at: now(), type: 'pageerror', text: truncate(`${e.name}: ${e.message}${e.stack ? `\n${e.stack.split('\n').slice(1, 4).join('\n')}` : ''}`, 2000), url: publicUrl(page.url()),
  }));
  page.on('requestfinished', (r) => {
    void r.response().then((resp) => push(log.network, {
      at: now(), method: r.method(), url: publicUrl(r.url()), resourceType: r.resourceType(), status: resp?.status() ?? null, durationMs: durationOf(r),
    }), () => {});
  });
  page.on('requestfailed', (r) => push(log.network, {
    at: now(), method: r.method(), url: publicUrl(r.url()), resourceType: r.resourceType(), status: null, durationMs: durationOf(r), failure: r.failure()?.errorText ?? 'failed',
  }));
}

const matches = (filter: string | undefined, fields: Array<string | number | null | undefined>): boolean => {
  if (!filter) return true;
  const needle = filter.toLowerCase();
  return fields.some((f) => f !== null && f !== undefined && String(f).toLowerCase().includes(needle));
};

/** Navigation and paint timings, plus LCP, read inside the page (Conductor's own probe, not an agent script). */
const TIMINGS_JS = `(async () => {
  const nav = performance.getEntriesByType('navigation')[0];
  const paint = Object.fromEntries(performance.getEntriesByType('paint').map((p) => [p.name, Math.round(p.startTime)]));
  const lcp = await new Promise((resolve) => {
    try {
      new PerformanceObserver((list) => resolve(Math.round(list.getEntries().at(-1)?.startTime ?? 0) || null)).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch { resolve(null); }
    setTimeout(() => resolve(null), 300);
  });
  const resources = performance.getEntriesByType('resource');
  return {
    navigation: nav ? {
      type: nav.type, ttfbMs: Math.round(nav.responseStart), domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
      loadMs: Math.round(nav.loadEventEnd), transferBytes: nav.transferSize,
    } : null,
    paint, largestContentfulPaintMs: lcp,
    resources: { count: resources.length, transferBytes: resources.reduce((n, r) => n + (r.transferSize || 0), 0) },
  };
})()`;

const KEPT_METRICS = new Set(['Documents', 'Frames', 'JSEventListeners', 'Nodes', 'LayoutCount', 'RecalcStyleCount', 'LayoutDuration', 'RecalcStyleDuration', 'ScriptDuration', 'TaskDuration', 'JSHeapUsedSize', 'JSHeapTotalSize']);

async function performancePanel(c: Call): Promise<Record<string, unknown>> {
  const cdp = await c.page.context().newCDPSession(c.page);
  let metrics: Record<string, number>;
  try {
    await cdp.send('Performance.enable');
    const res = await cdp.send('Performance.getMetrics');
    metrics = Object.fromEntries(res.metrics.filter((m) => KEPT_METRICS.has(m.name)).map((m) => [m.name, Math.round(m.value * 1000) / 1000]));
  } finally {
    await cdp.detach().catch(() => {});
  }
  const timings = await c.page.evaluate(TIMINGS_JS).catch(() => null);
  return { url: publicUrl(c.page.url()), timings, chromeMetrics: metrics };
}

export async function devtoolsTool(c: Call, args: unknown): Promise<ToolResult> {
  const a = parseArgs('devtools', args);
  if (a.panel === 'performance') return pageResult(c, await performancePanel(c));
  if (a.panel === 'brand') return pageResult(c, await brandPanel(c));
  const log = c.rb.devtools;
  const since = (at: number) => Math.max(0, Math.round((c.env.kernel.clock.now() - at) / 1000));
  if (a.panel === 'console') {
    const hits = log.console.filter((e) => matches(a.filter, [e.type, e.text, e.url]));
    const entries = hits.slice(-a.limit).map((e) => ({ secondsAgo: since(e.at), type: e.type, text: e.text, url: e.url }));
    if (a.clear) log.console.length = 0;
    return pageResult(c, { panel: 'console', total: hits.length, errors: hits.filter((e) => e.type === 'error' || e.type === 'pageerror').length, entries });
  }
  const hits = log.network.filter((e) => matches(a.filter, [e.method, e.url, e.resourceType, e.status, e.failure]));
  const entries = hits.slice(-a.limit).map(({ at, ...e }) => ({ secondsAgo: since(at), ...e }));
  if (a.clear) log.network.length = 0;
  return pageResult(c, {
    panel: 'network', total: hits.length,
    failed: hits.filter((e) => e.failure !== undefined || (e.status !== null && e.status >= 400)).length, entries,
  });
}
