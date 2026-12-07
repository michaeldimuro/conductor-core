import type { FastifyInstance } from 'fastify';
import type { Services } from '../../daemon/container.js';
import { OWNER } from '../../contracts/types.js';
import { ConductorError } from '../../shared/errors.js';
import type { PluginDto, PluginManifest, PluginService } from '../../plugins/index.js';
import { body, orgOf, param, resolveAgent } from '../http.js';
import { optionalBody } from '../schemas/common.js';
import { customPlugin, pluginAccess, pluginCheck, pluginInstall } from '../schemas/plugins.js';

function present(p: PluginService | undefined): PluginService {
  if (!p) throw new ConductorError('unavailable', 'plugins are not supported by this daemon build');
  return p;
}

/** Plugins: the catalog and the owner's own, install / update from upstream, version checks, which agents may use each. */
export function pluginRoutes(app: FastifyInstance, s: Services): void {
  const plugins = (): PluginService => present(s.plugins);

  app.get('/orgs/:orgId/plugins', async (req): Promise<PluginDto[]> => plugins().list(orgOf(s, req).id));
  app.get('/orgs/:orgId/plugins/:pluginId', async (req): Promise<PluginDto> => plugins().get(orgOf(s, req).id, param(req, 'pluginId')));

  app.post('/orgs/:orgId/plugins', async (req): Promise<PluginDto> => {
    const input = body(req, customPlugin);
    const manifest: PluginManifest = {
      id: input.id, name: input.name, summary: input.summary, kind: 'external', repo: input.repo,
      homepage: input.homepage ?? `https://github.com/${input.repo}`,
      install: input.install, bins: input.bins.length ? input.bins : input.install.type === 'github-binary' ? [input.install.bin] : [],
      ...(input.skillsDir ? { skills: { repoDir: input.skillsDir } } : {}),
      runner: { timeoutSec: 900 },
      usage: input.usage,
    };
    return plugins().addCustom(orgOf(s, req).id, manifest, OWNER);
  });

  /** Install, or update to the latest release (or `version`). Returns at once with status `installing`. */
  app.post('/orgs/:orgId/plugins/:pluginId/install', async (req): Promise<PluginDto> => {
    const input = body(req, optionalBody(pluginInstall)) ?? {};
    return plugins().install(orgOf(s, req).id, param(req, 'pluginId'), OWNER, input.version);
  });

  /** Check upstream for new releases now (all plugins, or `ids`), with what changed since the installed one. */
  app.post('/orgs/:orgId/plugins/check', async (req): Promise<PluginDto[]> => {
    const orgId = orgOf(s, req).id;
    const input = body(req, optionalBody(pluginCheck)) ?? {};
    await plugins().checkUpdates(orgId, input.ids);
    return plugins().list(orgId);
  });

  app.put('/orgs/:orgId/plugins/:pluginId/access', async (req): Promise<PluginDto> => {
    const orgId = orgOf(s, req).id;
    const input = body(req, pluginAccess);
    const agentIds = input.agentIds.map((a) => resolveAgent(s, orgId, a).id);
    return plugins().setAccess(orgId, param(req, 'pluginId'), input.mode, agentIds, OWNER);
  });

  app.delete('/orgs/:orgId/plugins/:pluginId', async (req): Promise<{ ok: true }> => {
    await plugins().remove(orgOf(s, req).id, param(req, 'pluginId'), OWNER);
    return { ok: true };
  });
}
