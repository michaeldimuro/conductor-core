import { useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { ConnectorCategory, ConnectorTemplate } from '../lib/api.js';
import { brandFor, glyphOn, monogram, neutralHex } from '../lib/brands.js';
import { Icon } from './icons.js';
import { Button, Chip, Empty } from './ui.js';

/** Catalog sections, in the order the owner meets them. */
export const CATEGORY_LABELS: Record<ConnectorCategory, string> = {
  toolkit: 'App toolkits', automation: 'Automation', dev: 'Developer tools', cloud: 'Cloud & hosting', data: 'Databases',
  observability: 'Monitoring', search: 'Search & web', ai: 'AI & media', productivity: 'Work management',
  design: 'Design & sites', comms: 'Messaging', support: 'Customer support', sales: 'Sales & CRM', payments: 'Payments',
  memory: 'Agent memory', other: 'Other',
};
const ORDER = Object.keys(CATEGORY_LABELS) as ConnectorCategory[];
export const categoryLabel = (c: string): string => CATEGORY_LABELS[c as ConnectorCategory] ?? c;

/** Where the server runs, in words: the transport matters less to an owner than what it needs on this Mac. */
export function hosting(t: Pick<ConnectorTemplate, 'kind' | 'config'>): { label: string; hint: string } {
  switch (t.kind) {
    case 'mcp_http': return { label: 'Remote', hint: 'Hosted by the vendor. Conductor connects over HTTPS; nothing runs on this Mac.' };
    case 'mcp_stdio': {
      const cmd = typeof t.config.command === 'string' ? t.config.command : 'a local command';
      return { label: 'Runs on this Mac', hint: `Started on this Mac with ${cmd}${cmd === 'npx' ? ' (needs Node.js)' : cmd === 'uvx' ? ' (needs uv)' : ''}.` };
    }
    case 'composio':
    case 'arcade': return { label: 'Hosted toolkit', hint: 'Many apps behind one hosted gateway, with sign-ins handled by the toolkit.' };
    case 'openapi': return { label: 'REST API', hint: 'An OpenAPI description turned into tools.' };
    default: return { label: 'Built in', hint: 'Part of Conductor.' };
  }
}

/** Whether this template uses OAuth sign-in (a remote server with `auth.type: oauth`). */
export const usesSignIn = (t: Pick<ConnectorTemplate, 'config'>): boolean => (t.config.auth as { type?: string } | undefined)?.type === 'oauth';

/** How the owner grants access, in words: what they will be asked for at install. */
export function access(t: ConnectorTemplate): { label: string; hint: string; icon: 'key' | 'link' | 'check' } {
  if (usesSignIn(t)) {
    const key = (t.config.auth as { apiKeyRef?: string } | undefined)?.apiKeyRef;
    if (key) return { label: 'Sign in or API key', hint: `Sign in with ${t.name} in a new window, or paste ${t.secretHelp?.[key]?.label ?? key} instead.`, icon: 'link' };
    const ownApp = t.requiredSecrets.length > 0 || (t.configFields ?? []).some((f) => f.key === 'oauthClientId');
    return { label: 'Sign in', hint: ownApp ? `You sign in with ${t.name} through an OAuth app you create in its developer console.` : `You sign in with ${t.name} in a new window; nothing to paste.`, icon: 'link' };
  }
  if (t.kind === 'composio' && typeof t.config.toolkit === 'string') return { label: 'Via Composio', hint: 'Needs a Composio project API key; you sign in to the app through Composio.', icon: 'key' };
  if (!t.requiredSecrets.length) return { label: 'No key needed', hint: 'Works without any credential.', icon: 'check' };
  const names = t.requiredSecrets.map((s) => t.secretHelp?.[s]?.label ?? s).join(', ');
  return { label: t.requiredSecrets.length > 1 ? `${t.requiredSecrets.length} credentials` : 'API key', hint: `Needs: ${names}`, icon: 'key' };
}

/** The vendor's logo on its brand color, or a monogram when no mark is published. */
export function BrandMark({ templateId, name, size = 28 }: { templateId?: string | null; name: string; size?: number }) {
  const brand = brandFor(templateId, name);
  const hex = brand?.hex ?? neutralHex(name);
  const style = { '--brand': hex, '--brand-ink': glyphOn(hex), '--mark': `${size}px`, ...(brand?.scale ? { '--mark-scale': brand.scale } : {}) } as CSSProperties;
  return (
    <span className="brand-mark" style={style} aria-hidden="true">
      {brand?.path
        ? <svg viewBox="0 0 24 24" focusable="false"><path d={brand.path} /></svg>
        : <span className="brand-mono">{monogram(brand?.title ?? name)}</span>}
    </span>
  );
}

export function CatalogCard({ t, installed, recommended, onInstall }: { t: ConnectorTemplate; installed: boolean; recommended?: boolean; onInstall: () => void }) {
  const where = hosting(t);
  const how = access(t);
  return (
    <li className={`cat-card${recommended ? ' cat-card-rec' : ''}${installed ? ' cat-card-installed' : ''}`}>
      <div className="cat-card-head">
        <BrandMark templateId={t.id} name={t.name} size={40} />
        <div className="grow cat-card-title">
          <strong className="truncate">{t.name}</strong>
          <span className="cat-card-meta">
            {categoryLabel(t.category)}
            {t.maintainer === 'official' ? <span className="cat-official" title="Built and maintained by the vendor"><Icon name="check" size={11} />Official</span> : null}
            {t.maintainer === 'community' ? <span title="A widely used community project, not the vendor's own server">Community</span> : null}
          </span>
        </div>
        {recommended ? <Chip tone="info">For you</Chip> : null}
      </div>
      <p className="muted cat-card-desc">{t.description}</p>
      <div className="row row-tight cat-card-foot">
        <span className="cat-tag" title={where.hint}><Icon name={t.kind === 'mcp_stdio' ? 'disk' : 'browser'} size={11} />{where.label}</span>
        <span className="cat-tag" title={how.hint}><Icon name={how.icon} size={11} />{how.label}</span>
        <span className="grow" />
        {installed
          ? <span className="status status-go"><Icon name="check" size={14} />Installed</span>
          : <Button small icon="add" onClick={onInstall} aria-label={`Install ${t.name}`}>Install</Button>}
      </div>
    </li>
  );
}

interface BrowserProps {
  templates: ConnectorTemplate[];
  installedIds: Set<string | null>;
  onInstall: (t: ConnectorTemplate) => void;
  /** Accessible name of the search box. */
  searchLabel: string;
  recommended?: Set<string>;
  heading?: ReactNode;
  /** Extra toolbar control, e.g. "Custom MCP server". */
  action?: ReactNode;
  /** Offered when a search finds nothing. */
  onCustom?: () => void;
}

const matches = (t: ConnectorTemplate, needle: string) =>
  `${t.name} ${t.id} ${t.description} ${categoryLabel(t.category)} ${t.category}`.toLowerCase().includes(needle);

/**
 * Search, category filter with counts, popular picks, and the catalog grouped
 * by category. A search or a filter flattens it into one result grid.
 */
export function CatalogBrowser({ templates, installedIds, onInstall, searchLabel, recommended, heading, action, onCustom }: BrowserProps) {
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState<string>('');
  const needle = search.trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const t of templates) counts.set(t.category, (counts.get(t.category) ?? 0) + 1);
  const cats = ORDER.filter((c) => counts.has(c)).concat([...counts.keys()].filter((c) => !ORDER.includes(c as ConnectorCategory)) as ConnectorCategory[]);
  const shown = templates.filter((t) => (!category || t.category === category) && (!needle || matches(t, needle)));
  const browsing = !needle && !category;
  const featured = browsing ? templates.filter((t) => t.featured) : [];
  const card = (t: ConnectorTemplate) => <CatalogCard key={t.id} t={t} recommended={recommended?.has(t.id)} installed={installedIds.has(t.id)} onInstall={() => onInstall(t)} />;
  return (
    <section className="stack catalog-browser">
      <div className="setup-toolbar">
        <h2 className="section-title grow"><Icon name="catalog" size={15} />{heading ?? 'Add a tool'} <span className="count-pill">{templates.length}</span></h2>
        <input className="toolbar-search" type="search" data-search placeholder={`Search ${templates.length} connectors`} aria-label={searchLabel} value={search} onChange={(e) => setSearch(e.target.value)} />
        {action}
      </div>
      {cats.length > 1 ? (
        <div className="filter-chips scroll-chips" role="group" aria-label="Category">
          <button type="button" aria-pressed={!category} onClick={() => setCategory('')}>All <span className="chip-count">{templates.length}</span></button>
          {cats.map((c) => (
            <button key={c} type="button" aria-pressed={category === c} onClick={() => setCategory(category === c ? '' : c)}>
              {categoryLabel(c)} <span className="chip-count">{counts.get(c)}</span>
            </button>
          ))}
        </div>
      ) : null}
      {!shown.length ? (
        <Empty icon="search" title={`Nothing matches “${search.trim() || categoryLabel(category)}”`}>
          {onCustom ? <p>Any MCP server works: <Button small variant="quiet" icon="add" onClick={onCustom}>Add it as a custom connector</Button></p> : null}
        </Empty>
      ) : browsing ? (
        <div className="stack-lg">
          {featured.length ? (
            <div className="stack">
              <h3 className="cat-group-title"><Icon name="spark" size={13} />Popular</h3>
              <ul className="cat-grid">{featured.map(card)}</ul>
            </div>
          ) : null}
          {cats.map((c) => {
            const group = templates.filter((t) => t.category === c && !t.featured);
            return group.length ? (
              <div key={c} className="stack">
                <h3 className="cat-group-title">{categoryLabel(c)}</h3>
                <ul className="cat-grid">{group.map(card)}</ul>
              </div>
            ) : null;
          })}
        </div>
      ) : (
        <>
          <p className="field-hint" aria-live="polite">{shown.length} {shown.length === 1 ? 'connector' : 'connectors'}{category ? ` in ${categoryLabel(category)}` : ''}{needle ? ` matching “${search.trim()}”` : ''}</p>
          <ul className="cat-grid">{shown.map(card)}</ul>
        </>
      )}
    </section>
  );
}
