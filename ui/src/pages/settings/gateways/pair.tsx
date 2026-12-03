import { useEffect, useState } from 'react';
import { Button } from '../../../components/ui.js';
import { api } from '../../../lib/api.js';
import type { Gateway, GatewayDto, GatewayStatusDto } from '../../../lib/api.js';
import { humanize } from '../../../lib/format.js';
import { useAction } from '../../../lib/query.js';
import { PLATFORMS } from './platforms.js';

export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

const PAIRING_TTL_MS = 10 * 60_000;
/** What the daemon reports for a gateway right now: `active` means its listener is running. */
const LIVE: Record<string, { tone: 'go' | 'warn' | 'stop' | 'idle'; label: string }> = {
  active: { tone: 'go', label: 'Connected' }, stopped: { tone: 'warn', label: 'Not connected' }, error: { tone: 'stop', label: 'Error' }, disabled: { tone: 'idle', label: 'Disabled' },
};
export const liveLabel = (status: string) => LIVE[status] ?? { tone: 'idle' as const, label: humanize(status) };
/** Whether a pairing code is waiting on the daemon, and until when. The code's hash itself never leaves the daemon. */
const pairingOf = (g: Gateway): { pending: boolean; expiresAt: number | null } => {
  const dto = g as Gateway & Partial<Pick<GatewayDto, 'pairingPending' | 'pairingExpiresAt'>>;
  return { pending: dto.pairingPending ?? typeof g.config.pairingCodeHash === 'string', expiresAt: dto.pairingExpiresAt ?? null };
};

/**
 * Pairing: mint a one-time code, show it, and watch the gateway's allow-list
 * until the chat that sent `/pair <code>` appears in it. The caller polls the
 * gateway while this is shown.
 */
export function PairGateway({ gateway, live, onClose, closeLabel }: { gateway: Gateway; live: GatewayStatusDto | undefined; onClose: () => void; closeLabel?: string }) {
  const [code, setCode] = useState<string | null>(null);
  const [mintedAt, setMintedAt] = useState(0);
  const [before, setBefore] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [sawPending, setSawPending] = useState(false);
  const allowed = strings(gateway.config.allowedChatIds).length;
  const mint = useAction(async () => {
    const r = await api.gatewayPairingCode(gateway.id);
    setBefore(allowed);
    setSawPending(false);
    setCode(r.code);
    setMintedAt(Date.now());
  });
  useEffect(() => {
    void mint.run();
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
    // Mint once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // The daemon drops the pending code once it is redeemed (or guessed wrong too often).
  const { pending: pendingOnServer, expiresAt } = pairingOf(gateway);
  // Count down to the daemon's own expiry once the poll has it; never show more than the full ten minutes.
  const deadline = Math.min(pendingOnServer && expiresAt !== null && expiresAt > mintedAt ? expiresAt : Infinity, mintedAt + PAIRING_TTL_MS);
  const left = Math.max(0, Math.ceil((deadline - Math.max(now, mintedAt)) / 1000));
  useEffect(() => {
    if (code !== null && pendingOnServer) setSawPending(true);
  }, [code, pendingOnServer]);
  const paired = code !== null && allowed > before;
  const consumed = code !== null && sawPending && !pendingOnServer && !paired;
  const notRunning = !live || live.status !== 'active';
  const hint = PLATFORMS[gateway.kind]?.pairHint;
  return (
    <div className="stack">
      {notRunning ? <p className="note note-warn">This gateway {!live ? 'is not running' : live.status === 'error' ? 'has an error' : `is ${liveLabel(live.status).label.toLowerCase()}`}{live?.lastError ? `: ${live.lastError}` : ''}. It has to be connected before it can receive the code.</p> : null}
      {paired ? (
        <p className="note note-go" role="status"><span><strong>Paired.</strong> That chat can now talk to your agents and receive approvals and takeover links.</span></p>
      ) : code === null ? (
        mint.error ? <p className="note note-stop">Could not create a pairing code. Close this dialog and try again.</p> : <p className="muted">Creating a pairing code</p>
      ) : left === 0 ? (
        <p className="note note-warn">This code has expired.</p>
      ) : consumed ? (
        <p className="note note-warn">This code is no longer valid. It was cancelled after too many wrong attempts. Create a new code to try again.</p>
      ) : (
        <>
          <p>From the chat you want to connect, send this:</p>
          <p className="pair-code" aria-label="Pairing command"><code>/pair {code}</code></p>
          {hint ? <p className="muted">{hint}</p> : null}
          <p className="muted" aria-live="polite">Works once. Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}. Waiting for the message…</p>
        </>
      )}
      <div className="form-actions">
        {!paired && code !== null ? <Button icon="refresh" busy={mint.busy} onClick={() => void mint.run()}>New code</Button> : null}
        <Button variant="primary" onClick={onClose}>{paired ? 'Done' : closeLabel ?? 'Close'}</Button>
      </div>
    </div>
  );
}
