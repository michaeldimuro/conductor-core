import { useState } from 'react';
import { Field, FormShell, JsonField, Segmented, TagInput } from '../../../components/ui.js';
import type { Gateway } from '../../../lib/api.js';
import { humanize } from '../../../lib/format.js';
import { useOrg } from '../../../lib/org.js';
import { useAction } from '../../../lib/query.js';
import { strings } from './pair.js';
import { PLATFORMS, draftFromGateway, type Draft } from './platforms.js';
import { saveGateway } from './save.js';

const NOTIFY_KINDS = ['approval', 'review', 'digest', 'budget', 'takeover'];
/** Config keys the form edits directly; everything else stays in the advanced JSON. */
const FORM_KEYS = ['allowedChatIds', 'allowedUserIds', 'notify'];

/** Settings of a saved gateway, laid out for its platform. Secrets are write-only: blank keeps them. */
export function GatewayEditForm({ gateway, onClose }: { gateway: Gateway; onClose: () => void }) {
  const { org } = useOrg();
  const platform = PLATFORMS[gateway.kind];
  const cfg = gateway.config ?? {};
  const [draft, setDraft] = useState<Draft>(() => draftFromGateway(gateway));
  const [name, setName] = useState(gateway.name);
  const [allOrgs, setAllOrgs] = useState(gateway.orgId === null);
  const [chats, setChats] = useState(strings(cfg.allowedChatIds));
  const [users, setUsers] = useState(strings(cfg.allowedUserIds));
  const [notify, setNotify] = useState(strings(cfg.notify));
  const [authRef, setAuthRef] = useState(gateway.authRef ?? '');
  const hidden = new Set([...FORM_KEYS, ...platform.configKeys]);
  const [extra, setExtra] = useState<Record<string, unknown>>(() => Object.fromEntries(Object.entries(cfg).filter(([key]) => !hidden.has(key))));
  const [problem, setProblem] = useState<string | null>(null);
  const set = (patch: Partial<Draft>) => {
    setProblem(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const save = useAction(async () => {
    await saveGateway({
      platform, draft, name, orgId: allOrgs ? null : org.id, authRef: authRef.trim() || null, existing: gateway,
      base: { ...extra, allowedChatIds: chats, allowedUserIds: users, ...(notify.length ? { notify } : {}) },
    });
    onClose();
  }, { invalidate: ['gateways', 'secret/'], success: 'Gateway saved' });
  const submit = () => {
    const issue = platform.check(draft, true) ?? (name.trim() ? null : 'Give the gateway a name.');
    if (issue) setProblem(issue);
    else void save.run();
  };
  return (
    <FormShell onSubmit={submit} onCancel={onClose} busy={save.busy} error={save.error} submitLabel="Save gateway">
      <div className="form-grid">
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} /></Field>
        <Field label="Serves">
          <Segmented label="Gateway scope" value={allOrgs ? 'all' : 'org'} onChange={(v) => setAllOrgs(v === 'all')} options={[{ value: 'org', label: org.name }, { value: 'all', label: 'Every organization' }]} />
        </Field>
      </div>
      <fieldset>
        <legend>{platform.label} connection</legend>
        <platform.Fields draft={draft} set={set} editing />
      </fieldset>
      <fieldset>
        <legend>Who may talk to it</legend>
        <p className="muted">{platform.pairing ? 'Pairing adds chats here. ' : ''}Only allow-listed chats and users can chat with agents or approve actions. Everyone else is ignored.</p>
        <div className="form-grid">
          <Field label="Allowed chat ids"><TagInput label="Allowed chat ids" value={chats} onChange={setChats} placeholder="Paste a chat id and press Enter" /></Field>
          <Field label="Allowed user ids"><TagInput label="Allowed user ids" value={users} onChange={setUsers} placeholder="Paste a user id and press Enter" /></Field>
        </div>
      </fieldset>
      <fieldset>
        <legend>What it delivers</legend>
        <div className="row">
          {NOTIFY_KINDS.map((n) => (
            <label key={n} className="check"><input type="checkbox" checked={notify.length === 0 || notify.includes(n)} onChange={(e) => {
              const base = notify.length === 0 ? NOTIFY_KINDS : notify;
              const next = e.target.checked ? [...new Set([...base, n])] : base.filter((x) => x !== n);
              setNotify(next.length === NOTIFY_KINDS.length ? [] : next);
            }} /><span>{humanize(n)}</span></label>
          ))}
        </div>
      </fieldset>
      <details>
        <summary>Advanced platform settings</summary>
        <div className="form">
          {platform.secret(draft) !== null || gateway.authRef ? (
            <Field label="Secret name" hint="Where the credentials are stored in the secret store."><input value={authRef} onChange={(e) => setAuthRef(e.target.value)} autoCapitalize="none" spellCheck={false} /></Field>
          ) : null}
          <JsonField label="Other non-secret config" value={extra} onChange={setExtra} hint='For example "apiBaseUrl", "secretRefs" naming extra secrets, or Discord "publicKey" for an HTTP interactions endpoint.' />
        </div>
      </details>
      {problem ? <p className="note note-warn" role="alert">{problem}</p> : null}
    </FormShell>
  );
}
