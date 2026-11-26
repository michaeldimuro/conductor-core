import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import type { Connector, ConnectorTemplate } from '../lib/api.js';
import { humanize } from '../lib/format.js';
import { k, useDirectory, useOrg } from '../lib/org.js';
import { invalidate, useAction, useQuery } from '../lib/query.js';
import { toast } from '../lib/toast.js';
import { access, BrandMark, categoryLabel, hosting, usesSignIn } from './catalog.js';
import { Icon } from './icons.js';
import { Button, Chip, Empty, Field, FormShell, JsonField, Load, Modal, Segmented } from './ui.js';

export const useConnectors = (orgId: string) => useQuery(k(orgId, 'connectors'), () => api.listConnectors(orgId));
export const useCatalog = () => useQuery('connector-catalog', () => api.connectorCatalog());
const KINDS = ['mcp_http', 'mcp_stdio', 'openapi', 'composio', 'arcade'] as const;
type Kind = (typeof KINDS)[number];
const KIND_LABELS: Record<Kind, string> = {
  mcp_http: 'Remote MCP server (URL)', mcp_stdio: 'Local MCP server (command)', openapi: 'REST API (OpenAPI spec)', composio: 'Composio toolkit', arcade: 'Arcade gateway',
};
/** A starting config per kind, so switching kind does not leave the wrong shape behind. */
const KIND_CONFIG: Record<Kind, Record<string, unknown>> = {
  mcp_http: { url: '' }, mcp_stdio: { command: 'npx', args: ['-y', ''] }, openapi: { specUrl: '' }, composio: { entityMode: 'org' }, arcade: { gateway: '' },
};

/** The label an owner sees for a credential: the template's wording, else the raw secret name. */
export const secretLabel = (t: ConnectorTemplate, name: string): string => t.secretHelp?.[name]?.label ?? name;

/** Every credential a template can hold: required first, then optional (an OAuth app secret…). */
const allSecrets = (t: ConnectorTemplate): string[] => [...t.requiredSecrets, ...(t.optionalSecrets ?? [])];

const POPUP = 'popup,width=560,height=720';

/**
 * Open the vendor's sign-in page. The window is opened by the caller inside the click (so it is not
 * blocked) and pointed at the authorization URL once the daemon has prepared it.
 */
export async function signInWith(orgId: string, connectorId: string, popup: Window | null): Promise<void> {
  try {
    const { authorizationUrl } = await api.connectorOAuthStart(orgId, connectorId);
    if (popup && !popup.closed) popup.location.href = authorizationUrl;
    else window.open(authorizationUrl, '_blank', 'noopener');
  } catch (e) {
    popup?.close();
    throw e;
  }
}

/** Sign-in windows report back here; refresh whatever shows sign-in state. */
export function useSignInResult(onResult: (ok: boolean, message: string) => void): void {
  useEffect(() => {
    // The callback page posts on a same-origin BroadcastChannel: the opener link does not survive the
    // vendor's pages under the console's cross-origin opener policy.
    if (typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel('conductor-oauth');
    channel.onmessage = (e: MessageEvent) => {
      const d = e.data as { type?: unknown; ok?: unknown; message?: unknown } | null;
      if (d?.type !== 'conductor-oauth') return;
      onResult(d.ok === true, typeof d.message === 'string' ? d.message : '');
    };
    return () => channel.close();
  }, [onResult]);
}

/** "*delete*" → "delete": tool-name globs as words. */
const globWord = (glob: string) => glob.replace(/\*/g, ' ').replace(/[_-]+/g, ' ').trim().toLowerCase();
export const RISK_TONE = { read: undefined, write: 'info', external_read: 'info', external_write: 'warn', high: 'stop' } as const;

/** Install from the catalog (secrets go to the write-only secret store) or define a custom connector. */
export function InstallConnector({ open, onClose, template }: { open: boolean; onClose: () => void; template?: ConnectorTemplate | null }) {
  return (
    <Modal open={open} onClose={onClose} title={template ? `Install ${template.name}` : 'Add a custom connector'} wide>
      {open ? <InstallBody key={template?.id ?? 'custom'} onClose={onClose} template={template ?? null} /> : null}
    </Modal>
  );
}

function InstallBody({ onClose, template }: { onClose: () => void; template: ConnectorTemplate | null }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const [name, setName] = useState(template?.name ?? '');
  const [scope, setScope] = useState<'org' | 'dept'>('org');
  const [deptId, setDeptId] = useState('');
  const [kind, setKind] = useState<Kind>('mcp_http');
  const [config, setConfig] = useState<Record<string, unknown>>(template?.config ?? { url: '' });
  const [authRef, setAuthRef] = useState('');
  const [secrets, setSecrets] = useState<Record<string, string>>({});

  const signIn = template ? usesSignIn(template) : false;
  const install = useAction(async (popup: Window | null) => {
    const target = { scope, scopeId: scope === 'dept' ? deptId : null };
    if (!template) {
      // Return the connector: the sheet closes only on a value, so a bare return left it open after a success.
      popup?.close();
      return api.installConnector(org.id, { name: name.trim(), kind, config, authRef: authRef.trim() || null, ...target });
    }
    const connector = await api.installConnectorFromTemplate(org.id, { templateId: template.id, name: name.trim(), config, ...target });
    // Secret values travel only through the write-only secrets API, under the connector's own reference.
    const missing: string[] = [];
    for (const secret of allSecrets(template)) {
      const value = secrets[secret]?.trim();
      if (value && connector.authRef) await api.putSecret(`${connector.authRef}/${secret}`, value);
      else if (template.requiredSecrets.includes(secret)) missing.push(secret);
    }
    if (missing.length) toast(`Installed, but still missing: ${missing.map((m) => secretLabel(template, m)).join(', ')}. Add them from the connector's row.`, 'info');
    const apiKeyRef = (template.config.auth as { apiKeyRef?: string } | undefined)?.apiKeyRef;
    if (signIn && apiKeyRef && secrets[apiKeyRef]?.trim()) {
      popup?.close(); // an API key was given: it works without signing in
    } else if (signIn) {
      // Installed either way; a sign-in that cannot start yet (no OAuth app ID…) is finished from the connector's row.
      await signInWith(org.id, connector.id, popup).catch((e: unknown) => toast(`Installed. Sign in from its row: ${e instanceof Error ? e.message : String(e)}`, 'info'));
    }
    return connector;
  }, { invalidate: [k(org.id, 'connector')], success: 'Connector installed' });

  return (
    <FormShell
      // The sign-in window must open inside the click, or the browser blocks it.
      onSubmit={() => void install.run(signIn ? window.open('', 'conductor-oauth', POPUP) : null).then((r) => r !== undefined && onClose())}
      onCancel={onClose} busy={install.busy} error={install.error} submitLabel={signIn ? `Install and sign in with ${template?.name ?? ''}` : 'Install connector'}>
      {template ? <TemplateIntro template={template} /> : <p className="dim">Any MCP server or REST API works. Credentials go to the secret store; agents get only the tools you grant them.</p>}
      <div className="form-grid">
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} /></Field>
        {!template ? (
          <Field label="Kind"><select value={kind} onChange={(e) => {
            const next = e.target.value as Kind;
            // Swap the starter shape only while the owner has not typed their own config.
            if (JSON.stringify(config) === JSON.stringify(KIND_CONFIG[kind])) setConfig(KIND_CONFIG[next]);
            setKind(next);
          }}>{KINDS.map((x) => <option key={x} value={x}>{KIND_LABELS[x]}</option>)}</select></Field>
        ) : null}
        <Field label="Installed for">
          <Segmented label="Scope" value={scope} onChange={setScope} options={[{ value: 'org', label: 'Whole organization' }, { value: 'dept', label: 'One department' }]} />
        </Field>
        {scope === 'dept' ? (
          <Field label="Department"><select value={deptId} onChange={(e) => setDeptId(e.target.value)} required><option value="">Choose</option>{dir.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></Field>
        ) : null}
      </div>
      {template && !allSecrets(template).length ? (
        <p className="note"><Icon name={access(template).icon} size={12} /> {access(template).hint}</p>
      ) : null}
      {template && allSecrets(template).length > 0 ? (
        <fieldset>
          <legend>Credentials</legend>
          {signIn ? <p className="muted"><Icon name="link" size={12} /> After installing, you sign in with {template.name} in a new window.</p> : null}
          <p className="muted"><Icon name="lock" size={12} /> Stored in the Mac's secret store. They are write-only: this console can replace them but never read them back.</p>
          <div className="stack">
            {allSecrets(template).map((s) => {
              const help = template.secretHelp?.[s];
              const optional = !template.requiredSecrets.includes(s);
              return (
                <Field key={s} label={`${help?.label ?? s}${optional ? ' (optional)' : ''}`} hint={<>{help?.help ? <>{help.help} </> : null}<code className="secret-name">{s}</code>{help?.url ? <> · <a href={help.url} target="_blank" rel="noreferrer noopener">Get one<Icon name="external" size={11} /></a></> : null}</>}>
                  <input type="password" autoComplete="off" value={secrets[s] ?? ''} onChange={(e) => setSecrets({ ...secrets, [s]: e.target.value })} spellCheck={false} />
                </Field>
              );
            })}
          </div>
        </fieldset>
      ) : null}
      {template?.configFields?.length ? (
        <fieldset>
          <legend>Settings</legend>
          <div className="stack">
            {template.configFields.map((f) => (
              <Field key={f.key} label={f.label} hint={f.help}>
                <input value={typeof config[f.key] === 'string' ? (config[f.key] as string) : ''} onChange={(e) => setConfig(withField(config, f.key, e.target.value))}
                  required={f.required && !(f.unless && config[f.unless] !== undefined)} placeholder={f.placeholder} autoCapitalize="none" spellCheck={false} />
              </Field>
            ))}
          </div>
        </fieldset>
      ) : null}
      {!template ? <Field label="Credential secret (optional)" hint="Name of a stored secret holding the API key or token."><input value={authRef} onChange={(e) => setAuthRef(e.target.value)} placeholder={`org/${org.slug}/connector/my-server`} autoCapitalize="none" spellCheck={false} /></Field> : null}
      {template ? (
        <details>
          <summary>Advanced configuration (JSON)</summary>
          <JsonField label="Configuration (non-secret)" value={config} onChange={setConfig} hint="The template defaults are usually right." />
        </details>
      ) : <JsonField label="Configuration (non-secret)" value={config} onChange={setConfig} hint={'For example {"url": "https://mcp.example.com/mcp"} or {"command": "npx", "args": ["-y", "some-mcp-server"]}.'} />}
      {template?.suggestedPolicies && Object.keys(template.suggestedPolicies).length ? (
        <div className="policy-preview">
          <span className="muted"><Icon name="policy" size={12} /> When granted, agents ask you first before tools that</span>
          {[...new Set(Object.entries(template.suggestedPolicies).filter(([, p]) => p === 'ask').map(([glob]) => globWord(glob)))].map((w) => <Chip key={w}>{w}</Chip>)}
        </div>
      ) : null}
    </FormShell>
  );
}

/** Logo, maintainer, where it runs and the setup guide: what the owner wants to know before pasting a key. */
function TemplateIntro({ template }: { template: ConnectorTemplate }) {
  const where = hosting(template);
  return (
    <div className="install-intro">
      <BrandMark templateId={template.id} name={template.name} size={48} />
      <div className="grow stack-sm">
        <p>{template.description}</p>
        <div className="row row-tight">
          <Chip>{categoryLabel(template.category)}</Chip>
          {template.maintainer === 'official' ? <Chip tone="go"><Icon name="check" size={11} />Official server</Chip> : null}
          {template.maintainer === 'community' ? <Chip tone="warn">Community server</Chip> : null}
          <span className="cat-tag" title={where.hint}><Icon name={template.kind === 'mcp_stdio' ? 'disk' : 'browser'} size={11} />{where.label}</span>
          {template.docsUrl ? <a className="install-docs" href={template.docsUrl} target="_blank" rel="noreferrer noopener"><Icon name="docs" size={12} />Setup guide</a> : null}
        </div>
        <p className="field-hint">{where.hint}</p>
      </div>
    </div>
  );
}

/** Set or clear one config key (an emptied field is removed, so the connector falls back to its default). */
function withField(config: Record<string, unknown>, key: string, value: string): Record<string, unknown> {
  const next = { ...config };
  if (value.trim()) next[key] = value.trim();
  else delete next[key];
  return next;
}

/** Account-specific settings of a template connector (an Arcade gateway slug…), editable after install. */
export function ConnectorSettings({ connector, template }: { connector: Connector; template: ConnectorTemplate }) {
  const { org } = useOrg();
  const fields = template.configFields ?? [];
  const current = (key: string): string => {
    const v = connector.config[key];
    // The old Arcade template filled in a placeholder gateway; show it as unset.
    return typeof v === 'string' && !(connector.kind === 'arcade' && key === 'gateway' && v === 'default') ? v : '';
  };
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const save = useAction(async () => {
    let config = { ...connector.config };
    for (const f of fields) config = withField(config, f.key, draft[f.key] ?? current(f.key));
    await api.updateConnector(org.id, connector.id, { config });
    setEditing(false);
  }, { invalidate: [k(org.id, 'connector')], success: 'Settings saved' });
  if (!fields.length) return null;
  const missing = fields.some((f) => f.required && !current(f.key) && !(f.unless && connector.config[f.unless] !== undefined));
  if (!editing) {
    return (
      <ul className="tool-list">
        <li>
          <div className="grow">
            {fields.map((f) => <span key={f.key} className="row row-tight"><span className="muted">{f.label}:</span> {current(f.key) ? <code>{current(f.key)}</code> : <Chip tone={f.required ? 'stop' : undefined}>{f.required ? 'Not set' : 'Not set (default)'}</Chip>}</span>)}
          </div>
          <Button small variant={missing ? 'primary' : undefined} onClick={() => { setDraft(Object.fromEntries(fields.map((f) => [f.key, current(f.key)]))); setEditing(true); }}>{missing ? 'Set up' : 'Edit settings'}</Button>
        </li>
      </ul>
    );
  }
  return (
    <form className="stack connector-settings" onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); void save.run(); }}>
      {fields.map((f) => (
        <Field key={f.key} label={f.label} hint={f.help}>
          <input value={draft[f.key] ?? ''} onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })} placeholder={f.placeholder}
            required={f.required && !(f.unless && connector.config[f.unless] !== undefined)} autoCapitalize="none" spellCheck={false} autoFocus={f === fields[0]} />
        </Field>
      ))}
      <div className="row">
        <Button icon="check" small type="submit" variant="primary" busy={save.busy}>Save</Button>
        <Button small onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form>
  );
}

/** Tools the connector exposes upstream. Changed schemas are quarantined until re-trusted. */
export function ConnectorTools({ connector }: { connector: Connector }) {
  const { org } = useOrg();
  const key = k(org.id, 'connector', connector.id, 'tools');
  const tools = useQuery(key, () => api.connectorTools(org.id, connector.id));
  const retrust = useAction((tool: string) => api.retrustTool(org.id, connector.id, tool), { invalidate: [key], success: 'Tool re-trusted' });
  return (
    <Load q={tools} lines={2} empty={<Empty icon="connectors" title="This connector exposes no tools" />}>
      {(list) => (
        <ul className="tool-list">
          {list.map((t) => (
            <li key={t.name} className={t.quarantined ? 'tool-quarantined' : ''}>
              <div className="grow">
                <code>{t.name}</code> {RISK_TONE[t.risk] ? <Chip tone={RISK_TONE[t.risk]}>{humanize(t.risk)}</Chip> : <Chip>{humanize(t.risk)}</Chip>}
                {t.quarantined ? <Chip tone="stop">Changed upstream</Chip> : null}
                <span className="field-hint">{t.description}</span>
              </div>
              {t.quarantined ? <Button icon="check" small busy={retrust.busy} onClick={() => void retrust.run(t.name)}>Re-trust</Button> : null}
            </li>
          ))}
        </ul>
      )}
    </Load>
  );
}

/** Presence of each credential a template-installed connector needs, with a write-only setter. */
export function ConnectorSecrets({ connector, template }: { connector: Connector; template: ConnectorTemplate }) {
  const { org } = useOrg();
  const refs = allSecrets(template).map((s) => ({ name: s, ref: `${connector.authRef}/${s}`, optional: !template.requiredSecrets.includes(s) }));
  const key = k(org.id, 'connector', connector.id, 'secrets');
  const status = useQuery(connector.authRef && refs.length ? key : null, () => Promise.all(refs.map((r) => api.secretExists(r.ref))));
  const [editing, setEditing] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const save = useAction(async (ref: string) => {
    await api.putSecret(ref, value);
    setEditing(null);
    setValue('');
  }, { invalidate: [key], success: 'Credential stored' });
  if (!connector.authRef || refs.length === 0) return null;
  const missing = status.data ? refs.filter((r, i) => !r.optional && !status.data![i]?.exists) : [];
  return (
    <>
    {missing.length ? <p className="note note-stop">Agents cannot use {connector.name} until {missing.length === 1 ? 'its' : 'these'} {missing.length === 1 ? 'credential is' : 'credentials are'} set: {missing.map((r) => secretLabel(template, r.name)).join(', ')}.</p> : null}
    <ul className="tool-list">
      {refs.map((r, i) => (
        <li key={r.ref}>
          <div className="grow"><span>{secretLabel(template, r.name)}</span> <code className="secret-name">{r.name}</code> {status.data ? <Chip tone={status.data[i]?.exists ? 'go' : r.optional ? undefined : 'stop'}>{status.data[i]?.exists ? 'Stored' : r.optional ? 'Optional' : 'Missing'}</Chip> : null}</div>
          {editing === r.ref ? (
            <form className="row" onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (value) void save.run(r.ref); }}>
              <input type="password" aria-label={`New value for ${r.name}`} autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} style={{ width: 180 }} autoFocus />
              <Button icon="lock" small type="submit" variant="primary" busy={save.busy} disabled={!value}>Store</Button>
              <Button small onClick={() => setEditing(null)}>Cancel</Button>
            </form>
          ) : <Button small onClick={() => { setEditing(r.ref); setValue(''); }}>{status.data?.[i]?.exists ? 'Replace' : 'Set'}</Button>}
        </li>
      ))}
    </ul>
    </>
  );
}

/** Sign-in state of an OAuth connector, with Sign in / Sign in again / Sign out. */
export function ConnectorSignIn({ connector, template }: { connector: Connector; template?: ConnectorTemplate }) {
  const { org } = useOrg();
  const key = k(org.id, 'connector', connector.id, 'oauth');
  const status = useQuery(key, () => api.connectorOAuthStatus(org.id, connector.id));
  const inv = { invalidate: [key, k(org.id, 'connector', connector.id, 'tools'), k(org.id, 'connectors')] };
  const start = useAction((popup: Window | null) => signInWith(org.id, connector.id, popup), {});
  const signOut = useAction(() => api.connectorOAuthSignOut(org.id, connector.id), { ...inv, success: `Signed out of ${connector.name}` });
  // The page announces the outcome once; each row only refreshes its own state.
  useSignInResult(useCallback(() => invalidate(key, k(org.id, 'connector', connector.id, 'tools'), k(org.id, 'connectors')), [key, org.id, connector.id]));
  const vendor = template?.name ?? connector.name;
  const signedIn = status.data?.signedIn;
  return (
    <ul className="tool-list">
      <li>
        <div className="grow">
          <span>Sign-in with {vendor}</span>{' '}
          {status.data ? <Chip tone={signedIn ? 'go' : 'stop'}>{signedIn ? (status.data.refreshable ? 'Signed in, renews itself' : 'Signed in') : 'Not signed in'}</Chip> : null}
          {!signedIn && status.data ? <span className="field-hint">Agents cannot use {connector.name} until you sign in.</span> : null}
        </div>
        <div className="row row-tight">
          <Button small icon="link" variant={signedIn ? undefined : 'primary'} busy={start.busy} onClick={() => void start.run(window.open('', 'conductor-oauth', POPUP))}>{signedIn ? 'Sign in again' : 'Sign in'}</Button>
          {signedIn ? <Button small variant="quiet" busy={signOut.busy} onClick={() => void signOut.run()}>Sign out</Button> : null}
        </div>
      </li>
    </ul>
  );
}
