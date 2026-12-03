import type { ReactNode } from 'react';
import { Field, Segmented } from '../../../components/ui.js';
import type { Gateway } from '../../../lib/api.js';

export type Kind = Gateway['kind'];

/** Everything the platform-specific steps collect. Secrets live here only until they are stored. */
export interface Draft {
  token: string;
  slackMode: 'socket' | 'events';
  appToken: string;
  signingSecret: string;
  requireMention: boolean;
  /** The owner's own phone number / Apple ID (iMessage) or email address (email): put on the allow-list. */
  owner: string;
  mailPreset: string;
  from: string;
  username: string;
  smtpHost: string;
  smtpPort: string;
  receive: boolean;
  imapHost: string;
  imapPort: string;
}

export const emptyDraft = (): Draft => ({
  token: '', slackMode: 'socket', appToken: '', signingSecret: '', requireMention: false, owner: '',
  mailPreset: 'gmail', from: '', username: '', smtpHost: 'smtp.gmail.com', smtpPort: '587', receive: true, imapHost: 'imap.gmail.com', imapPort: '993',
});

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : fallback);

/** The non-secret parts of a saved gateway, for editing. */
export function draftFromGateway(g: Gateway): Draft {
  const c = g.config ?? {};
  const smtp = rec(c.smtp);
  const imap = rec(c.imap);
  return {
    ...emptyDraft(),
    requireMention: c.requireMention === true,
    mailPreset: 'other',
    from: str(c.from),
    username: str(smtp.username) === str(c.from) ? '' : str(smtp.username),
    smtpHost: str(smtp.host), smtpPort: str(smtp.port, '587'),
    receive: c.imap !== undefined, imapHost: str(imap.host), imapPort: str(imap.port, '993'),
  };
}

export interface FieldProps {
  draft: Draft;
  set: (patch: Partial<Draft>) => void;
  /** Editing a saved gateway: secrets are write-only, and blank means keep. */
  editing: boolean;
}

export interface GuideContext {
  /** Where this daemon is reachable from the internet, if a tunnel is configured. */
  publicUrl: string | null;
  settingsBase: string;
}

export interface Platform {
  kind: Kind;
  label: string;
  tagline: string;
  minutes: number;
  /** What the owner needs before starting. */
  needs: string;
  /** Whether this setup has to be reachable from the internet. */
  publicAddress: (d: Draft) => boolean;
  /** Step 2: create the bot or account on the platform. */
  create: (c: GuideContext) => ReactNode[];
  /** Step 3: the connection fields. */
  Fields: (p: FieldProps) => ReactNode;
  /** A blocking problem with the fields, or null. */
  check: (d: Draft, editing: boolean) => string | null;
  /** The secret to store, or null for none (or, when editing, keep the stored one). */
  secret: (d: Draft) => string | null;
  /** Platform keys this setup owns in the config, merged over the saved config. */
  config: (d: Draft, saved: Record<string, unknown>) => Record<string, unknown>;
  configKeys: string[];
  /** Chat ids the setup itself allow-lists. */
  allowList: (d: Draft) => string[];
  /** Whether chats join with a pairing code. */
  pairing: boolean;
  /** How to send the pairing code from this platform. */
  pairHint: ReactNode;
  /** Shown once it is connected: how to start talking. */
  talk: (d: Draft) => ReactNode;
}

const ext = (href: string, text: string) => <a href={href} target="_blank" rel="noreferrer">{text}</a>;
const secretInput = (value: string, onChange: (v: string) => void, placeholder?: string) => (
  <input type="password" autoComplete="off" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} />
);
const keepHint = (editing: boolean, hint: string) => (editing ? 'Leave empty to keep the stored one.' : hint);

const telegram: Platform = {
  kind: 'telegram', label: 'Telegram', minutes: 2,
  tagline: 'A bot you message from the Telegram app. The quickest to set up.',
  needs: 'A Telegram account.',
  publicAddress: () => false,
  create: () => [
    <>In Telegram, open a chat with {ext('https://t.me/BotFather', '@BotFather')} and send <code>/newbot</code>.</>,
    <>Pick a display name, then a username that ends in <code>bot</code> (for example <code>acme_conductor_bot</code>).</>,
    <>BotFather replies with a token that looks like <code>123456789:AAF…</code>. Keep that message open: you paste the token in the next step.</>,
  ],
  Fields: ({ draft, set, editing }) => (
    <Field label="Bot token" hint={keepHint(editing, 'Write-only. The token @BotFather gave you.')}>{secretInput(draft.token, (token) => set({ token }), '123456789:AAF…')}</Field>
  ),
  check: (d, editing) => (!editing && !d.token.trim() ? 'Paste the bot token from @BotFather.' : null),
  secret: (d) => d.token.trim() || null,
  config: () => ({}), configKeys: [],
  allowList: () => [],
  pairing: true,
  pairHint: <>Send this to your bot. For a group, add the bot to the group first and send it there.</>,
  talk: () => <>Message the bot like any chat. Send <code>/help</code> for the commands.</>,
};

const slack: Platform = {
  kind: 'slack', label: 'Slack', minutes: 6,
  tagline: 'An app in your workspace: direct messages, @mentions in channels, and approval buttons.',
  needs: 'Permission to install apps in a Slack workspace.',
  publicAddress: (d) => d.slackMode === 'events',
  create: () => [
    <>Go to {ext('https://api.slack.com/apps', 'api.slack.com/apps')} and choose <strong>Create New App → From scratch</strong>. Name it and pick your workspace.</>,
    <>Open <strong>Socket Mode</strong> and turn it on. Create an app-level token with the <code>connections:write</code> scope and copy it (<code>xapp-…</code>).</>,
    <>Open <strong>OAuth &amp; Permissions</strong>. Under <strong>Bot Token Scopes</strong>, add <code>chat:write</code>, <code>im:history</code> and <code>app_mentions:read</code> (and <code>channels:history</code>, <code>groups:history</code> to hear plain channel messages).</>,
    <>Open <strong>Event Subscriptions</strong>, turn it on, and under <strong>Subscribe to bot events</strong> add <code>message.im</code> and <code>app_mention</code> (plus <code>message.channels</code> / <code>message.groups</code> if you added those scopes).</>,
    <>Open <strong>Interactivity &amp; Shortcuts</strong> and turn it on: the Approve and Deny buttons need it.</>,
    <>Open <strong>App Home</strong>, turn on the <strong>Messages Tab</strong>, and tick <strong>Allow users to send Slash commands and messages from the messages tab</strong>.</>,
    <>Open <strong>Install App → Install to Workspace</strong> and copy the <strong>Bot User OAuth Token</strong> (<code>xoxb-…</code>).</>,
  ],
  Fields: ({ draft, set, editing }) => (
    <>
      <Field label="Connection">
        <Segmented label="Slack connection" value={draft.slackMode} onChange={(slackMode) => set({ slackMode })} options={[{ value: 'socket', label: 'Socket Mode (recommended)' }, { value: 'events', label: 'Events API' }]} />
      </Field>
      <div className="form-grid">
        <Field label="Bot User OAuth Token" hint={keepHint(editing, 'From Install App. Starts with xoxb-.')}>{secretInput(draft.token, (token) => set({ token }), 'xoxb-…')}</Field>
        {draft.slackMode === 'socket'
          ? <Field label="App-level token" hint={keepHint(editing, 'From Socket Mode. Starts with xapp-.')}>{secretInput(draft.appToken, (appToken) => set({ appToken }), 'xapp-…')}</Field>
          : <Field label="Signing secret" hint={keepHint(editing, 'From Basic Information → App Credentials.')}>{secretInput(draft.signingSecret, (signingSecret) => set({ signingSecret }))}</Field>}
      </div>
      {draft.slackMode === 'events' ? <p className="muted">Leave Socket Mode off in Slack. The Request URLs to paste into Event Subscriptions and Interactivity are shown on the last step.</p> : null}
    </>
  ),
  check: (d, editing) => {
    const second = d.slackMode === 'socket' ? d.appToken.trim() : d.signingSecret.trim();
    if (editing && !d.token.trim() && !second) return null;
    if (!d.token.trim()) return editing ? 'To replace the Slack credentials, fill in both fields.' : 'Paste the Bot User OAuth Token.';
    if (!d.token.trim().startsWith('xoxb-')) return 'The bot token starts with xoxb-. The xapp- token goes in the other field.';
    if (d.slackMode === 'socket' && !second.startsWith('xapp-')) return 'Paste the app-level token from Socket Mode (it starts with xapp-).';
    if (d.slackMode === 'events' && !second) return 'Paste the signing secret from Basic Information.';
    return null;
  },
  secret: (d) => (d.token.trim()
    ? JSON.stringify(d.slackMode === 'socket' ? { token: d.token.trim(), appToken: d.appToken.trim() } : { token: d.token.trim(), signingSecret: d.signingSecret.trim() })
    : null),
  config: () => ({}), configKeys: [],
  allowList: () => [],
  pairing: true,
  pairHint: <>Send it to the app in a direct message, or in a channel after <code>/invite @your-app</code>. Slack reads a message that starts with <code>/</code> as its own command, so <strong>type a space before</strong> <code>/pair</code>.</>,
  talk: () => <>Message the app directly, or @mention it in a channel it has been invited to.</>,
};

const discord: Platform = {
  kind: 'discord', label: 'Discord', minutes: 4,
  tagline: 'A bot in your server and your DMs. Chat in plain messages, @mention it, or use slash commands.',
  needs: 'A Discord server where you can add bots.',
  publicAddress: () => false,
  create: () => [
    <>Go to the {ext('https://discord.com/developers/applications', 'Discord Developer Portal')}, click <strong>New Application</strong> and name it.</>,
    <>Open <strong>Bot</strong>, click <strong>Reset Token</strong> and copy the token.</>,
    <>Still on <strong>Bot</strong>, under <strong>Privileged Gateway Intents</strong>, turn on <strong>Message Content Intent</strong> and save. That lets the bot read plain messages in channels; without it, it only hears DMs and @mentions.</>,
    <>Open <strong>Installation</strong>. Under <strong>Guild Install</strong>, add the scopes <code>bot</code> and <code>applications.commands</code> and the permissions <strong>View Channels</strong>, <strong>Send Messages</strong> and <strong>Read Message History</strong>. Open the install link and add the bot to your server.</>,
  ],
  Fields: ({ draft, set, editing }) => (
    <>
      <Field label="Bot token" hint={keepHint(editing, 'Write-only. From the Bot page.')}>{secretInput(draft.token, (token) => set({ token }))}</Field>
      <Field label="In server channels" hint="Direct messages always reach your agents.">
        <Segmented label="In server channels" value={draft.requireMention ? 'mention' : 'free'} onChange={(v) => set({ requireMention: v === 'mention' })} options={[{ value: 'free', label: 'Chat freely in paired channels' }, { value: 'mention', label: 'Only when @mentioned' }]} />
      </Field>
    </>
  ),
  check: (d, editing) => (!editing && !d.token.trim() ? 'Paste the bot token from the Bot page.' : null),
  secret: (d) => d.token.trim() || null,
  config: (d) => ({ requireMention: d.requireMention }), configKeys: ['requireMention'],
  allowList: () => [],
  pairing: true,
  pairHint: <>Send it to the bot in a direct message, or in the server channel you want to use. Pick the <code>/pair</code> slash command and paste the code into it.</>,
  talk: (d) => <>Write to the bot in a direct message{d.requireMention ? ', or @mention it in a paired channel' : ', or just talk in a paired channel'}. @mention it anywhere else it can see. Slash commands such as <code>/status</code> and <code>/approvals</code> show up as you type <code>/</code>.</>,
};

const imessage: Platform = {
  kind: 'imessage', label: 'iMessage', minutes: 3,
  tagline: 'Text your agents from your iPhone, through the Messages app on this Mac.',
  needs: 'This Mac, signed in to Messages with an Apple ID that is not the one on your phone.',
  publicAddress: () => false,
  create: () => [
    <>On this Mac, open <strong>Messages</strong> and sign in with the Apple ID Conductor will use. It has to differ from the one on your phone: messages from the Mac&apos;s own Apple ID count as your own and are skipped.</>,
    <>Open <strong>System Settings → Privacy &amp; Security → Full Disk Access</strong> and add the program that runs the Conductor daemon: your terminal app if you start it from a shell, or the <code>node</code> binary for the background service.</>,
    <>Run <code>conductor restart</code> so the daemon picks up the permission.</>,
  ],
  Fields: ({ draft, set, editing }) => (editing
    ? <p className="muted">The phone numbers and Apple IDs that may text your agents are under <strong>Who may talk to it</strong>.</p>
    : <Field label="Your phone number or Apple ID" hint="Only messages from this address are read. Everything else is ignored outright."><input value={draft.owner} onChange={(e) => set({ owner: e.target.value })} placeholder="+15551234567" autoCapitalize="none" spellCheck={false} /></Field>),
  check: (d, editing) => (!editing && !d.owner.trim() ? 'Enter the phone number or Apple ID you will text from.' : null),
  secret: () => null,
  config: () => ({}), configKeys: [],
  allowList: (d) => (d.owner.trim() ? [d.owner.trim()] : []),
  pairing: false,
  pairHint: null,
  talk: (d) => <>Text the Mac&apos;s iMessage address from {d.owner.trim() || 'your phone'}, for example <code>/help</code>. The first time Conductor replies, macOS asks whether it may control <strong>Messages</strong>: click <strong>OK</strong>.</>,
};

export const MAIL_PRESETS: Record<string, { label: string; smtp?: [string, string]; imap?: [string, string]; note?: string }> = {
  gmail: { label: 'Gmail', smtp: ['smtp.gmail.com', '587'], imap: ['imap.gmail.com', '993'], note: 'Turn on 2-Step Verification, then create an app password at myaccount.google.com/apppasswords.' },
  icloud: { label: 'iCloud Mail', smtp: ['smtp.mail.me.com', '587'], imap: ['imap.mail.me.com', '993'], note: 'Create an app-specific password at account.apple.com → Sign-In and Security.' },
  fastmail: { label: 'Fastmail', smtp: ['smtp.fastmail.com', '465'], imap: ['imap.fastmail.com', '993'], note: 'Create an app password under Settings → Privacy & Security.' },
  other: { label: 'Another provider' },
};

const email: Platform = {
  kind: 'email', label: 'Email', minutes: 5,
  tagline: 'Approvals, digests and replies by email, from a mailbox of its own.',
  needs: 'A mailbox for Conductor (such as agents@yourdomain.com) with IMAP and an app password.',
  publicAddress: () => false,
  create: () => [
    <>Create or pick a mailbox for Conductor rather than your personal inbox, for example <code>agents@yourdomain.com</code>.</>,
    <>Make sure IMAP is turned on for it, so Conductor can read replies.</>,
    <>Create an <strong>app password</strong> for the mailbox. Gmail, iCloud and Fastmail all require one, and it needs two-step sign-in on the account.</>,
  ],
  Fields: ({ draft, set, editing }) => {
    const preset = MAIL_PRESETS[draft.mailPreset] ?? MAIL_PRESETS.other!;
    return (
      <>
        <div className="form-grid">
          <Field label="Provider" hint={preset.note}>
            <select value={draft.mailPreset} onChange={(e) => {
              const p = MAIL_PRESETS[e.target.value]!;
              set({ mailPreset: e.target.value, ...(p.smtp ? { smtpHost: p.smtp[0], smtpPort: p.smtp[1] } : {}), ...(p.imap ? { imapHost: p.imap[0], imapPort: p.imap[1] } : {}) });
            }}>{Object.entries(MAIL_PRESETS).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}</select>
          </Field>
          <Field label="Mailbox address"><input type="email" value={draft.from} onChange={(e) => set({ from: e.target.value })} placeholder="agents@yourdomain.com" autoCapitalize="none" spellCheck={false} /></Field>
          <Field label="App password" hint={keepHint(editing, 'Write-only. Used for sending and reading.')}>{secretInput(draft.token, (token) => set({ token }))}</Field>
          {editing ? null : <Field label="Your own address" hint="Optional. Mail from it is accepted without pairing."><input type="email" value={draft.owner} onChange={(e) => set({ owner: e.target.value })} placeholder="you@yourdomain.com" autoCapitalize="none" spellCheck={false} /></Field>}
        </div>
        <div className="form-grid">
          <Field label="SMTP server"><input value={draft.smtpHost} onChange={(e) => set({ smtpHost: e.target.value, mailPreset: 'other' })} placeholder="smtp.example.com" autoCapitalize="none" spellCheck={false} /></Field>
          <Field label="SMTP port"><input inputMode="numeric" value={draft.smtpPort} onChange={(e) => set({ smtpPort: e.target.value, mailPreset: 'other' })} /></Field>
          <Field label="Sign-in name" hint="Only if it differs from the mailbox address."><input value={draft.username} onChange={(e) => set({ username: e.target.value })} autoCapitalize="none" spellCheck={false} /></Field>
        </div>
        <label className="check"><input type="checkbox" checked={draft.receive} onChange={(e) => set({ receive: e.target.checked })} /><span>Read replies over IMAP<span className="field-hint">Off, the gateway only sends.</span></span></label>
        {draft.receive ? (
          <div className="form-grid">
            <Field label="IMAP server"><input value={draft.imapHost} onChange={(e) => set({ imapHost: e.target.value, mailPreset: 'other' })} placeholder="imap.example.com" autoCapitalize="none" spellCheck={false} /></Field>
            <Field label="IMAP port"><input inputMode="numeric" value={draft.imapPort} onChange={(e) => set({ imapPort: e.target.value, mailPreset: 'other' })} /></Field>
          </div>
        ) : null}
      </>
    );
  },
  check: (d, editing) => {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.from.trim())) return 'Enter the mailbox address.';
    if (!editing && !d.token.trim()) return 'Paste the app password for the mailbox.';
    if (!d.smtpHost.trim() || !/^\d+$/.test(d.smtpPort.trim())) return 'Enter the SMTP server and port.';
    if (d.receive && (!d.imapHost.trim() || !/^\d+$/.test(d.imapPort.trim()))) return 'Enter the IMAP server and port, or turn off reading replies.';
    return null;
  },
  secret: (d) => d.token.trim() || null,
  config: (d, saved) => {
    const from = d.from.trim();
    const username = d.username.trim() || from;
    const out: Record<string, unknown> = { from, smtp: { ...rec(saved.smtp), host: d.smtpHost.trim(), port: Number(d.smtpPort), username } };
    out.imap = d.receive ? { ...rec(saved.imap), host: d.imapHost.trim(), port: Number(d.imapPort), username } : undefined;
    return out;
  },
  configKeys: ['from', 'smtp', 'imap'],
  allowList: (d) => (d.owner.trim() ? [d.owner.trim().toLowerCase()] : []),
  pairing: true,
  pairHint: <>Email it to the gateway&apos;s mailbox as the body of a message, from the address you want to use.</>,
  talk: (d) => <>Write to {d.from.trim() || 'the mailbox'} from an allowed address; Conductor answers by email.</>,
};

export const PLATFORMS: Record<Kind, Platform> = { telegram, slack, discord, imessage, email };
export const PLATFORM_ORDER: Kind[] = ['telegram', 'slack', 'discord', 'imessage', 'email'];
export const platformLabel = (kind: string): string => PLATFORMS[kind as Kind]?.label ?? kind;
