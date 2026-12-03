import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../../components/ui.js';
import type { Gateway } from '../../lib/api.js';
import { toast } from '../../lib/toast.js';

type Kind = Gateway['kind'];

/** How the credential field reads for each platform. `none` hides it: the platform needs no secret. */
export interface CredentialCopy {
  label: string;
  hint: string;
  placeholder?: string;
  none?: boolean;
}

export const CREDENTIALS: Record<Kind, CredentialCopy> = {
  telegram: { label: 'Bot token', hint: 'Write-only. The token @BotFather gave you.', placeholder: '123456789:AAF…' },
  slack: { label: 'Slack tokens', hint: 'Write-only. A JSON object: the bot token plus the app-level token (Socket Mode) or the signing secret (Events API).', placeholder: '{"token":"xoxb-…","appToken":"xapp-…"}' },
  discord: { label: 'Bot token', hint: 'Write-only. From the Bot page of your Discord application.' },
  imessage: { label: 'Credentials', hint: 'iMessage needs no token: it uses the Messages app on this Mac.', none: true },
  email: { label: 'Mailbox password', hint: 'Write-only. Used for both SMTP and IMAP. For two passwords, a JSON object: {"smtpPassword":"…","imapPassword":"…"}.' },
};

/** Non-secret config each platform needs, as a starting point for the advanced JSON. */
export const CONFIG_TEMPLATES: Partial<Record<Kind, Record<string, unknown>>> = {
  discord: { publicKey: 'PASTE_PUBLIC_KEY', applicationId: 'PASTE_APPLICATION_ID' },
  email: {
    from: 'agents@example.com',
    smtp: { host: 'smtp.example.com', port: 587, username: 'agents@example.com' },
    imap: { host: 'imap.example.com', port: 993, username: 'agents@example.com' },
  },
};

interface GuideContext {
  /** Where this daemon is reachable from the internet, if a tunnel is configured. */
  publicUrl: string | null;
  /** Set once the gateway exists: webhook addresses embed its id. */
  gatewayId: string | null;
  settingsBase: string;
  onUseTemplate: (() => void) | null;
}

interface Guide {
  title: string;
  intro: ReactNode;
  /** Whether the platform has to reach this daemon over public HTTPS. */
  needsPublicUrl: 'yes' | 'optional' | 'no';
  steps: (c: GuideContext) => ReactNode[];
  /** A different route through setup, after the steps. */
  alternative?: (c: GuideContext) => ReactNode;
}

const ext = (href: string, text: string) => <a href={href} target="_blank" rel="noreferrer">{text}</a>;

const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast('Copied', 'ok'), () => toast('Copy failed. Select the address and copy it by hand.', 'error'));

/** A webhook address for this gateway, or a description of where it will come from. */
function Address({ c, path }: { c: GuideContext; path: string }) {
  if (!c.gatewayId) return <span className="guide-address muted">(shown here once the gateway is added: open it again with <strong>Edit</strong>)</span>;
  const url = `${(c.publicUrl ?? 'https://YOUR-PUBLIC-ADDRESS').replace(/\/+$/, '')}/gateways/${path.replace('{id}', c.gatewayId)}`;
  return (
    <span className="row row-tight guide-address">
      <code className="hook-url">{url}</code>
      <Button icon="copy" small onClick={() => void copy(url)}>Copy</Button>
    </span>
  );
}

const pairStep = (how: ReactNode) => (
  <>Once the gateway shows <strong>Connected</strong>, click <strong>Pair a chat</strong> on it and {how}. Pairing adds that chat to the allow-list; nobody else can talk to your agents.</>
);

const GUIDES: Record<Kind, Guide> = {
  telegram: {
    title: 'Telegram',
    intro: 'The quickest gateway to set up. Conductor polls Telegram for messages, so it needs no public address.',
    needsPublicUrl: 'no',
    steps: () => [
      <>In Telegram, open a chat with {ext('https://t.me/BotFather', '@BotFather')} and send <code>/newbot</code>. Pick a display name, then a username that ends in <code>bot</code>.</>,
      <>BotFather replies with a token that looks like <code>123456789:AAF…</code>. Copy it.</>,
      <>Below, give the gateway a name, paste the token into <strong>Bot token</strong> and click <strong>Add gateway</strong>.</>,
      pairStep(<>send the <code>/pair …</code> command it shows to your bot. To use a group, add the bot to the group first and send the command there</>),
      <>Send <code>/help</code> to the bot to see what it can do.</>,
    ],
  },
  slack: {
    title: 'Slack',
    intro: 'These steps use Socket Mode, which needs no public address. You will create a Slack app, give it a few permissions and copy two tokens.',
    needsPublicUrl: 'optional',
    steps: (c) => [
      <>Go to {ext('https://api.slack.com/apps', 'api.slack.com/apps')} and choose <strong>Create New App → From scratch</strong>. Name it and pick your workspace.</>,
      <>Open <strong>Socket Mode</strong> and turn it on. When Slack asks, create an app-level token with the <code>connections:write</code> scope and copy it (it starts with <code>xapp-</code>).</>,
      <>Open <strong>OAuth &amp; Permissions</strong>. Under <strong>Bot Token Scopes</strong>, add <code>chat:write</code>, <code>im:history</code> and <code>app_mentions:read</code>. To also hear plain messages in channels, add <code>channels:history</code> and <code>groups:history</code>.</>,
      <>Open <strong>Event Subscriptions</strong> and turn it on. Under <strong>Subscribe to bot events</strong>, add <code>message.im</code> and <code>app_mention</code> (and <code>message.channels</code> / <code>message.groups</code> if you added those scopes).</>,
      <>Open <strong>Interactivity &amp; Shortcuts</strong> and turn it on. The Approve and Deny buttons need it.</>,
      <>Open <strong>App Home</strong>. Under <strong>Show Tabs</strong>, turn on the <strong>Messages Tab</strong> and tick <strong>Allow users to send Slash commands and messages from the messages tab</strong>.</>,
      <>Open <strong>Install App</strong> and click <strong>Install to Workspace</strong>. Copy the <strong>Bot User OAuth Token</strong> (it starts with <code>xoxb-</code>).</>,
      <>Below, paste both tokens into <strong>Slack tokens</strong> as <code>{'{"token":"xoxb-…","appToken":"xapp-…"}'}</code> and click <strong>Add gateway</strong>.</>,
      pairStep(<>send the pair command to the app in a direct message, or in a channel after <code>/invite @your-app</code>. Slack treats a message that starts with <code>/</code> as one of its own commands, so <strong>type a space before</strong> <code>/pair</code></>),
    ],
    alternative: (c) => (
      <>
        <strong>Without Socket Mode:</strong> the Events API works too, but needs a public HTTPS address{c.publicUrl ? '' : <> (set one under <Link to={`${c.settingsBase}/remote`}>Remote access</Link>)</>}. Leave Socket Mode off, put <code>signingSecret</code> (from <strong>Basic Information</strong>) in the JSON in place of <code>appToken</code>, and use these Request URLs.
        <br />Event Subscriptions: <Address c={c} path="slack/{id}/events" />
        <br />Interactivity: <Address c={c} path="slack/{id}/interactions" />
      </>
    ),
  },
  discord: {
    title: 'Discord',
    intro: 'Discord delivers slash commands to Conductor over HTTPS, so this gateway needs a public address. You talk to agents with /chat and the other Conductor commands.',
    needsPublicUrl: 'yes',
    steps: (c) => [
      <>Go to the {ext('https://discord.com/developers/applications', 'Discord Developer Portal')} and click <strong>New Application</strong>.</>,
      <>On <strong>General Information</strong>, copy the <strong>Application ID</strong> and the <strong>Public Key</strong>.</>,
      <>On <strong>Bot</strong>, click <strong>Reset Token</strong> and copy the bot token.</>,
      <>On <strong>Installation</strong>, under <strong>Guild Install</strong>, add the scopes <code>bot</code> and <code>applications.commands</code> and the permission <strong>Send Messages</strong>. Open the install link and add the bot to your server.</>,
      <>Below, paste the bot token into <strong>Bot token</strong>. Under <strong>Advanced platform settings</strong>, {c.onUseTemplate ? <Button small onClick={c.onUseTemplate}>Insert the Discord template</Button> : 'add'} <code>publicKey</code> and <code>applicationId</code> and paste the two values in. Click <strong>Add gateway</strong>: Conductor registers its slash commands with your application.</>,
      <>Back on <strong>General Information</strong>, set <strong>Interactions Endpoint URL</strong> to <Address c={c} path="discord/{id}/interactions" /> and save. Discord tests the address straight away, so the gateway has to show <strong>Connected</strong> first.</>,
      pairStep(<>in your server (or a direct message with the bot), run the <code>/pair</code> slash command with the code it shows</>),
      <>Talk to the selected agent with <code>/chat</code>. Plain messages are not delivered to Conductor, only slash commands.</>,
    ],
  },
  imessage: {
    title: 'iMessage',
    intro: 'iMessage runs through the Messages app on the Mac that runs Conductor. There is no token and no public address, but macOS has to grant two permissions.',
    needsPublicUrl: 'no',
    steps: () => [
      <>On this Mac, open <strong>Messages</strong> and sign in with the Apple ID the gateway will use. Use a different Apple ID from the one on your phone: messages you send from the Mac&apos;s own Apple ID count as your own and are skipped.</>,
      <>Open <strong>System Settings → Privacy &amp; Security → Full Disk Access</strong> and add the program that runs the Conductor daemon (your terminal app if you start it from a shell, or the <code>node</code> binary for the background service). Then run <code>conductor restart</code>. Without it, the gateway cannot read your messages and shows an error.</>,
      <>Below, under <strong>Allowed chat ids</strong>, add the phone number (as <code>+15551234567</code>) or Apple ID email you will text from. Pairing codes do not work for iMessage: messages from numbers that are not on the list are ignored outright.</>,
      <>Click <strong>Add gateway</strong>, then text the Mac&apos;s address from your phone, for example <code>/help</code>.</>,
      <>The first time Conductor replies, macOS asks whether it may control <strong>Messages</strong>. Click <strong>OK</strong>.</>,
    ],
  },
  email: {
    title: 'Email',
    intro: 'Conductor sends over SMTP and reads replies over IMAP. Use a mailbox of its own, such as agents@yourdomain.com, rather than your personal inbox.',
    needsPublicUrl: 'no',
    steps: (c) => [
      <>Create or choose a mailbox for Conductor and make sure IMAP is turned on. With Gmail, iCloud or Fastmail, create an <strong>app password</strong> for it (this needs two-step sign-in on the account).</>,
      <>Under <strong>Advanced platform settings</strong>, {c.onUseTemplate ? <Button small onClick={c.onUseTemplate}>Insert the email template</Button> : 'add'} <code>from</code>, <code>smtp</code> and <code>imap</code> and fill in the address and servers. Common servers: Gmail <code>smtp.gmail.com</code> 587 / <code>imap.gmail.com</code> 993; iCloud <code>smtp.mail.me.com</code> 587 / <code>imap.mail.me.com</code> 993; Fastmail <code>smtp.fastmail.com</code> 465 / <code>imap.fastmail.com</code> 993. Leave out <code>imap</code> to only send.</>,
      <>Paste the app password into <strong>Mailbox password</strong> and click <strong>Add gateway</strong>.</>,
      <>Add your own address under <strong>Allowed chat ids</strong>, or click <strong>Pair a chat</strong> and email the <code>/pair …</code> command to the mailbox as the body of a message.</>,
      <>Mail is only accepted when your provider vouches for the sender (SPF, DKIM or DMARC pass). Gmail, iCloud, Outlook and Fastmail all do.</>,
    ],
  },
};

/** Step-by-step setup instructions for one platform, shown inside the gateway dialog. */
export function GatewayGuide({ kind, open, ...c }: GuideContext & { kind: Kind; open: boolean }) {
  const g = GUIDES[kind];
  return (
    <details className="gateway-guide" open={open}>
      <summary>How to set up {g.title}</summary>
      <p className="muted">{g.intro}</p>
      {g.needsPublicUrl === 'yes' && !c.publicUrl ? (
        <p className="note note-warn"><span>{g.title} has to reach Conductor over public HTTPS, and no public address is set. Add one under <Link to={`${c.settingsBase}/remote`}>Remote access</Link> first, for example a Tailscale Funnel or Cloudflare Tunnel hostname.</span></p>
      ) : null}
      <ol className="guide-steps">
        {g.steps(c).map((step, i) => <li key={i}>{step}</li>)}
      </ol>
      {g.alternative ? <p className="guide-alt muted">{g.alternative(c)}</p> : null}
    </details>
  );
}
