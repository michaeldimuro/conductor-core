import {
  siAirtable, siAsana, siAtlassian, siBox, siBrave, siCalendly, siCircleci, siClickup, siCloudflare, siConfluence, siDatadog, siDiscord,
  siDropbox, siElevenlabs, siFigma, siGit, siGithub, siGmail, siGoogle, siGooglecalendar, siGooglechat, siGoogledocs, siGoogledrive, siGooglemaps,
  siGooglemeet, siGooglesheets, siHomeassistant, siHubspot, siHuggingface, siIntercom, siJira, siLinear, siMailchimp, siMake, siMongodb,
  siN8n, siNeon, siNetlify, siNotion, siObsidian, siPaypal, siPerplexity, siPostgresql, siPosthog, siPrisma, siQuickbooks, siRender,
  siReplicate, siResend, siSentry, siShopify, siSquare, siStripe, siSupabase, siTelegram, siTodoist, siTrello, siTypeform, siWebflow, siX, siXero,
  siYoutube, siZapier, siZendesk, siZoom,
} from 'simple-icons';
import type { SimpleIcon } from 'simple-icons';

/** How one connector is drawn: the vendor's mark (Simple Icons, CC0) or, where none is published, a monogram. */
export interface Brand {
  title: string;
  /** Brand color, `#rrggbb`. */
  hex: string;
  /** 24×24 SVG path of the vendor mark; absent → monogram. */
  path?: string;
  /** Wordmark-only logos read better drawn larger in the tile. */
  scale?: number;
}

const mark = (i: SimpleIcon): Brand => ({ title: i.title, hex: `#${i.hex}`, path: i.path });

/**
 * Logos by catalog template id. Brands that Simple Icons does not carry (often
 * at the brand's own request, e.g. Slack) get a monogram on their brand color
 * when it is well known, else a neutral one — never a redrawn logo.
 */
const BRANDS: Record<string, Brand> = {
  airtable: mark(siAirtable), 'brave-search': mark(siBrave), circleci: mark(siCircleci), confluence: mark(siConfluence),
  elevenlabs: mark(siElevenlabs), figma: mark(siFigma), github: mark(siGithub), hubspot: mark(siHubspot), huggingface: mark(siHuggingface),
  intercom: mark(siIntercom), jira: mark(siJira), linear: mark(siLinear), make: mark(siMake), mongodb: mark(siMongodb), n8n: mark(siN8n),
  neon: mark(siNeon), netlify: mark(siNetlify), notion: mark(siNotion), paypal: mark(siPaypal), perplexity: mark(siPerplexity),
  posthog: mark(siPosthog), render: mark(siRender), sentry: mark(siSentry), square: mark(siSquare), stripe: mark(siStripe),
  supabase: mark(siSupabase), webflow: mark(siWebflow), zapier: { ...mark(siZapier), scale: 1.45 },
  asana: mark(siAsana), atlassian: mark(siAtlassian), box: mark(siBox), calendly: mark(siCalendly), clickup: mark(siClickup),
  cloudflare: mark(siCloudflare), 'cloudflare-observability': mark(siCloudflare), 'cloudflare-docs': mark(siCloudflare), datadog: mark(siDatadog),
  discord: mark(siDiscord), dropbox: mark(siDropbox), git: mark(siGit), gmail: mark(siGmail), 'google-calendar': mark(siGooglecalendar),
  'google-docs': mark(siGoogledocs), 'google-drive': mark(siGoogledrive), 'google-maps': mark(siGooglemaps), 'google-meet': mark(siGooglemeet),
  'google-sheets': mark(siGooglesheets), 'google-workspace': mark(siGoogle), 'google-workspace-search': mark(siGoogle), 'google-chat': mark(siGooglechat), 'home-assistant': mark(siHomeassistant), mailchimp: mark(siMailchimp),
  obsidian: mark(siObsidian), postgres: mark(siPostgresql), prisma: mark(siPrisma), quickbooks: mark(siQuickbooks), replicate: mark(siReplicate),
  resend: mark(siResend), shopify: mark(siShopify), 'shopify-dev': mark(siShopify), todoist: mark(siTodoist), trello: mark(siTrello),
  telegram: mark(siTelegram), typeform: mark(siTypeform), x: mark(siX), xero: mark(siXero), youtube: mark(siYoutube), zendesk: mark(siZendesk), zoom: mark(siZoom),
  // No published mark: a monogram on the brand's well-known color.
  slack: { title: 'Slack', hex: '#4A154B' },
  heroku: { title: 'Heroku', hex: '#430098' },
  outlook: { title: 'Outlook', hex: '#0078D4' },
  'microsoft-teams': { title: 'Teams', hex: '#6264A7' },
  onedrive: { title: 'OneDrive', hex: '#0078D4' },
  sharepoint: { title: 'SharePoint', hex: '#038387' },
  'microsoft-365': { title: 'Microsoft 365', hex: '#D83B01' },
  'microsoft-learn': { title: 'Microsoft Learn', hex: '#0078D4' },
  salesforce: { title: 'Salesforce', hex: '#00A1E0' },
  linkedin: { title: 'LinkedIn', hex: '#0A66C2' },
  canva: { title: 'Canva', hex: '#00C4CC' },
  'aws-knowledge': { title: 'AWS', hex: '#232F3E' },
  fireflies: { title: 'Fireflies', hex: '#E5146F' },
};

const NEUTRAL = ['#334155', '#3f3f46', '#1e3a5f', '#3b2f5c', '#14532d', '#4a2c2a', '#0f3d3e', '#3d2f12'];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const BY_SLUG = new Map<string, Brand>();
for (const [id, b] of Object.entries(BRANDS)) {
  BY_SLUG.set(slug(id), b);
  BY_SLUG.set(slug(b.title), b);
}

/**
 * The brand for a template id, falling back to the connector's name so a
 * custom connector called "github" or "Sentry prod" still shows its vendor.
 */
export function brandFor(templateId: string | null | undefined, name?: string): Brand | null {
  if (templateId && BRANDS[templateId]) return BRANDS[templateId]!;
  if (!name) return null;
  const s = slug(name);
  const exact = BY_SLUG.get(s);
  if (exact) return exact;
  // "sentry-prod", "github_work": the longest known brand the name starts with.
  let best: Brand | null = null;
  let bestLen = 4;
  for (const [key, b] of BY_SLUG) if (key.length > bestLen && s.startsWith(key)) { best = b; bestLen = key.length; }
  return best;
}

/** A stable, quiet color for a monogram with no known brand color. */
export function neutralHex(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return NEUTRAL[h % NEUTRAL.length]!;
}

function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** White or near-black, whichever contrasts more with the tile color (WCAG contrast ratio). */
export function glyphOn(hex: string): string {
  const l = luminance(hex);
  return 1.05 / (l + 0.05) >= (l + 0.05) / 0.05 ? '#ffffff' : '#0b0b12';
}

/** One or two letters for a monogram: "Brave Search" → "BS", "mem0" → "M". */
export function monogram(name: string): string {
  const words = name.replace(/[^A-Za-z0-9 ]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase();
  return (words[0]?.[0] ?? '?').toUpperCase();
}
