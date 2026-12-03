import { useState } from 'react';
import { Button, Chip, ConfirmButton, Empty, Field, FormShell, Load, Modal, Panel, Segmented, Status, TagInput } from '../../components/ui.js';
import { humanize } from '../../lib/format.js';
import { api } from '../../lib/api.js';
import type { CreateWebhookRequest, Gateway, WebhookDto, WebhookSource } from '../../lib/api.js';
import { k, useDirectory, useOrg } from '../../lib/org.js';
import { useAction, useQuery } from '../../lib/query.js';
import { toast } from '../../lib/toast.js';
import { GatewayEditForm } from './gateways/edit.js';
import { PairGateway, liveLabel, strings } from './gateways/pair.js';
import { platformLabel } from './gateways/platforms.js';
import { GatewayWizard } from './gateways/wizard.js';

export function Gateways() {
  const { org } = useOrg();
  const [pairing, setPairing] = useState<string | null>(null);
  // While a pairing dialog is open the allow-list is polled so the result shows up on its own.
  const gateways = useQuery('gateways', () => api.listGateways(), { pollMs: pairing ? 2000 : undefined });
  const liveQ = useQuery('gateways/status', () => api.gatewayStatus(), { pollMs: pairing ? 2000 : 5000 });
  const liveOf = (id: string) => liveQ.data?.find((s) => s.id === id);
  const pairingGateway = (gateways.data ?? []).find((g) => g.id === pairing);
  const [form, setForm] = useState<{ gateway?: Gateway } | null>(null);
  const inv = { invalidate: ['gateways'] };
  const setStatus = useAction((g: Gateway, status: 'active' | 'disabled') => api.updateGateway(g.id, { status }), inv);
  const remove = useAction((g: Gateway) => api.deleteGateway(g.id), { ...inv, success: 'Gateway removed' });
  const mine = (gateways.data ?? []).filter((g) => g.orgId === null || g.orgId === org.id);
  return (
    <div className="stack-lg">
      <Panel icon="mail" title="Messaging gateways" flush actions={<Button icon="add" small variant="primary" onClick={() => setForm({})}>Add gateway</Button>}>
        <Load q={gateways} lines={2}>
          {() => (mine.length === 0 ? <Empty icon="mail" title="No messaging gateway is connected"><p>Connect Telegram, Slack, Discord, iMessage or email to chat with agents, approve actions and receive takeover links away from this console.</p></Empty> : (
            <ul className="connectors">
              {mine.map((g) => (
                <li key={g.id} className="connector">
                  <div className="connector-head">
                    <div className="grow">
                      <div className="row">
                        <strong>{g.name}</strong><Chip>{platformLabel(g.kind)}</Chip>
                        {g.status === 'disabled' ? <Status value="disabled" /> : liveOf(g.id) ? <Chip tone={liveLabel(liveOf(g.id)!.status).tone}>{liveLabel(liveOf(g.id)!.status).label}</Chip> : <Chip tone="warn">{liveQ.loading ? 'Checking' : 'Not running'}</Chip>}
                        <Chip>{g.orgId ? org.name : 'Every organization'}</Chip>
                      </div>
                      {liveOf(g.id)?.lastError ?? g.lastError ? <p className="note note-stop">{liveOf(g.id)?.lastError ?? g.lastError}</p> : null}
                      <p className="muted">{strings(g.config.allowedChatIds).length} allowed chats, {strings(g.config.allowedUserIds).length} allowed users{g.authRef ? '' : ', no credentials set'}</p>
                    </div>
                    <div className="row row-tight">
                      <Button icon="link" small variant="primary" disabled={g.status === 'disabled'} title={g.status === 'disabled' ? 'Enable the gateway first' : undefined} onClick={() => setPairing(g.id)}>Pair a chat</Button>
                      <Button icon="edit" small onClick={() => setForm({ gateway: g })}>Edit</Button>
                      <Button small busy={setStatus.busy} onClick={() => void setStatus.run(g, g.status === 'disabled' ? 'active' : 'disabled')}>{g.status === 'disabled' ? 'Enable' : 'Disable'}</Button>
                      <ConfirmButton icon="remove" small variant="quiet" danger label="Remove" title={`Remove ${g.name}`} confirmLabel="Remove gateway" message="Messages from this platform stop reaching your agents." onConfirm={() => remove.run(g)} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ))}
        </Load>
      </Panel>
      <Modal open={form !== null} onClose={() => setForm(null)} title={form?.gateway ? `Edit ${form.gateway.name}` : 'Add a messaging gateway'} wide>
        {form?.gateway ? <GatewayEditForm key={form.gateway.id} gateway={form.gateway} onClose={() => setForm(null)} /> : form ? <GatewayWizard onClose={() => setForm(null)} /> : null}
      </Modal>
      <Modal open={pairingGateway !== undefined} onClose={() => setPairing(null)} title={pairingGateway ? `Pair a chat with ${pairingGateway.name}` : 'Pair a chat'}>
        {pairingGateway ? <PairGateway key={pairingGateway.id} gateway={pairingGateway} live={liveOf(pairingGateway.id)} onClose={() => setPairing(null)} /> : null}
      </Modal>
    </div>
  );
}

const SOURCES: WebhookSource[] = ['generic', 'github', 'stripe', 'composio'];
const OUT_EVENTS = ['issue.created', 'issue.updated', 'issue.done', 'approval.requested', 'approval.decided', 'run.started', 'run.finished', 'budget.alert', 'agent.hired', 'agent.paused', 'browser.human_requested'];

function WebhookForm({ onClose, hook }: { onClose: () => void; hook?: WebhookDto }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const [direction, setDirection] = useState<'in' | 'out'>(hook?.direction ?? 'in');
  const [name, setName] = useState(hook?.name ?? '');
  const [source, setSource] = useState<WebhookSource>((hook?.source as WebhookSource | undefined) ?? 'generic');
  const [agentId, setAgentId] = useState(hook?.agentId ?? '');
  const [url, setUrl] = useState(hook?.url ?? '');
  const [events, setEvents] = useState<string[]>(hook?.events ?? []);
  const [secretRef, setSecretRef] = useState(hook?.secretRef ?? '');
  const [secret, setSecret] = useState('');
  const defaultRef = `org/${org.slug}/webhook/${name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'hook'}`;
  const save = useAction(async () => {
    const ref = secretRef.trim() || (secret ? defaultRef : '');
    if (secret && ref) await api.putSecret(ref, secret);
    const input: Omit<CreateWebhookRequest, 'direction'> = {
      name: name.trim(), secretRef: ref || null, events,
      ...(direction === 'in' ? { source, agentId: agentId || null } : { url: url.trim() }),
    };
    if (hook) await api.updateWebhook(org.id, hook.id, input);
    else await api.createWebhook(org.id, { ...input, direction });
    onClose();
  }, { invalidate: [k(org.id, 'webhooks'), 'secret/'], success: hook ? 'Webhook saved' : 'Webhook added' });
  return (
    <FormShell onSubmit={() => void save.run()} onCancel={onClose} busy={save.busy} error={save.error} submitLabel={hook ? 'Save webhook' : 'Add webhook'}>
      {!hook ? <Segmented label="Direction" value={direction} onChange={setDirection} options={[{ value: 'in', label: 'Inbound: wakes an agent' }, { value: 'out', label: 'Outbound: notifies a service' }]} /> : null}
      <div className="form-grid">
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} /></Field>
        {direction === 'in' ? (
          <>
            <Field label="Sender" hint="Decides how the signature is verified."><select value={source} onChange={(e) => setSource(e.target.value as WebhookSource)}>{SOURCES.map((x) => <option key={x} value={x}>{x === 'github' ? 'GitHub' : humanize(x)}</option>)}</select></Field>
            <Field label="Agent to wake"><select value={agentId} onChange={(e) => setAgentId(e.target.value)}><option value="">None (record only)</option>{dir.staff.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></Field>
          </>
        ) : <Field label="Destination URL" wide><input type="url" value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://example.com/hooks/conductor" /></Field>}
        <Field label={direction === 'in' ? 'Only these event types (optional)' : 'Events to send'} wide hint={direction === 'out' ? `For example ${OUT_EVENTS.slice(0, 4).join(', ')}. Empty sends every event.` : 'Sender-specific event names, such as push or invoice.paid.'}>
          <TagInput label="Events" value={events} onChange={setEvents} placeholder={direction === 'out' ? 'issue.done' : 'push'} />
        </Field>
        <Field label="Signing secret name" hint={`Left empty, a new secret is stored as ${defaultRef}.`}><input value={secretRef} onChange={(e) => setSecretRef(e.target.value)} autoCapitalize="none" spellCheck={false} placeholder={defaultRef} /></Field>
        <Field label={hook?.secretRef ? 'Replace the signing secret' : 'Signing secret'} hint="Write-only."><input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} /></Field>
      </div>
      {direction === 'out' ? <p className="muted">Common events: {OUT_EVENTS.map((e) => <button key={e} type="button" className="link-btn event-suggestion" onClick={() => !events.includes(e) && setEvents([...events, e])}>{e}</button>)}</p> : null}
    </FormShell>
  );
}

export function Webhooks() {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const hooks = useQuery(k(org.id, 'webhooks'), () => api.listWebhooks(org.id));
  const [form, setForm] = useState<{ hook?: WebhookDto } | null>(null);
  const inv = { invalidate: [k(org.id, 'webhooks')] };
  const setStatus = useAction((h: WebhookDto, status: 'active' | 'disabled') => api.updateWebhook(org.id, h.id, { status }), inv);
  const remove = useAction((h: WebhookDto) => api.deleteWebhook(org.id, h.id), { ...inv, success: 'Webhook removed' });
  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast('Copied', 'ok'), () => toast('Copy failed. Select the address and copy it by hand.', 'error'));
  return (
    <div className="stack-lg">
      <Panel icon="webhook" title="Webhooks" flush actions={<Button icon="add" small variant="primary" onClick={() => setForm({})}>Add webhook</Button>}>
        <Load q={hooks} empty={<Empty icon="webhook" title="No webhooks yet"><p>Inbound webhooks let GitHub, Stripe or any service wake an agent. Outbound webhooks tell other systems when something happens here.</p></Empty>}>
          {(list) => (
            <ul className="connectors">
              {list.map((h) => (
                <li key={h.id} className="connector">
                  <div className="connector-head">
                    <div className="grow">
                      <div className="row"><strong>{h.name}</strong><Chip tone="info">{h.direction === 'in' ? 'Inbound' : 'Outbound'}</Chip>{h.direction === 'in' ? <Chip>{h.source === 'github' ? 'GitHub' : humanize(h.source)}</Chip> : null}<Status value={h.status} />{h.secretRef ? null : <Chip tone="warn">Unsigned</Chip>}</div>
                      {h.inboundUrl ? (
                        <p className="row row-tight"><span className="muted">POST to</span><code className="hook-url">{h.inboundUrl}</code><Button icon="copy" small onClick={() => void copy(h.inboundUrl!)}>Copy</Button></p>
                      ) : <p className="muted truncate">Sends to <code>{h.url}</code></p>}
                      <p className="muted">{h.direction === 'in' ? `Wakes ${dir.agentName(h.agentId, 'nobody')}` : ''}{h.events.length ? `${h.direction === 'in' ? ', on ' : 'On '}${h.events.join(', ')}` : h.direction === 'out' ? 'On every event' : ''}</p>
                    </div>
                    <div className="row row-tight">
                      <Button icon="edit" small onClick={() => setForm({ hook: h })}>Edit</Button>
                      <Button small busy={setStatus.busy} onClick={() => void setStatus.run(h, h.status === 'disabled' ? 'active' : 'disabled')}>{h.status === 'disabled' ? 'Enable' : 'Disable'}</Button>
                      <ConfirmButton icon="remove" small variant="quiet" danger label="Remove" title={`Remove ${h.name}`} confirmLabel="Remove webhook" message={h.direction === 'in' ? 'The inbound address stops working at once.' : 'Events are no longer sent to this destination.'} onConfirm={() => remove.run(h)} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Load>
      </Panel>
      <Modal open={form !== null} onClose={() => setForm(null)} title={form?.hook ? `Edit ${form.hook.name}` : 'Add a webhook'} wide>
        {form ? <WebhookForm key={form.hook?.id ?? 'new'} onClose={() => setForm(null)} hook={form.hook} /> : null}
      </Modal>
    </div>
  );
}
