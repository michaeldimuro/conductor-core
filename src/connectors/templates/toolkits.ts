import type { ConnectorCategory, ConnectorTemplate } from '../../contracts/services.js';
import type { ToolPolicy } from '../../contracts/types.js';
import { composioApp } from './build.js';
import { guarded, MONEY } from './policies.js';

const KEY_HELP = {
  label: 'Composio project API key',
  help: 'A project key (Settings → API keys) limits this connector to the one app. You sign in to the app itself once, through Composio\'s link when an agent first uses it.',
  url: 'https://platform.composio.dev',
};

/** Same executor guards as the Composio toolkit: inner actions are read from each call's arguments. */
const EXECUTOR: Record<string, ToolPolicy> = { '*EXECUTE*': 'ask', '*BASH*': 'ask', '*WORKBENCH*': 'ask', '*MANAGE*': 'ask' };

function app(id: string, name: string, toolkit: string, category: ConnectorCategory, what: string, extra: Record<string, ToolPolicy> = {}, featured = false): ConnectorTemplate {
  return {
    id,
    name,
    description: `${name} through Composio's managed sign-in: ${what}`,
    kind: 'composio',
    category,
    maintainer: 'official',
    ...(featured ? { featured } : {}),
    config: composioApp(toolkit),
    requiredSecrets: ['COMPOSIO_API_KEY'],
    secretHelp: { COMPOSIO_API_KEY: KEY_HELP },
    suggestedPolicies: guarded({ ...EXECUTOR, ...extra }),
    docsUrl: `https://composio.dev/toolkits/${toolkit}`,
  };
}

/**
 * Apps whose vendors publish no MCP server an owner can sign in to directly
 * (Google Workspace, Microsoft 365, Salesforce, accounting…), reached through
 * Composio sessions limited to the one app's toolkit.
 */
export const TOOLKIT_APP_TEMPLATES: ConnectorTemplate[] = [
  // Google Workspace
  app('gmail', 'Gmail', 'gmail', 'comms', 'search, read, label, draft and send email.', {}, true),
  app('google-calendar', 'Google Calendar', 'googlecalendar', 'productivity', 'find free time, create, move and respond to events.', {}, true),
  app('google-drive', 'Google Drive', 'googledrive', 'productivity', 'search, read, upload, share and organize files.', { '*share*': 'ask' }, true),
  app('google-docs', 'Google Docs', 'googledocs', 'productivity', 'create, read and edit documents.'),
  app('google-sheets', 'Google Sheets', 'googlesheets', 'productivity', 'read, append and update spreadsheet ranges.'),
  app('google-meet', 'Google Meet', 'googlemeet', 'comms', 'schedule meetings and fetch recordings and transcripts.'),
  app('youtube', 'YouTube', 'youtube', 'ai', 'search videos, read captions and manage your channel.', { '*upload*': 'ask' }),
  // Microsoft 365
  app('outlook', 'Outlook', 'outlook', 'comms', 'Microsoft 365 mail and calendar: search, draft, send and schedule.', {}, true),
  app('microsoft-teams', 'Microsoft Teams', 'microsoft_teams', 'comms', 'chats, channels, messages and meetings.'),
  app('onedrive', 'OneDrive', 'one_drive', 'productivity', 'files and folders in OneDrive.', { '*share*': 'ask' }),
  app('sharepoint', 'SharePoint', 'share_point', 'productivity', 'sites, lists and document libraries (work accounts only).'),
  // Sales, support, marketing
  app('salesforce', 'Salesforce', 'salesforce', 'sales', 'accounts, contacts, leads, opportunities and SOQL queries.', { '*update*': 'ask' }),
  app('pipedrive', 'Pipedrive', 'pipedrive', 'sales', 'deals, persons, organizations and activities.'),
  app('zendesk', 'Zendesk', 'zendesk', 'support', 'tickets, users and help-center articles.'),
  app('freshdesk', 'Freshdesk', 'freshdesk', 'support', 'tickets, contacts and replies.'),
  app('mailchimp', 'Mailchimp', 'mailchimp', 'sales', 'audiences, campaigns and reports.', { '*campaign*send*': 'ask' }),
  app('linkedin', 'LinkedIn', 'linkedin', 'comms', 'your profile and company page posts.', { '*post*': 'ask' }),
  app('x', 'X (Twitter)', 'twitter', 'comms', 'search posts and post from your account.', { '*post*': 'ask', '*tweet*': 'ask' }),
  // Money and documents
  app('quickbooks', 'QuickBooks', 'quickbooks', 'payments', 'customers, invoices, bills and reports.', MONEY),
  app('xero', 'Xero', 'xero', 'payments', 'contacts, invoices, payments and reports.', MONEY),
  app('docusign', 'DocuSign', 'docusign', 'productivity', 'envelopes, templates and signing status.', { '*send*': 'ask', '*envelope*create*': 'ask' }),
  // Files, meetings, scheduling, forms, commerce
  app('dropbox', 'Dropbox', 'dropbox', 'productivity', 'files, folders and sharing links.', { '*share*': 'ask' }),
  app('zoom', 'Zoom', 'zoom', 'comms', 'meetings, recordings and transcripts.'),
  app('calendly', 'Calendly', 'calendly', 'productivity', 'event types, scheduled events and invitees.', { '*cancel*': 'ask' }),
  app('typeform', 'Typeform', 'typeform', 'productivity', 'forms and responses.'),
  app('trello', 'Trello', 'trello', 'productivity', 'boards, lists and cards.'),
  app('shopify', 'Shopify', 'shopify', 'payments', 'products, orders, customers and inventory in your store.', { ...MONEY, '*fulfill*': 'ask' }),
];
