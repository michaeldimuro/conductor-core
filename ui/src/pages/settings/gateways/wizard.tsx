import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../../components/icons.js';
import { Button, Chip, ErrorNote, Field, JsonField, Segmented } from '../../../components/ui.js';
import { api } from '../../../lib/api.js';
import type { Gateway } from '../../../lib/api.js';
import { useOrg } from '../../../lib/org.js';
import { useAction, useQuery } from '../../../lib/query.js';
import { toast } from '../../../lib/toast.js';
import { PairGateway, liveLabel } from './pair.js';
import { PLATFORMS, PLATFORM_ORDER, emptyDraft, type Draft, type GuideContext, type Kind, type Platform } from './platforms.js';
import { defaultSecretRef, saveGateway } from './save.js';

const STEPS = ['Platform', 'Create the bot', 'Connect', 'Go live'] as const;

function Stepper({ step }: { step: number }) {
  return (
    <ol className="wz-steps" aria-label="Setup steps">
      {STEPS.map((label, i) => (
        <li key={label} className={i === step ? 'is-current' : i < step ? 'is-done' : undefined} aria-current={i === step ? 'step' : undefined}>
          <span className="wz-dot" aria-hidden="true">{i < step ? <Icon name="check" size={12} strokeWidth={2.5} /> : i + 1}</span><span className="wz-label">{label}</span>
        </li>
      ))}
    </ol>
  );
}

function Choose({ onPick }: { onPick: (k: Kind) => void }) {
  return (
    <div className="stack">
      <p className="muted">Where do you want to talk to your agents? Each platform gets its own setup, start to finish.</p>
      <div className="platform-grid">
        {PLATFORM_ORDER.map((k) => {
          const p = PLATFORMS[k];
          return (
            <button key={k} type="button" className="platform-card" onClick={() => onPick(k)} aria-label={`Set up ${p.label}`}>
              <span className="platform-card-head"><strong>{p.label}</strong><span className="dim">about {p.minutes} min</span></span>
              <span className="platform-card-text">{p.tagline}</span>
              <span className="platform-card-needs"><span className="dim">You need:</span> {p.needs}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Steps({ items }: { items: ReactNode[] }) {
  return <ol className="guide-steps">{items.map((s, i) => <li key={i}>{s}</li>)}</ol>;
}

const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast('Copied', 'ok'), () => toast('Copy failed. Select the address and copy it by hand.', 'error'));

function Address({ url }: { url: string }) {
  return <span className="row row-tight guide-address"><code className="hook-url">{url}</code><Button icon="copy" small onClick={() => void copy(url)}>Copy</Button></span>;
}

/** Step 4: watch the gateway come up, then pair a chat or say how to start talking. */
function GoLive({ platform, draft, gateway, guide, onFix, onClose }: { platform: Platform; draft: Draft; gateway: Gateway; guide: GuideContext; onFix: () => void; onClose: () => void }) {
  const rows = useQuery('gateways', () => api.listGateways(), { pollMs: 2000 });
  const live = useQuery('gateways/status', () => api.gatewayStatus(), { pollMs: 1500 });
  const row = rows.data?.find((g) => g.id === gateway.id) ?? gateway;
  const state = live.data?.find((s) => s.id === gateway.id);
  const base = (guide.publicUrl ?? 'https://YOUR-PUBLIC-ADDRESS').replace(/\/+$/, '');
  const eventsMode = platform.kind === 'slack' && draft.slackMode === 'events';
  return (
    <div className="stack">
      {eventsMode ? (
        <div className="note note-info"><span>
          In Slack, paste these Request URLs. Event Subscriptions: <Address url={`${base}/gateways/slack/${gateway.id}/events`} />
          Interactivity &amp; Shortcuts: <Address url={`${base}/gateways/slack/${gateway.id}/interactions`} />
          {guide.publicUrl ? null : <>No public address is set yet: add one under <Link to={`${guide.settingsBase}/remote`}>Remote access</Link>, or switch to Socket Mode.</>}
        </span></div>
      ) : null}
      {!state || state.status === 'stopped' ? (
        <p className="note" role="status"><span>Connecting to {platform.label}…</span><Chip tone="warn">{state ? liveLabel(state.status).label : 'Starting'}</Chip></p>
      ) : state.status === 'error' ? (
        <>
          <p className="note note-stop" role="alert"><span><strong>{platform.label} did not connect.</strong> {state.lastError ?? 'No reason was given.'}</span></p>
          <div className="form-actions"><Button onClick={onClose}>Close</Button><Button variant="primary" icon="edit" onClick={onFix}>Back to fix it</Button></div>
        </>
      ) : (
        <>
          <p className="note note-go" role="status"><span><strong>Connected.</strong> {platform.talk(draft)}</span></p>
          {platform.pairing ? (
            <>
              <h3 className="wizard-subhead">Pair a chat</h3>
              <p className="muted">Pairing puts a chat on this gateway&apos;s allow-list. Messages from anywhere else are ignored.</p>
              <PairGateway gateway={row} live={state} onClose={onClose} closeLabel="Finish later" />
            </>
          ) : <div className="form-actions"><Button variant="primary" onClick={onClose}>Done</Button></div>}
        </>
      )}
    </div>
  );
}

/** A new messaging gateway, one platform at a time: choose, create the bot, connect, go live. */
export function GatewayWizard({ onClose }: { onClose: () => void }) {
  const { org, base } = useOrg();
  const doctor = useQuery('doctor', () => api.doctor());
  const existing = useQuery('gateways', () => api.listGateways());
  const [step, setStep] = useState(0);
  const [kind, setKind] = useState<Kind>('telegram');
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [name, setName] = useState('');
  const [allOrgs, setAllOrgs] = useState(false);
  const [extra, setExtra] = useState<Record<string, unknown>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Gateway | null>(null);
  const platform = PLATFORMS[kind];
  const set = (patch: Partial<Draft>) => {
    setProblem(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const guide: GuideContext = { publicUrl: doctor.data?.publicUrlConfigured ? doctor.data.publicUrl : null, settingsBase: `${base}/settings` };

  // A retry after an error keeps what was already stored: blank secret fields mean "keep".
  const keeping = created !== null && created.authRef !== null;
  const connect = useAction(async () => {
    const gatewayName = name.trim() || platform.label;
    const ref = platform.secret(draft)
      ? created?.authRef ?? defaultSecretRef({ orgSlug: org.slug, allOrgs, name: gatewayName, kind, taken: (existing.data ?? []).map((g) => g.authRef) })
      : created?.authRef ?? null;
    const g = await saveGateway({ platform, draft, name: gatewayName, orgId: allOrgs ? null : org.id, authRef: ref, existing: created, base: { ...extra, allowedChatIds: created?.config.allowedChatIds ?? [] } });
    setCreated(g);
    setDraft((d) => ({ ...d, token: '', appToken: '', signingSecret: '' }));
    setStep(3);
  }, { invalidate: ['gateways', 'secret/'] });

  const pick = (k: Kind) => {
    setKind(k);
    setDraft(emptyDraft());
    setProblem(null);
    setStep(1);
  };

  return (
    <div className="wizard">
      <Stepper step={step} />
      {step === 0 ? (
        <>
          <Choose onPick={pick} />
          <div className="form-actions"><Button onClick={onClose}>Cancel</Button></div>
        </>
      ) : step === 1 ? (
        <div className="stack">
          <h3 className="wizard-subhead">Create your {platform.label} {kind === 'email' ? 'mailbox' : kind === 'imessage' ? 'setup' : 'bot'}</h3>
          {platform.publicAddress(draft) && !guide.publicUrl ? <p className="note note-warn"><span>This setup needs a public address. Add one under <Link to={`${guide.settingsBase}/remote`}>Remote access</Link>.</span></p> : null}
          <Steps items={platform.create(guide)} />
          <div className="form-actions"><Button onClick={() => setStep(0)}>Back</Button><Button variant="primary" onClick={() => setStep(2)}>I&apos;ve done this</Button></div>
        </div>
      ) : step === 2 ? (
        <form className="form" onSubmit={(e) => {
          e.preventDefault();
          const issue = platform.check(draft, keeping);
          if (issue) setProblem(issue);
          else void connect.run();
        }}>
          <h3 className="wizard-subhead">Connect {platform.label}</h3>
          <platform.Fields draft={draft} set={set} editing={keeping} />
          <div className="form-grid">
            <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} maxLength={200} placeholder={platform.label} /></Field>
            <Field label="Serves">
              <Segmented label="Gateway scope" value={allOrgs ? 'all' : 'org'} onChange={(v) => setAllOrgs(v === 'all')} options={[{ value: 'org', label: org.name }, { value: 'all', label: 'Every organization' }]} />
            </Field>
          </div>
          <details>
            <summary>Advanced platform settings (JSON)</summary>
            <JsonField label="Other non-secret config" value={extra} onChange={setExtra} hint='Rarely needed: for example "apiBaseUrl" for a self-hosted API, or "secretRefs" naming extra secrets.' />
          </details>
          {problem ? <p className="note note-warn" role="alert">{problem}</p> : null}
          <ErrorNote error={connect.error} />
          <div className="form-actions">
            <Button onClick={() => setStep(1)}>Back</Button>
            <Button type="submit" variant="primary" busy={connect.busy}>{created ? 'Save and reconnect' : 'Connect'}</Button>
          </div>
        </form>
      ) : created ? (
        <GoLive platform={platform} draft={draft} gateway={created} guide={guide} onFix={() => setStep(2)} onClose={onClose} />
      ) : null}
    </div>
  );
}
