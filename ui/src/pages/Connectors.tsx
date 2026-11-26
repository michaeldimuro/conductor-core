import { useCallback, useState } from 'react';
import { BrandMark, CatalogBrowser, categoryLabel, hosting, usesSignIn } from '../components/catalog.js';
import { toast } from '../lib/toast.js';
import { ConnectorSecrets, ConnectorSettings, ConnectorSignIn, ConnectorTools, InstallConnector, useCatalog, useConnectors, useSignInResult } from '../components/connectors.js';
import { Button, Chip, ConfirmButton, Empty, Load, PageHead, Panel, Status } from '../components/ui.js';
import { api } from '../lib/api.js';
import type { Connector, ConnectorTemplate } from '../lib/api.js';
import { k, useDirectory, useOrg } from '../lib/org.js';
import { Icon } from '../components/icons.js';
import { useAction } from '../lib/query.js';

const needsAttention = (c: Connector) => c.status === 'error' || !!c.lastError;

function ConnectorRow({ connector, template, expanded, onToggle }: { connector: Connector; template?: ConnectorTemplate; expanded: boolean; onToggle: () => void }) {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const inv = { invalidate: [k(org.id, 'connector')] };
  const setStatus = useAction((status: 'active' | 'disabled') => api.updateConnector(org.id, connector.id, { status }), inv);
  const remove = useAction(() => api.removeConnector(org.id, connector.id), { ...inv, success: `Removed ${connector.name}` });
  return (
    <li className="connector">
      <div className="connector-head">
        <div className="grow">
          <div className="row connector-title">
            <BrandMark templateId={connector.templateId} name={template?.name ?? connector.name} size={32} />
            <div className="grow">
              <div className="row row-tight"><strong>{connector.name}</strong><Status value={connector.status} /></div>
              <span className="cat-card-meta">
                {template ? categoryLabel(template.category) : 'Custom connector'} · <span title={hosting(connector).hint}>{hosting(connector).label}</span>
                {template?.docsUrl ? <> · <a href={template.docsUrl} target="_blank" rel="noreferrer noopener">Docs<Icon name="external" size={11} /></a></> : null}
              </span>
            </div>
            <Chip>{connector.scope === 'dept' ? (dir.dept(connector.scopeId)?.name ?? 'Department') : 'Whole organization'}</Chip>
          </div>
          {connector.lastError ? <p className="note note-stop">{connector.lastError}</p> : null}
          {connector.toolAllowlist ? <p className="muted">Limited to {connector.toolAllowlist.length} tools at install level.</p> : null}
        </div>
        <div className="row row-tight">
          <Button small onClick={onToggle} aria-expanded={expanded}>{expanded ? 'Hide tools' : 'Show tools'}</Button>
          {connector.status === 'disabled'
            ? <Button icon="check" small busy={setStatus.busy} onClick={() => void setStatus.run('active')}>Enable</Button>
            : <Button icon="pause" small busy={setStatus.busy} onClick={() => void setStatus.run('disabled')}>Disable</Button>}
          <ConfirmButton icon="remove" small variant="quiet" danger label="Remove" title={`Remove ${connector.name}`} confirmLabel="Remove connector" message="Every agent loses access to this connector and its grants are deleted." onConfirm={() => remove.run()} />
        </div>
      </div>
      {template ? <ConnectorSettings connector={connector} template={template} /> : null}
      {usesSignIn(connector) ? <ConnectorSignIn connector={connector} template={template} /> : null}
      {template ? <ConnectorSecrets connector={connector} template={template} /> : null}
      {expanded ? <ConnectorTools connector={connector} /> : null}
    </li>
  );
}

export function Connectors() {
  const { org } = useOrg();
  const installed = useConnectors(org.id);
  const catalog = useCatalog();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [install, setInstall] = useState<{ template: ConnectorTemplate | null } | null>(null);
  const toggle = (id: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  // Sign-in windows report back once; rows refresh themselves.
  useSignInResult(useCallback((ok: boolean, message: string) => toast(message || (ok ? 'Signed in' : 'Sign-in failed'), ok ? 'ok' : 'error'), []));
  const list = installed.data ?? [];
  const bad = list.filter(needsAttention).length;
  return (
    <div className="page">
      <PageHead icon="connectors" eyebrow="Tool gateway" title="Connectors" sub="Tools agents reach through the Conductor gateway. Install here, then grant each agent only the tools it needs from its Connectors tab." actions={<Button icon="add" onClick={() => setInstall({ template: null })}>Add a custom connector</Button>} />
      <Panel icon="installed" title={bad ? `Installed · ${bad} need attention` : 'Installed'} flush actions={list.length ? <Button icon="refresh" small onClick={() => setExpanded(new Set(list.map((c) => c.id)))}>Check all for changed tools</Button> : null}>
        <Load q={installed} empty={<p className="panel-body muted">Nothing installed yet. Pick a tool below; agents only get the tools you grant them.</p>}>
          {(rows) => (
            <ul className="connectors">
              {[...rows].sort((x, y) => Number(needsAttention(y)) - Number(needsAttention(x))).map((c) => <ConnectorRow key={c.id} connector={c} template={catalog.data?.find((t) => t.id === c.templateId)} expanded={expanded.has(c.id)} onToggle={() => toggle(c.id)} />)}
            </ul>
          )}
        </Load>
      </Panel>
      <Load q={catalog} empty={<Empty icon="catalog" title="The catalog is empty" />}>
        {(all) => (
          <CatalogBrowser templates={all} installedIds={new Set(list.map((c) => c.templateId))} onInstall={(t) => setInstall({ template: t })}
            searchLabel="Search the catalog" onCustom={() => setInstall({ template: null })} />
        )}
      </Load>
      <InstallConnector open={install !== null} onClose={() => setInstall(null)} template={install?.template} />
    </div>
  );
}
