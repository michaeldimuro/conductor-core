import { useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import type { Agent } from '../lib/api.js';
import type { ChatCommand } from './chat-commands.js';
import { Icon } from './icons.js';

interface Suggestion {
  key: string;
  label: string;
  detail: string;
  /** The text the matched token becomes. */
  insert: string;
  /** Run as soon as chosen (a command that takes no argument). */
  immediate?: ChatCommand;
}

/** What the text before the caret is asking to complete: a command, a skill name after `/skill`, or an `@mention`. */
function suggestionsFor(before: string, commands: ChatCommand[], agents: Agent[], skills: string[]): { start: number; items: Suggestion[] } | null {
  let m = /^\/skill\s+([\w.-]*)$/i.exec(before);
  if (m) {
    const q = m[1]!.toLowerCase();
    return {
      start: before.length - m[1]!.length,
      items: skills.filter((s) => s.toLowerCase().includes(q)).slice(0, 8).map((s) => ({ key: `s:${s}`, label: s, detail: 'skill', insert: `${s} ` })),
    };
  }
  m = /^\/([a-z-]*)$/i.exec(before);
  if (m) {
    const q = m[1]!.toLowerCase();
    return {
      start: 0,
      items: commands.filter((c) => c.name.startsWith(q)).map((c) => ({
        key: `c:${c.name}`, label: `/${c.name}${c.args ? ` ${c.args}` : ''}`, detail: c.hint,
        insert: `/${c.name} `, ...(c.args ? {} : { immediate: c }),
      })),
    };
  }
  m = /(?:^|\s)@([\w.-]*)$/.exec(before);
  if (m) {
    const q = m[1]!.toLowerCase();
    return {
      start: before.length - m[1]!.length - 1,
      items: agents.filter((a) => a.slug.includes(q) || a.name.toLowerCase().includes(q) || a.role.toLowerCase().includes(q)).slice(0, 8)
        .map((a) => ({ key: `a:${a.id}`, label: `@${a.slug}`, detail: `${a.name} · ${a.role}`, insert: `@${a.slug} ` })),
    };
  }
  return null;
}

/**
 * The message box: Enter sends, Shift+Enter breaks the line. Typing `/` lists
 * commands, `/skill ` the agent's skills, and `@` teammates to bring in, by
 * name, handle or job.
 */
export function ChatComposer({ value, onChange, onSubmit, commands, agents, skills, placeholder, label, inputRef, onRun, compact }: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  commands: ChatCommand[];
  agents: Agent[];
  skills: string[];
  placeholder: string;
  label: string;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** A command chosen from the menu that runs at once. */
  onRun: (c: ChatCommand) => void;
  /** Phones: one line that grows with the message, no hint. */
  compact?: boolean;
}) {
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const before = value.slice(0, caret);
  const menu = useMemo(() => (dismissed === before ? null : suggestionsFor(before, commands, agents, skills)), [before, commands, agents, skills, dismissed]);
  const items = menu?.items ?? [];
  const index = Math.min(active, Math.max(items.length - 1, 0));
  // Compact: grow with the text, up to about six lines, then scroll.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!compact || !el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [compact, value, inputRef]);

  const choose = (s: Suggestion) => {
    if (s.immediate) {
      onChange('');
      onRun(s.immediate);
      return;
    }
    const next = value.slice(0, menu!.start) + s.insert + value.slice(caret);
    const at = menu!.start + s.insert.length;
    onChange(next);
    setCaret(at);
    setActive(0);
    requestAnimationFrame(() => inputRef.current?.setSelectionRange(at, at));
  };

  return (
    <div className="chat-composer">
      {items.length ? (
        <ul className="chat-composer-menu" role="listbox" aria-label="Suggestions">
          {items.map((s, i) => (
            <li key={s.key} role="option" aria-selected={i === index}>
              <button type="button" className={i === index ? 'is-active' : undefined} onMouseDown={(e) => { e.preventDefault(); choose(s); }} onMouseEnter={() => setActive(i)}>
                <code>{s.label}</code><span className="muted truncate">{s.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea ref={inputRef} rows={compact ? 1 : 3} aria-label={label} placeholder={placeholder} value={value}
        aria-autocomplete="list" aria-expanded={items.length > 0}
        onChange={(e) => { onChange(e.target.value); setCaret(e.target.selectionStart); setActive(0); setDismissed(null); }}
        onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (items.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((index + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
              return;
            }
            if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
              e.preventDefault();
              choose(items[index]!);
              return;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setDismissed(before);
              return;
            }
          }
          // On a phone, Return breaks the line as in any messaging app; the send button sends.
          if (e.key === 'Enter' && !e.shiftKey && !compact) {
            e.preventDefault();
            onSubmit();
          }
        }} />
      {!value && !compact ? <span className="chat-composer-hint muted" aria-hidden="true"><Icon name="shortcuts" size={12} /><kbd>/</kbd> commands · <kbd>@</kbd> bring in a teammate</span> : null}
    </div>
  );
}
