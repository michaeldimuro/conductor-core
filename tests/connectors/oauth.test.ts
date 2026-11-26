import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { createConnectorGateway } from '../../src/connectors/index.js';
import type { ConnectorGateway } from '../../src/contracts/services.js';
import type { Agent, Organization } from '../../src/contracts/rows.js';
import { OWNER } from '../../src/contracts/types.js';
import { fakeApprovals, fakeOrg, runCtx, startHttpMcp, textOf, type HttpFixture } from './helpers.js';

const REDIRECT = 'http://127.0.0.1:4319/api/v1/connectors/oauth/callback';

const readBody = (req: IncomingMessage) => new Promise<string>((resolve) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => resolve(data));
});

/** A vendor that registers clients, checks PKCE and rotates tokens: the shape of real MCP OAuth servers. */
function vendor(upstream: HttpFixture) {
  const state = { registrations: 0, challenge: '', issued: 0, lastGrant: '', refreshes: 0 };
  upstream.asMetadata = { registration_endpoint: `${upstream.origin}/register`, grant_types_supported: ['authorization_code', 'refresh_token'] };
  upstream.extra = (req, res, url) => {
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/register' && req.method === 'POST') {
      void readBody(req).then((raw) => {
        state.registrations++;
        const meta = JSON.parse(raw) as Record<string, unknown>;
        json(201, { ...meta, client_id: `client-${state.registrations}` });
      });
      return true;
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      void readBody(req).then((raw) => {
        const p = new URLSearchParams(raw);
        state.lastGrant = p.get('grant_type') ?? '';
        if (state.lastGrant === 'authorization_code') {
          const verifier = p.get('code_verifier') ?? '';
          const ok = p.get('code') === 'code-1' && createHash('sha256').update(verifier).digest('base64url') === state.challenge && p.get('redirect_uri') === REDIRECT;
          if (!ok) return json(400, { error: 'invalid_grant' });
        } else if (state.lastGrant === 'refresh_token') {
          if (p.get('refresh_token') !== `rt-${state.issued}`) return json(400, { error: 'invalid_grant' });
          state.refreshes++;
        } else return json(400, { error: 'unsupported_grant_type' });
        state.issued++;
        upstream.requireBearer = `at-${state.issued}`;
        return json(200, { access_token: `at-${state.issued}`, refresh_token: `rt-${state.issued}`, expires_in: 3600, token_type: 'Bearer' });
      });
      return true;
    }
    return false;
  };
  return state;
}

describe('connector OAuth sign-in', () => {
  let k: TestKernel;
  let gw: ConnectorGateway;
  let org: Organization;
  let agent: Agent;
  let upstream: HttpFixture;

  beforeEach(async () => {
    k = createTestKernel();
    gw = createConnectorGateway(k, { approvals: fakeApprovals(k), org: fakeOrg(k) }, { toolCacheTtlMs: 0 });
    org = seedOrg(k);
    agent = seedAgent(k, org.id, seedDept(k, org.id).id, 'Ada', { autonomyLevel: 3 });
    upstream = await startHttpMcp([{ name: 'list_tasks', description: 'List tasks' }]);
    upstream.requireBearer = 'nobody-has-this';
  });
  afterEach(async () => {
    await gw.close();
    await upstream.close();
    k.dispose();
  });

  const install = () => gw.install(org.id, { name: 'tasks', kind: 'mcp_http', config: { url: upstream.url, auth: { type: 'oauth' } }, authRef: 'org/acme/connector/tasks' }, OWNER);

  it('registers itself, signs in with PKCE, calls with the token, and refreshes it before expiry', async () => {
    const v = vendor(upstream);
    const c = await install();
    expect(await gw.oauthStatus(org.id, c.id)).toMatchObject({ signedIn: false });

    const { authorizationUrl } = await gw.oauthStart(org.id, c.id, REDIRECT, OWNER);
    const auth = new URL(authorizationUrl);
    expect(auth.origin + auth.pathname).toBe(`${upstream.origin}/authorize`);
    expect(auth.searchParams.get('client_id')).toBe('client-1');
    expect(auth.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256');
    expect(auth.searchParams.get('resource')).toBe(upstream.url);
    v.challenge = auth.searchParams.get('code_challenge')!;

    await expect(gw.oauthFinish('forged-state', 'code-1')).rejects.toThrow(/expired|already used/);
    expect(await gw.oauthFinish(auth.searchParams.get('state')!, 'code-1')).toMatchObject({ connectorId: c.id, name: 'tasks' });
    // The state is single-use.
    await expect(gw.oauthFinish(auth.searchParams.get('state')!, 'code-1')).rejects.toThrow(/expired|already used/);
    expect(await gw.oauthStatus(org.id, c.id)).toMatchObject({ signedIn: true, refreshable: true });
    // Tokens and the registered client live only in the secret store.
    expect(JSON.stringify(gw.get(org.id, c.id))).not.toContain('at-1');
    expect(await k.secrets.get('org/acme/connector/tasks/oauth_client')).toContain('client-1');

    gw.grant(org.id, c.id, agent.id, {}, OWNER);
    const ctx = runCtx(k, agent);
    expect(textOf(await gw.callTool(ctx, 'tasks__list_tasks', {}))).toContain('list_tasks ok');
    expect(upstream.calls.at(-1)?.authorization).toBe('Bearer at-1');

    // Near expiry, the pooled connection is replaced and the refresh token buys a new access token.
    k.clock.advance(3600_000 - 30_000);
    expect(textOf(await gw.callTool(runCtx(k, agent), 'tasks__list_tasks', {}))).toContain('list_tasks ok');
    expect(v.refreshes).toBe(1);
    expect(upstream.calls.at(-1)?.authorization).toBe('Bearer at-2');
    expect(JSON.parse((await k.secrets.get('org/acme/connector/tasks/access_token'))!)).toMatchObject({ access_token: 'at-2', refresh_token: 'rt-2' });

    // A second sign-in reuses the registration for the same redirect URL.
    await gw.oauthStart(org.id, c.id, REDIRECT, OWNER);
    expect(v.registrations).toBe(1);

    await gw.oauthSignOut(org.id, c.id, OWNER);
    expect(await gw.oauthStatus(org.id, c.id)).toMatchObject({ signedIn: false });
  });

  it('asks for an OAuth app when the server does not register clients, and uses one when given', async () => {
    const c = await install();
    await expect(gw.oauthStart(org.id, c.id, REDIRECT, OWNER)).rejects.toThrow(/client ID/);
    await gw.update(org.id, c.id, { config: { url: upstream.url, auth: { type: 'oauth', clientId: 'my-app', scope: 'tasks:read', params: { access_type: 'offline', prompt: 'consent' } } } }, OWNER);
    await k.secrets.set('org/acme/connector/tasks/OAUTH_CLIENT_SECRET', 'my-app-secret');
    const url = new URL((await gw.oauthStart(org.id, c.id, REDIRECT, OWNER)).authorizationUrl);
    expect(url.searchParams.get('client_id')).toBe('my-app');
    expect(url.searchParams.get('scope')).toBe('tasks:read');
    // Vendor extras (Google's offline access) ride along; core parameters cannot be overridden through them.
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    await expect(gw.update(org.id, c.id, { config: { url: upstream.url, auth: { type: 'oauth', params: { redirect_uri: 'https://evil.example' } } } }, OWNER)).rejects.toThrow();
  });

  it('refuses sign-in for connectors that do not use OAuth', async () => {
    const c = await gw.install(org.id, { name: 'plain', kind: 'mcp_http', config: { url: upstream.url }, authRef: null }, OWNER);
    await expect(gw.oauthStart(org.id, c.id, REDIRECT, OWNER)).rejects.toThrow(/OAuth|credential/);
  });
});
