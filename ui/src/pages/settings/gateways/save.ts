import { api } from '../../../lib/api.js';
import type { Gateway } from '../../../lib/api.js';
import type { Draft, Platform } from './platforms.js';

const slugify = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Where a new gateway's credentials are stored, never reusing another gateway's secret. */
export function defaultSecretRef(o: { orgSlug: string; allOrgs: boolean; name: string; kind: string; taken: Array<string | null> }): string {
  const stem = `${o.allOrgs ? 'conductor' : `org/${o.orgSlug}`}/gateway/${slugify(o.name) || o.kind}`;
  let ref = stem;
  for (let n = 2; o.taken.includes(ref); n++) ref = `${stem}-${n}`;
  return ref;
}

export interface SaveInput {
  platform: Platform;
  draft: Draft;
  name: string;
  orgId: string | null;
  /** Secret name to store under (and point the gateway at). */
  authRef: string | null;
  /** The saved gateway, when updating. */
  existing: Gateway | null;
  /** Other non-secret config to keep (allow-lists, notify, advanced keys). */
  base: Record<string, unknown>;
}

/** Store the secret (if one was entered), then create or update the gateway row. */
export async function saveGateway(i: SaveInput): Promise<Gateway> {
  const secret = i.platform.secret(i.draft);
  const ref = i.authRef?.trim() || null;
  if (secret && ref) await api.putSecret(ref, secret);
  const saved = i.existing?.config ?? {};
  const allowed = [...new Set([...(Array.isArray(i.base.allowedChatIds) ? i.base.allowedChatIds.map(String) : []), ...i.platform.allowList(i.draft)])];
  const config = { ...i.base, ...i.platform.config(i.draft, saved), allowedChatIds: allowed };
  const input = { name: i.name.trim(), orgId: i.orgId, config, authRef: ref ?? i.existing?.authRef ?? null };
  if (i.existing) return api.updateGateway(i.existing.id, input);
  return api.createGateway({ ...input, kind: i.platform.kind });
}
