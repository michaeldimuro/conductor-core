import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AgentForm } from './AgentForm.js';
import { Icon, type IconName } from './icons.js';
import { Button, Field, Modal, Status } from './ui.js';
import type { ProfileTab } from './chat-commands.js';
import { api } from '../lib/api.js';
import type { Agent } from '../lib/api.js';
import { useDirectory, useOrg } from '../lib/org.js';
import { useAction } from '../lib/query.js';
import { AgentActions } from '../pages/OrgChart.js';
import { ConfigTab } from '../pages/agent/AgentPage.js';
import { ConnectorsTab } from '../pages/agent/ConnectorsTab.js';
import { MemoryTab } from '../pages/agent/MemoryTab.js';
import { RunsTab } from '../pages/agent/RunsChat.js';
import { ScorecardTab } from '../pages/agent/ScorecardTab.js';
import { SkillsTab } from '../pages/agent/SkillsTab.js';

const TABS: ReadonlyArray<{ id: ProfileTab; label: string; icon: IconName }> = [
  { id: 'about', label: 'About', icon: 'persona' }, { id: 'instructions', label: 'Instructions', icon: 'docs' },
  { id: 'skills', label: 'Skills', icon: 'skills' }, { id: 'connectors', label: 'Connectors', icon: 'connectors' },
  { id: 'memory', label: 'Memory', icon: 'memory' }, { id: 'runs', label: 'Runs', icon: 'runs' }, { id: 'scorecard', label: 'Scorecard', icon: 'scorecard' },
];

/** The agent's goal and standing instructions, edited in place. */
function InstructionsTab({ agent }: { agent: Agent }) {
  const { org } = useOrg();
  const [goal, setGoal] = useState(agent.goal);
  const [rules, setRules] = useState(agent.backstory);
  useEffect(() => { setGoal(agent.goal); setRules(agent.backstory); }, [agent.goal, agent.backstory]);
  const save = useAction(() => api.updateAgent(org.id, agent.id, { goal, backstory: rules }), { invalidate: [`${org.id}/`], success: 'Instructions saved. They apply from the next run.' });
  const dirty = goal !== agent.goal || rules !== agent.backstory;
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); void save.run(); }}>
      <Field label="Goal" wide hint={`What ${agent.name} is trying to achieve.`}><textarea rows={3} value={goal} onChange={(e) => setGoal(e.target.value)} /></Field>
      <Field label="Standing instructions" wide hint={`How ${agent.name} works: experience, style and the rules it follows every run. Agents add rules here themselves when reviews keep asking for the same thing; every change is a revision you can roll back under About.`}>
        <textarea rows={14} value={rules} onChange={(e) => setRules(e.target.value)} />
      </Field>
      <div className="form-actions"><Button icon="check" type="submit" variant="primary" busy={save.busy} disabled={!dirty}>Save instructions</Button></div>
    </form>
  );
}

/**
 * Everything about an agent, over the conversation: who it is, how it runs,
 * its instructions, skills, tools, memory and record. Nothing here needs
 * leaving the chat.
 */
export function AgentProfile({ agent, tab, onTab, onClose }: { agent: Agent; tab: ProfileTab | null; onTab: (t: ProfileTab) => void; onClose: () => void }) {
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const [editing, setEditing] = useState(false);
  const dept = dir.dept(agent.deptId);
  const manager = dir.agent(agent.reportsTo);
  return (
    <Modal open={tab !== null} onClose={onClose} title={agent.name} wide className="modal-profile">
      <div className="profile-head">
        <p className="row agent-sub">
          <span>{agent.role}</span>
          {dept ? <span className="muted">{dept.name}{dept.leadAgentId === agent.id ? ' lead' : ''}</span> : null}
          <span className="muted">reports to {manager?.name ?? 'you'}</span>
          <Status value={agent.status} />
        </p>
        <span className="row row-tight">
          <AgentActions agent={agent} onEdit={() => setEditing(true)} />
          <Link className="btn btn-quiet btn-sm" to={`${base}/agents/${agent.slug}/config`} onClick={onClose}><Icon name="external" size={13} />Full page</Link>
        </span>
      </div>
      <nav className="tabs" aria-label={`${agent.name}'s profile`}>
        {TABS.map((t) => (
          <button key={t.id} type="button" className={tab === t.id ? 'active' : undefined} aria-current={tab === t.id ? 'page' : undefined} onClick={() => onTab(t.id)}>
            <Icon name={t.icon} size={14} />{t.label}
          </button>
        ))}
      </nav>
      <div className="profile-body">
        {tab === 'about' ? <ConfigTab agent={agent} onEdit={() => setEditing(true)} /> : null}
        {tab === 'instructions' ? <InstructionsTab agent={agent} /> : null}
        {tab === 'skills' ? <SkillsTab agent={agent} /> : null}
        {tab === 'connectors' ? <ConnectorsTab agent={agent} /> : null}
        {tab === 'memory' ? <MemoryTab agent={agent} /> : null}
        {tab === 'runs' ? <RunsTab agent={agent} /> : null}
        {tab === 'scorecard' ? <ScorecardTab agent={agent} /> : null}
      </div>
      <AgentForm open={editing} onClose={() => setEditing(false)} agent={agent} />
    </Modal>
  );
}
