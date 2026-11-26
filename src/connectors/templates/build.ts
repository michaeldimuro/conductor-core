type SecretRef = { secretRef: string };

/** `NAME → { secretRef: NAME }` for each secret, plus non-secret literals. */
export function env(secrets: string[], literals: Record<string, string> = {}): Record<string, string | SecretRef> {
  return { ...literals, ...Object.fromEntries(secrets.map((s) => [s, { secretRef: s }])) };
}

/** A stdio server started with `npx -y <package> [...args]`. */
export const npx = (pkg: string, secrets: string[], opts: { args?: string[]; literals?: Record<string, string> } = {}) => ({
  command: 'npx', args: ['-y', pkg, ...(opts.args ?? [])], env: env(secrets, opts.literals),
});

/** A stdio server started with `uvx <package>`. */
export const uvx = (pkg: string, secrets: string[], args: string[] = []) => ({ command: 'uvx', args: [pkg, ...args], env: env(secrets) });

/** A remote MCP endpoint the owner signs in to (OAuth 2.1); the token lands under `access_token`. */
export const signIn = (url: string, scope?: string, params?: Record<string, string>) => ({
  url, auth: { type: 'oauth', ...(scope ? { scope } : {}), ...(params ? { params } : {}) },
});

/** A remote MCP endpoint that takes either an OAuth sign-in or an API key (the key is used while not signed in). */
export const signInOrKey = (url: string, apiKeyRef: string, opts: { scope?: string; header?: string } = {}) => ({
  url, auth: { type: 'oauth', apiKeyRef, ...(opts.scope ? { scope: opts.scope } : {}), ...(opts.header ? { apiKeyHeader: opts.header } : {}) },
});

/** A Composio session limited to one app's toolkit (needs a Composio project API key). */
export const composioApp = (toolkit: string) => ({ entityMode: 'org', apiKeyRef: 'COMPOSIO_API_KEY', toolkit });

/** A remote MCP endpoint authenticated with a bearer token. */
export const bearer = (url: string, secret: string) => ({ url, auth: { type: 'bearer', secretRef: secret } });
