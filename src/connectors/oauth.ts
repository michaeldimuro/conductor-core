import { randomUUID } from 'node:crypto';
import {
  discoverOAuthServerInfo, exchangeAuthorization, refreshAuthorization, registerClient, startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type { AuthorizationServerMetadata, OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Kernel } from '../contracts/kernel.js';
import { OWNER, type Actor } from '../contracts/types.js';
import type { Connector } from '../contracts/rows.js';
import { ConductorError, errorMessage, invalid } from '../shared/errors.js';
import { parseConfig } from './config.js';
import { SecretResolver } from './secrets.js';
import type { ConnectorStore } from './store.js';

/** Secret names under a connector's auth ref. */
export const OAUTH_CLIENT = 'oauth_client';
export const OAUTH_CLIENT_SECRET = 'OAUTH_CLIENT_SECRET';
const DEFAULT_TOKEN = 'access_token';
/** A sign-in started but never finished is forgotten after this long. */
const PENDING_TTL_MS = 10 * 60_000;
/** Refresh a little before expiry so a call never starts with a token about to lapse. */
const REFRESH_EARLY_MS = 60_000;

/** What the secret store holds for a signed-in connector. */
export interface StoredOAuthToken {
  access_token: string;
  refresh_token?: string;
  /** Epoch ms. */
  expires_at?: number;
  token_type?: string;
  scope?: string;
}

interface Pending {
  orgId: string;
  connectorId: string;
  tokenRef: string;
  serverUrl: string;
  authServerUrl: string;
  metadata: AuthorizationServerMetadata;
  client: OAuthClientInformationMixed;
  codeVerifier: string;
  redirectUri: string;
  resource: URL;
  expires: number;
}

type OAuthAuth = { type: string; secretRef?: string; clientId?: string; scope?: string; params?: Record<string, string> };

function oauthOf(connector: Connector): OAuthAuth {
  if (connector.kind !== 'mcp_http') throw invalid(`${connector.name} is not a remote MCP server, so it has no sign-in`);
  const config = parseConfig('mcp_http', connector.config);
  if (config.auth?.type !== 'oauth') throw invalid(`${connector.name} does not use OAuth sign-in`);
  return withClientId(config.auth, config);
}

/** The owner's OAuth app client ID: `auth.clientId`, or the editable `oauthClientId` setting templates expose. */
export function withClientId(auth: OAuthAuth, config: Record<string, unknown>): OAuthAuth {
  const fromSetting = typeof config.oauthClientId === 'string' && config.oauthClientId.trim() ? config.oauthClientId.trim() : undefined;
  return auth.clientId || !fromSetting ? auth : { ...auth, clientId: fromSetting };
}

function toStored(tokens: OAuthTokens, now: number, previous?: StoredOAuthToken): StoredOAuthToken {
  return {
    access_token: tokens.access_token,
    // Servers that rotate refresh tokens send a new one; others keep the old one valid.
    ...(tokens.refresh_token ?? previous?.refresh_token ? { refresh_token: tokens.refresh_token ?? previous?.refresh_token } : {}),
    ...(typeof tokens.expires_in === 'number' ? { expires_at: now + tokens.expires_in * 1000 } : {}),
    ...(tokens.token_type ? { token_type: tokens.token_type } : {}),
    ...(tokens.scope ? { scope: tokens.scope } : {}),
  };
}

/** A stored token: bare string (pasted) or the JSON this module writes; `expires_at` in seconds or ms. */
export function parseStoredToken(raw: string | null): StoredOAuthToken | null {
  if (!raw?.trim()) return null;
  if (!raw.trim().startsWith('{')) return { access_token: raw.trim() };
  try {
    const t = JSON.parse(raw) as Partial<StoredOAuthToken> & { expires_at?: unknown };
    if (typeof t.access_token !== 'string' || !t.access_token) return null;
    const exp = typeof t.expires_at === 'number' ? (t.expires_at < 1e12 ? t.expires_at * 1000 : t.expires_at) : undefined;
    return { ...t, access_token: t.access_token, ...(exp !== undefined ? { expires_at: exp } : {}) } as StoredOAuthToken;
  } catch {
    return null;
  }
}

/**
 * OAuth 2.1 sign-in for remote MCP servers (MCP authorization spec): protected-resource
 * and authorization-server discovery, dynamic client registration when the server
 * offers it (else a client ID the owner registered), PKCE, code exchange, and
 * refresh on use. Tokens and client credentials live only in the secret store.
 */
export class ConnectorOAuth {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly k: Kernel,
    private readonly store: ConnectorStore,
    private readonly invalidate: (connectorId: string) => void | Promise<void>,
  ) {}

  private resolver(orgId: string, connector: Connector): SecretResolver {
    if (!connector.authRef) throw invalid(`${connector.name} has no credential reference to store its sign-in under`);
    return new SecretResolver(this.k.secrets, [connector.authRef], this.store.org(orgId).slug);
  }

  /** Whether the connector holds a sign-in, and until when its access token is good. */
  async status(orgId: string, connectorId: string): Promise<{ signedIn: boolean; expiresAt: number | null; refreshable: boolean }> {
    const connector = this.store.get(orgId, connectorId);
    const auth = oauthOf(connector);
    const token = parseStoredToken(await this.resolver(orgId, connector).lookup(auth.secretRef ?? DEFAULT_TOKEN));
    return { signedIn: !!token, expiresAt: token?.expires_at ?? null, refreshable: !!token?.refresh_token };
  }

  /** Begin sign-in: returns the vendor's authorization page for the owner's browser. */
  async start(orgId: string, connectorId: string, redirectUri: string, actor: Actor): Promise<{ authorizationUrl: string }> {
    const connector = this.store.get(orgId, connectorId);
    const auth = oauthOf(connector);
    const resolver = this.resolver(orgId, connector);
    const serverUrl = new URL(await resolver.value(parseConfig('mcp_http', connector.config).url, 'config.url'));
    let info: Awaited<ReturnType<typeof discoverOAuthServerInfo>>;
    try {
      info = await discoverOAuthServerInfo(serverUrl);
    } catch (e) {
      throw new ConductorError('unavailable', `could not reach ${serverUrl.host} to start sign-in: ${errorMessage(e)}`);
    }
    const metadata = info.authorizationServerMetadata;
    if (!metadata) throw new ConductorError('unavailable', `${serverUrl.host} does not publish OAuth metadata, so it cannot be signed in to from here`);
    const client = await this.client(connector, resolver, auth, info.authorizationServerUrl, metadata, redirectUri);
    const resource = new URL(info.resourceMetadata?.resource ?? serverUrl.href);
    const scope = auth.scope ?? info.resourceMetadata?.scopes_supported?.join(' ');
    const state = randomUUID();
    const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, {
      metadata, clientInformation: client, redirectUrl: redirectUri, state, resource, ...(scope ? { scope } : {}),
    });
    // Only the allow-listed extras from the config schema; never state, PKCE, redirect or scope.
    for (const [name, value] of Object.entries(auth.params ?? {})) authorizationUrl.searchParams.set(name, value);
    this.sweep();
    this.pending.set(state, {
      orgId, connectorId, tokenRef: `${connector.authRef}/${auth.secretRef ?? DEFAULT_TOKEN}`, serverUrl: serverUrl.href,
      authServerUrl: info.authorizationServerUrl, metadata, client, codeVerifier, redirectUri, resource, expires: this.k.clock.now() + PENDING_TTL_MS,
    });
    this.k.audit.record({ orgId, actor, action: 'connector.sign_in_started', entityKind: 'connector', entityId: connectorId, data: { host: serverUrl.host } });
    return { authorizationUrl: authorizationUrl.href };
  }

  /** The vendor redirected back: exchange the code and store the tokens. */
  async finish(state: string, code: string): Promise<{ orgId: string; connectorId: string; name: string }> {
    this.sweep();
    const p = this.pending.get(state);
    if (!p) throw invalid('this sign-in link has expired or was already used; start again from Connectors');
    this.pending.delete(state);
    let tokens: OAuthTokens;
    try {
      tokens = await exchangeAuthorization(p.authServerUrl, {
        metadata: p.metadata, clientInformation: p.client, authorizationCode: code, codeVerifier: p.codeVerifier, redirectUri: p.redirectUri, resource: p.resource,
      });
    } catch (e) {
      throw new ConductorError('unavailable', `the sign-in could not be completed: ${errorMessage(e)}`);
    }
    await this.k.secrets.set(p.tokenRef, JSON.stringify(toStored(tokens, this.k.clock.now())));
    const connector = this.store.get(p.orgId, p.connectorId);
    if (connector.lastError) this.store.setHealth(p.orgId, p.connectorId, null);
    await this.invalidate(p.connectorId);
    this.k.audit.record({ orgId: p.orgId, actor: OWNER, action: 'connector.signed_in', entityKind: 'connector', entityId: p.connectorId, data: { name: connector.name } });
    return { orgId: p.orgId, connectorId: p.connectorId, name: connector.name };
  }

  /** Forget the stored sign-in (the vendor may still list the grant until revoked there). */
  async signOut(orgId: string, connectorId: string, actor: Actor): Promise<void> {
    const connector = this.store.get(orgId, connectorId);
    const auth = oauthOf(connector);
    await this.k.secrets.delete(`${connector.authRef}/${auth.secretRef ?? DEFAULT_TOKEN}`);
    await this.invalidate(connectorId);
    this.k.audit.record({ orgId, actor, action: 'connector.signed_out', entityKind: 'connector', entityId: connectorId, data: { name: connector.name } });
  }

  /** The owner's own OAuth app, else a cached dynamic registration, else a new one. */
  private async client(
    connector: Connector, resolver: SecretResolver, auth: OAuthAuth, authServerUrl: string, metadata: AuthorizationServerMetadata, redirectUri: string,
  ): Promise<OAuthClientInformationMixed> {
    if (auth.clientId) {
      const secret = await resolver.lookup(OAUTH_CLIENT_SECRET);
      return { client_id: auth.clientId, ...(secret ? { client_secret: secret } : {}) };
    }
    const cachedRef = `${connector.authRef}/${OAUTH_CLIENT}`;
    const cached = await this.k.secrets.get(cachedRef);
    if (cached) {
      try {
        const c = JSON.parse(cached) as OAuthClientInformationMixed & { redirect_uris?: string[] };
        if (c.client_id && (c.redirect_uris ?? []).includes(redirectUri)) return c;
      } catch {
        // Corrupt cache: register again.
      }
    }
    if (!metadata.registration_endpoint) {
      throw invalid(
        `${connector.name}'s sign-in server does not register apps automatically. Create an OAuth app with the vendor using the redirect URL ${redirectUri}, `
        + `then set its client ID in this connector's settings (and its secret as ${OAUTH_CLIENT_SECRET}).`,
      );
    }
    let registered;
    try {
      registered = await registerClient(authServerUrl, {
        metadata,
        clientMetadata: {
          client_name: 'Conductor', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'], token_endpoint_auth_method: 'none',
        },
      });
    } catch (e) {
      throw new ConductorError('unavailable', `${connector.name} refused to register Conductor for sign-in: ${errorMessage(e)}`);
    }
    await this.k.secrets.set(cachedRef, JSON.stringify(registered));
    return registered;
  }

  private sweep(): void {
    const now = this.k.clock.now();
    for (const [state, p] of this.pending) if (p.expires <= now) this.pending.delete(state);
  }
}

/**
 * A usable access token for an OAuth connector, refreshing (and storing the
 * refreshed token) when it has expired or is about to. Null when there is no
 * sign-in or it can no longer be refreshed.
 */
export async function freshAccessToken(k: Kernel, resolver: SecretResolver, auth: OAuthAuth, serverUrl: URL): Promise<{ token: string; expiresAt?: number } | null> {
  const name = auth.secretRef ?? DEFAULT_TOKEN;
  const found = await resolver.find(name);
  const token = parseStoredToken(found?.value ?? null);
  if (!found || !token) return null;
  const now = k.clock.now();
  const current = { token: token.access_token, ...(token.expires_at !== undefined ? { expiresAt: token.expires_at } : {}) };
  if (token.expires_at === undefined || token.expires_at - REFRESH_EARLY_MS > now) return current;
  if (!token.refresh_token) return token.expires_at > now ? current : null;
  try {
    const info = await discoverOAuthServerInfo(serverUrl);
    let client: OAuthClientInformationMixed | null = null;
    if (auth.clientId) {
      const secret = await resolver.lookup(OAUTH_CLIENT_SECRET);
      client = { client_id: auth.clientId, ...(secret ? { client_secret: secret } : {}) };
    } else {
      const raw = await resolver.lookup(OAUTH_CLIENT);
      client = raw ? (JSON.parse(raw) as OAuthClientInformationMixed) : null;
    }
    if (!client) return null;
    const tokens = await refreshAuthorization(info.authorizationServerUrl, {
      metadata: info.authorizationServerMetadata, clientInformation: client, refreshToken: token.refresh_token,
      resource: new URL(info.resourceMetadata?.resource ?? serverUrl.href),
    });
    const stored = toStored(tokens, now, token);
    await k.secrets.set(found.ref, JSON.stringify(stored));
    resolver.used.push(tokens.access_token);
    return { token: stored.access_token, ...(stored.expires_at !== undefined ? { expiresAt: stored.expires_at } : {}) };
  } catch (e) {
    k.log.warn({ err: errorMessage(e), host: serverUrl.host }, 'connector OAuth refresh failed');
    return token.expires_at > now ? current : null;
  }
}

/** Reconnect this long before a pooled connection's access token lapses, so the reconnect refreshes it. */
export const RECONNECT_BEFORE_EXPIRY_MS = REFRESH_EARLY_MS;
