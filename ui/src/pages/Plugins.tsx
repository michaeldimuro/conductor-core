import { useState } from 'react';
import { Icon } from '../components/icons.js';
import { Markdown } from '../components/markdown.js';
import { Button, Check, Chip, ConfirmButton, Field, FormShell, Load, Modal, PageHead, Panel, Segmented, Status } from '../components/ui.js';
import { api } from '../lib/api.js';
import type { PluginDto } from '../lib/api.js';
import { ago } from '../lib/format.js';
import { k, useDirectory, useOrg, type Directory } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';

type Mode = PluginDto['access']['mode'];
const KIND_LABEL: Record<PluginDto['manifest']['kind'], string> = { builtin: 'Built into Conductor', system: 'Program on this Mac', external: 'Installed from upstream' };
const GROUPS: ReadonlyArray<{ kind: PluginDto['manifest']['kind']; title: string; icon: 'installed' | 'server' | 'catalog' }> = [
  { kind: 'external', title: 'From upstream', icon: 'catalog' },
  { kind: 'system', title: 'On this Mac', icon: 'server' },
  { kind: 'builtin', title: 'Built into Conductor', icon: 'installed' },
];

function versionLine(p: PluginDto): string {
  if (p.manifest.kind === 'builtin') return p.installedVersion ? `v${p.installedVersion} · updates with Conductor` : 'Updates with Conductor';
  if (!p.installedVersion) return p.latestVersion ? `Latest ${p.latestVersion}` : 'Not installed';
  return `${p.installedVersion}${p.updateAvailable ? ` → ${p.latestVersion} available` : ' · up to date'}${p.checkedAt ? ` · checked ${ago(p.checkedAt)}` : ''}`;
}

function AccessEditor({ plugin, dir }: { plugin: PluginDto; dir: Directory }) {
  const { org } = useOrg();
  const [mode, setMode] = useState<Mode>(plugin.access.mode);
  const [picked, setPicked] = useState<Set<string>>(new Set(plugin.access.agentIds));
  const dirty = mode !== plugin.access.mode || (mode === 'agents' && [...picked].sort().join() !== [...plugin.access.agentIds].sort().join());
  const save = useAction(() => api.setPluginAccess(org.id, plugin.id, { mode, agentIds: [...picked] }), { invalidate: [k(org.id, 'plugins')], success: `Saved who can use ${plugin.manifest.name}` });
  const toggle = (id: string, on: boolean) => setPicked((prev) => {
    const next = new Set(prev);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  return (
    <div className="grant plugin-access">
      <div className="row">
        <Segmented small label="Who can use it" value={mode} onChange={setMode} options={[{ value: 'all', label: 'Every agent' }, { value: 'agents', label: 'Chosen agents' }, { value: 'off', label: 'Nobody' }]} />
        <span className="grow" />
        <Button small variant="primary" disabled={!dirty} busy={save.busy} onClick={() => void save.run()}>Save</Button>
      </div>
      {mode === 'agents' ? (
        <div className="plugin-agents">
          {dir.staff.length === 0 ? <p className="muted">No agents yet.</p> : dir.staff.map((a) => (
            <Check key={a.id} label={`${a.name} · ${a.role}`} checked={picked.has(a.id)} onChange={(v) => toggle(a.id, v)} />
          ))}
        </div>
      ) : null}
      {plugin.manifest.kind !== 'external' && mode === 'all' && plugin.skillNames.length ? (
        <p className="muted">Its skills ({plugin.skillNames.join(', ')}) join an agent only when it is chosen by name.</p>
      ) : null}
    </div>
  );
}

function Changes({ plugin }: { plugin: PluginDto }) {
  const d = plugin.diff;
  if (!d) return null;
  return (
    <details className="plugin-diff">
      <summary>
        What changed upstream: {d.from ?? 'not installed'} → {d.to}
        {d.commits !== null ? ` · ${d.commits} commits` : ''}{d.filesChanged !== null ? ` · ${d.filesChanged} files` : ''}
      </summary>
      {d.compareUrl ? <p><a href={d.compareUrl} target="_blank" rel="noreferrer noopener">Full diff on GitHub<Icon name="external" size={11} /></a></p> : null}
      {d.releases.map((r) => (
        <div key={r.tag} className="plugin-release">
          <strong><a href={r.url} target="_blank" rel="noreferrer noopener">{r.name}</a></strong>
          {r.publishedAt ? <span className="muted"> · {new Date(r.publishedAt).toLocaleDateString()}</span> : null}
          {r.body ? <Markdown text={r.body} className="plugin-notes" /> : null}
        </div>
      ))}
      {d.commitSubjects.length ? (
        <>
          <p className="muted">Recent commits</p>
          <ul className="plugin-commits">{d.commitSubjects.map((c, i) => <li key={i}>{c}</li>)}</ul>
        </>
      ) : null}
    </details>
  );
}

function PluginRow({ plugin, dir }: { plugin: PluginDto; dir: Directory }) {
  const { org } = useOrg();
  const inv = { invalidate: [k(org.id, 'plugins')] };
  const m = plugin.manifest;
  const install = useAction(() => api.installPlugin(org.id, plugin.id), { ...inv, success: plugin.installedVersion ? `Updating ${m.name}` : `Installing ${m.name}` });
  const check = useAction(() => api.checkPlugins(org.id, [plugin.id]), { ...inv, success: `Checked ${m.name}` });
  const remove = useAction(() => api.removePlugin(org.id, plugin.id), { ...inv, success: `Removed ${m.name}` });
  const [showAccess, setShowAccess] = useState(false);
  const installing = plugin.status === 'installing';
  const canInstall = m.kind === 'external' || (m.kind === 'system' && m.install?.type === 'brew');
  const who = plugin.access.mode === 'all' ? 'Every agent' : plugin.access.mode === 'off' ? 'Nobody' : plugin.access.agentIds.length
    ? plugin.access.agentIds.map((id) => dir.agent(id)?.name ?? 'Unknown agent').join(', ') : 'No agents yet';
  return (
    <li className="connector">
      <div className="connector-head">
        <div className="grow">
          <div className="row row-tight">
            <strong>{m.name}</strong>
            <Status value={installing ? 'running' : plugin.status === 'installed' ? 'active' : plugin.status === 'failed' ? 'error' : 'draft'} label={installing ? 'Installing…' : plugin.status === 'installed' ? 'Installed' : plugin.status === 'failed' ? 'Failed' : 'Not installed'} />
            {plugin.updateAvailable ? <Chip tone="warn">Update {plugin.latestVersion}</Chip> : null}
            {plugin.custom ? <Chip>Yours</Chip> : null}
          </div>
          <span className="cat-card-meta">
            {KIND_LABEL[m.kind]} · {versionLine(plugin)}
            {m.license ? ` · ${m.license}` : ''}
            <a href={m.homepage} target="_blank" rel="noreferrer noopener">{m.repo ?? 'Website'}<Icon name="external" size={11} /></a>
          </span>
          <p>{m.summary}</p>
          {plugin.error ? <p className={`note ${plugin.status === 'failed' ? 'note-stop' : ''}`}>{plugin.error}</p> : null}
          <div className="row row-tight plugin-meta">
            <Chip>{who}</Chip>
            {m.bins?.length ? <span className="muted">Commands: {m.bins.join(', ')}</span> : null}
            {plugin.skillNames.length ? <span className="muted">Skills: {plugin.skillNames.join(', ')}</span> : null}
          </div>
        </div>
        <div className="row row-tight">
          {canInstall && (plugin.status !== 'installed' || plugin.updateAvailable) ? (
            <Button icon={plugin.installedVersion ? 'refresh' : 'download'} small variant="primary" busy={installing || install.busy} onClick={() => void install.run()}>
              {plugin.installedVersion ? `Update to ${plugin.latestVersion ?? 'latest'}` : 'Install'}
            </Button>
          ) : null}
          {m.kind !== 'builtin' ? <Button icon="refresh" small busy={check.busy} disabled={installing} onClick={() => void check.run()}>Check</Button> : null}
          <Button icon="agents" small onClick={() => setShowAccess((v) => !v)} aria-expanded={showAccess}>Agents</Button>
          {m.kind === 'external' && plugin.status !== 'not_installed' ? (
            <ConfirmButton icon="remove" small variant="quiet" danger label="Remove" title={`Remove ${m.name}`} confirmLabel="Remove plugin"
              message={`Deletes ${m.name} from this Mac, with its skills. Agents it is attached to lose it.`} onConfirm={() => remove.run()} disabled={installing} />
          ) : null}
        </div>
      </div>
      <Changes plugin={plugin} />
      {showAccess ? <AccessEditor plugin={plugin} dir={dir} /> : null}
    </li>
  );
}

function AddPlugin({ onClose }: { onClose: () => void }) {
  const { org } = useOrg();
  const [type, setType] = useState<'npm' | 'pip' | 'github-binary'>('github-binary');
  const [f, setF] = useState({ id: '', name: '', summary: '', repo: '', pkg: '', asset: '', bins: '', skillsDir: '', usage: '' });
  const set = (key: keyof typeof f) => (e: { target: { value: string } }) => setF((prev) => ({ ...prev, [key]: e.target.value }));
  const bins = f.bins.split(/[\s,]+/).filter(Boolean);
  const save = useAction(async () => {
    const install = type === 'github-binary' ? { type, assets: { darwin: f.asset.trim() }, bin: bins[0] ?? f.id } : { type, package: f.pkg.trim() };
    await api.addPlugin(org.id, { id: f.id.trim(), name: f.name.trim(), summary: f.summary.trim(), repo: f.repo.trim(), install, bins, usage: f.usage.trim(), ...(f.skillsDir.trim() ? { skillsDir: f.skillsDir.trim() } : {}) });
    onClose();
  }, { invalidate: [k(org.id, 'plugins')], success: 'Added. Install it from the list.' });
  return (
    <FormShell onSubmit={() => void save.run()} onCancel={onClose} busy={save.busy} error={save.error} submitLabel="Add plugin">
      <Segmented label="Installs as" value={type} onChange={setType} options={[{ value: 'github-binary', label: 'GitHub release binary' }, { value: 'npm', label: 'npm package' }, { value: 'pip', label: 'PyPI package' }]} />
      <div className="form-grid">
        <Field label="Id" hint="Lowercase letters, digits and dashes."><input value={f.id} onChange={set('id')} required pattern="[a-z0-9][a-z0-9\-]{1,39}" placeholder="gifski" autoCapitalize="none" spellCheck={false} /></Field>
        <Field label="Name"><input value={f.name} onChange={set('name')} required placeholder="gifski" /></Field>
        <Field label="GitHub repo" hint="owner/name: releases and version checks come from here."><input value={f.repo} onChange={set('repo')} required pattern="[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+" placeholder="ImageOptim/gifski" autoCapitalize="none" spellCheck={false} /></Field>
        {type === 'github-binary'
          ? <Field label="Release asset for macOS" hint="The file attached to each release."><input value={f.asset} onChange={set('asset')} required placeholder="gifski-macos" autoCapitalize="none" spellCheck={false} /></Field>
          : <Field label="Package"><input value={f.pkg} onChange={set('pkg')} required placeholder={type === 'npm' ? 'hyperframes' : 'openai-whisper'} autoCapitalize="none" spellCheck={false} /></Field>}
        <Field label="Commands" hint="Space or comma separated."><input value={f.bins} onChange={set('bins')} required placeholder="gifski" autoCapitalize="none" spellCheck={false} /></Field>
        <Field label="Skills folder in the repo (optional)" hint="Each subfolder with a SKILL.md becomes a skill."><input value={f.skillsDir} onChange={set('skillsDir')} placeholder="skills" autoCapitalize="none" spellCheck={false} /></Field>
        <Field label="Summary" wide><input value={f.summary} onChange={set('summary')} required /></Field>
        <Field label="What agents are told" wide hint="When to use it and how. Agents run its commands with conductor-plugins__run."><textarea rows={4} value={f.usage} onChange={set('usage')} required /></Field>
      </div>
    </FormShell>
  );
}

export function Plugins() {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const [adding, setAdding] = useState(false);
  const list = useQuery(k(org.id, 'plugins'), () => api.listPlugins(org.id), { events: ['plugin.'] });
  const checkAll = useAction(() => api.checkPlugins(org.id), { invalidate: [k(org.id, 'plugins')], success: 'Checked every plugin for updates' });
  const updates = (list.data ?? []).filter((p) => p.updateAvailable).length;
  return (
    <div className="page">
      <PageHead icon="plugins" eyebrow="Tools" title="Plugins"
        sub="Outside tools your agents work with, kept in step with their upstream projects. Install one here, then choose which agents can use it: they get its commands, its skills and a note on when to use it."
        actions={<>
          <Button icon="refresh" busy={checkAll.busy} onClick={() => void checkAll.run()}>{updates ? `Check for updates · ${updates} available` : 'Check for updates'}</Button>
          <Button icon="add" onClick={() => setAdding(true)}>Add a plugin</Button>
        </>} />
      <Load q={list}>
        {(rows) => (
          <>
            {GROUPS.map((g) => {
              const items = rows.filter((p) => p.manifest.kind === g.kind);
              if (items.length === 0) return null;
              return (
                <Panel key={g.kind} icon={g.icon} title={g.title} flush>
                  <ul className="connectors">{items.map((p) => <PluginRow key={p.id} plugin={p} dir={dir} />)}</ul>
                </Panel>
              );
            })}
          </>
        )}
      </Load>
      <Modal open={adding} onClose={() => setAdding(false)} title="Add a plugin" wide>{adding ? <AddPlugin onClose={() => setAdding(false)} /> : null}</Modal>
    </div>
  );
}
