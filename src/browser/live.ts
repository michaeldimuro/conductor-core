import type { Logger } from '../shared/util.js';
import { notFound } from '../shared/errors.js';
import type { BrowserEngine } from './engine.js';
import { ViewerLink } from './viewer.js';

/** Browsers agents of this org have open right now. */
export function liveBrowsers(engine: BrowserEngine, orgId: string): Array<{ runId: string; agentId: string; url: string }> {
  return engine.liveRunIds().flatMap((runId) => {
    const rb = engine.peek(runId);
    if (!rb || rb.orgId !== orgId) return [];
    let url = '';
    try {
      url = rb.page.url();
    } catch {
      /* page closing */
    }
    return [{ runId, agentId: rb.agentId, url }];
  });
}

/**
 * Watch-only live view of a running agent's browser: frames out, no input.
 * Its own CDP screencast, so any number of watchers can look on while the
 * agent works (and alongside a takeover viewer).
 */
export async function watchRun(
  engine: BrowserEngine, log: Logger, orgId: string, runId: string,
  sendFrame: ConstructorParameters<typeof ViewerLink>[2],
): Promise<() => Promise<void>> {
  const rb = engine.peek(runId);
  if (!rb || rb.orgId !== orgId) throw notFound('live browser', runId);
  const viewer = new ViewerLink(rb, engine, sendFrame, log);
  await viewer.start();
  return () => viewer.stop();
}
