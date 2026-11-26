import { useEffect, useRef, useState } from 'react';
import { api, wsUrl } from '../lib/api.js';
import type { LiveBrowser } from '../lib/api.js';
import { useDirectory } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';
import { k } from '../lib/org.js';
import { Button, Chip, Modal } from './ui.js';

type Frame = { type: 'frame'; data: string; meta: { width: number; height: number; url: string; title: string } } | { type: 'error'; message: string };

/** Watch-only live view: frames drawn as they arrive (only the newest waiting frame is kept). */
function Watch({ orgId, runId }: { orgId: string; runId: string }) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [where, setWhere] = useState('Connecting…');
  useEffect(() => {
    let busy = false;
    let waiting: Extract<Frame, { type: 'frame' }> | null = null;
    const draw = (f: Extract<Frame, { type: 'frame' }>) => {
      busy = true;
      const img = new Image();
      img.onload = () => {
        const c = canvas.current;
        if (c) {
          if (c.width !== f.meta.width || c.height !== f.meta.height) [c.width, c.height] = [f.meta.width, f.meta.height];
          c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
          setWhere(f.meta.title ? `${f.meta.title} — ${f.meta.url}` : f.meta.url);
        }
        busy = false;
        if (waiting) { const n = waiting; waiting = null; draw(n); }
      };
      img.onerror = () => { busy = false; };
      img.src = `data:image/jpeg;base64,${f.data}`;
    };
    const ws = new WebSocket(wsUrl(`/api/v1/orgs/${encodeURIComponent(orgId)}/browser/live/${encodeURIComponent(runId)}/watch`));
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data)) as Frame;
      if (msg.type === 'error') return setWhere(msg.message);
      if (busy) waiting = msg;
      else draw(msg);
    };
    ws.onclose = () => setWhere((w) => (w === 'Connecting…' ? 'The browser closed.' : w));
    return () => ws.close();
  }, [orgId, runId]);
  return (
    <div className="stack">
      <p className="muted truncate">{where}</p>
      <canvas ref={canvas} className="live-browser-canvas" aria-label="Live view of the agent's browser" />
    </div>
  );
}

/** Browsers agents have open now: watch any of them, or take control without waiting to be asked. */
export function LiveBrowsers({ orgId, wrap = (c) => c }: { orgId: string; wrap?: (children: React.ReactNode) => React.ReactNode }) {
  const dir = useDirectory(orgId);
  const live = useQuery(k(orgId, 'browser-live'), () => api.listLiveBrowsers(orgId), { orgId, events: ['run.', 'browser.'] });
  const [watching, setWatching] = useState<LiveBrowser | null>(null);
  const take = useAction((runId: string) => api.takeOverBrowser(orgId, runId), { success: 'You have control: the agent waits until you hand back' });
  const list = live.data ?? [];
  if (!list.length) return null;
  const takeOver = (b: LiveBrowser) => {
    const tab = window.open('', '_blank');
    void take.run(b.runId).then((res) => {
      if (res && tab) tab.location.href = res.path;
      else tab?.close();
    });
  };
  return wrap(
    <>
      <ul className="live-browsers">
        {list.map((b) => (
          <li key={b.runId} className="row">
            <span className="truncate grow"><strong>{dir.agentName(b.agentId)}</strong> <span className="muted">{b.url || 'blank page'}</span></span>
            {b.takeover ? <Chip tone="warn">Human in control</Chip> : null}
            <Button small icon="browser" aria-label={`Watch ${dir.agentName(b.agentId)}'s browser`} onClick={() => setWatching(b)}>Watch</Button>
            <Button small variant="primary" aria-label={`Take control of ${dir.agentName(b.agentId)}'s browser`} disabled={take.busy || !!b.takeover} onClick={() => takeOver(b)}>Take control</Button>
          </li>
        ))}
      </ul>
      <Modal open={!!watching} onClose={() => setWatching(null)} title={watching ? `${dir.agentName(watching.agentId)}'s browser` : 'Browser'} wide>
        {watching ? <Watch orgId={orgId} runId={watching.runId} /> : null}
      </Modal>
    </>,
  );
}
