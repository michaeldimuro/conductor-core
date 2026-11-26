import type { ConnectorCategory, ConnectorTemplate } from '../../contracts/services.js';
import type { ToolPolicy } from '../../contracts/types.js';
import { signIn } from './build.js';
import { CLIENT_ID } from './signin.js';
import { guarded } from './policies.js';

const G = 'https://www.googleapis.com/auth/';
const GUIDE = 'https://developers.google.com/workspace/guides/configure-mcp-servers';
/** Google issues a refresh token only for offline access, and only on a consent screen. */
const OFFLINE = { access_type: 'offline', prompt: 'consent' };

const CLIENT_ID_FIELD = {
  ...CLIENT_ID,
  placeholder: '…apps.googleusercontent.com',
  help: 'Google does not register apps automatically. In Google Cloud: enable this product\'s API and its MCP server, create an OAuth client of type "Web application" whose redirect URI is the URL shown when you press Sign in, then paste its client ID here and its secret below.',
};

function google(id: string, name: string, host: string, category: ConnectorCategory, what: string, scopes: string[], extra: Record<string, ToolPolicy> = {}): ConnectorTemplate {
  return {
    id,
    name,
    description: `Google's official ${what} (developer preview). Sign in with your Google account through your own Google Cloud OAuth client.`,
    kind: 'mcp_http',
    category,
    maintainer: 'official',
    config: signIn(`https://${host}.googleapis.com/mcp/v1`, scopes.map((s) => (s.startsWith('https://') ? s : G + s)).join(' '), OFFLINE),
    requiredSecrets: [],
    optionalSecrets: ['OAUTH_CLIENT_SECRET'],
    secretHelp: { OAUTH_CLIENT_SECRET: { label: 'Google OAuth client secret', help: 'From the same OAuth client as the client ID. Google requires it to finish sign-in.', url: 'https://console.cloud.google.com/apis/credentials' } },
    configFields: [CLIENT_ID_FIELD],
    suggestedPolicies: guarded(extra),
    docsUrl: GUIDE,
  };
}

/** Google Workspace's own remote MCP servers, one per product, plus cross-product search. */
export const GOOGLE_TEMPLATES: ConnectorTemplate[] = [
  google('gmail-google', 'Gmail (Google MCP)', 'gmailmcp', 'comms', 'Gmail MCP server: search, read, label, draft and send mail', ['gmail.modify'], { '*send*': 'ask' }),
  google('google-calendar-google', 'Google Calendar (Google MCP)', 'calendarmcp', 'productivity', 'Calendar MCP server: free/busy, events and invitations', ['calendar.events', 'calendar.calendarlist.readonly']),
  google('google-drive-google', 'Google Drive (Google MCP)', 'drivemcp', 'productivity', 'Drive MCP server: search, read and organize files', ['drive'], { '*share*': 'ask', '*permission*': 'ask' }),
  google('google-docs-google', 'Google Docs (Google MCP)', 'docsmcp', 'productivity', 'Docs MCP server: read, create and edit documents', ['documents', 'drive.readonly']),
  google('google-sheets-google', 'Google Sheets (Google MCP)', 'sheetsmcp', 'productivity', 'Sheets MCP server: read and update spreadsheets', ['spreadsheets', 'drive.readonly']),
  google('google-chat', 'Google Chat', 'chatmcp', 'comms', 'Chat MCP server: spaces, members and messages', ['chat.spaces.readonly', 'chat.memberships.readonly', 'chat.messages']),
  google('google-workspace-search', 'Google Workspace Search', 'workspacemcp', 'search', 'Universal Search MCP server: one search across Gmail, Drive, Calendar and Chat (read-only)',
    ['gmail.readonly', 'drive.readonly', 'calendar.readonly', 'chat.messages.readonly', 'chat.spaces.readonly']),
];
