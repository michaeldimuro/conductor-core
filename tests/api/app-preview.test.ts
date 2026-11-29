import Fastify, { type FastifyInstance } from 'fastify';
import { chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OWNER } from '../../src/contracts/types.js';
import { FrameTokens } from '../../src/api/app-frame.js';
import { createAppPreviewer, previewPath, type Previewer } from '../../src/api/app-preview.js';
import { appRoutes } from '../../src/api/routes/apps.js';
import type { Services } from '../../src/daemon/container.js';
import { createTasksToolProvider, createWorkService, createWorkspaceAppService, type WorkspaceAppService } from '../../src/work/index.js';
import { createTestKernel, type TestKernel } from '../helpers/kernel.js';
import { createFakeOrg, mockApprovals, seedCompany, toolCtx, type Fixture } from '../work/helpers.js';

const hasChromium = await chromium.launch().then(async (b) => { await b.close(); return true; }, () => false);

describe.skipIf(!hasChromium)('preview_app: agents see the apps they build', () => {
  let k: TestKernel;
  let apps: WorkspaceAppService;
  let f: Fixture;
  let server: FastifyInstance;
  let previewer: Previewer;
  const writes: string[] = [];

  beforeAll(async () => {
    k = createTestKernel();
    const org = createFakeOrg(k);
    apps = createWorkspaceAppService(k, org);
    f = seedCompany(k);
    server = Fastify({ routerOptions: { maxParamLength: 8192 } });
    await server.register(async (api) => {
      appRoutes(api, { apps, kernel: k } as unknown as Services, tokens);
      // A stand-in for the org API: answers only with the preview's bearer.
      api.get('/orgs/:orgId/trackers', async (req, reply) => {
        if (req.headers.authorization !== 'Bearer preview-token') return reply.code(401).send({ error: { message: 'no' } });
        return [{ slug: 'deals', name: `Deals of ${(req.params as { orgId: string }).orgId}` }];
      });
      api.post('/orgs/:orgId/issues', async () => { writes.push('issue'); return {}; });
    }, { prefix: '/api/v1' });
    await server.listen({ host: '127.0.0.1', port: 0 });
    const port = (server.server.address() as { port: number }).port;
    previewer = createAppPreviewer({
      app: server, apps, tokens, origin: () => `http://127.0.0.1:${port}`, bearer: () => 'preview-token',
      org: (id) => ({ id, slug: 'acme', name: 'Acme' }),
    });
    apps.setPreviewer(previewer.preview);
  });
  const tokens = new FrameTokens(() => Date.now());
  afterAll(async () => {
    await previewer?.close();
    await server?.close();
    k?.dispose();
  });

  it('renders the app with live org data and reports errors, broken images and refused writes', async () => {
    const tools = createTasksToolProvider(k, { work: createWorkService(k, { org: createFakeOrg(k) }), org: createFakeOrg(k), approvals: mockApprovals(), apps });
    apps.define(f.org.id, { slug: 'board', name: 'Board' }, OWNER);
    apps.dataSet(f.org.id, 'board', 'greeting', 'hello from data', OWNER);
    await apps.writeFiles(f.org.id, 'board', [{
      path: 'index.html',
      content: `<!doctype html><html><body style="background:var(--c-bg);color:var(--c-text)"><h1 id="t">loading</h1><img src="https://invalid.invalid/x.png">
<script>
conductor.ready().then(async (ctx) => {
  const t = await conductor.trackers.list();
  const g = await conductor.data.get('greeting');
  let w = 'sent';
  try { await conductor.issues.create({ title: 'x' }); } catch (e) { w = 'refused: ' + e.message; }
  document.getElementById('t').textContent = t[0].name + ' | ' + g + ' | ' + ctx.org.name + ' | ' + ctx.theme.mode + ' | ' + w;
  console.error('boom');
});
</script></body></html>`,
    }], [], OWNER);

    const res = await tools.call(toolCtx(f.dev), 'preview_app', { app: 'board', waitMs: 300 });
    expect(res.isError).toBeFalsy();
    const image = res.content.find((c) => c.type === 'image');
    expect(image).toMatchObject({ mimeType: 'image/jpeg' });
    expect(Buffer.from((image as { data: string }).data, 'base64').length).toBeGreaterThan(2000);
    const report = JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown> & { errors: string[]; calls: Array<{ call: string; ok: boolean }>; brokenImages: string[] };
    expect(report.visibleText).toContain(`Deals of ${f.org.id} | hello from data | Acme | dark | refused: POST /issues was not sent: previews are read-only`);
    expect(report.errors.some((e) => e.includes('boom'))).toBe(true);
    expect(report.brokenImages).toEqual(['https://invalid.invalid/x.png']);
    expect(report.calls).toEqual(expect.arrayContaining([{ call: 'GET /trackers', ok: true }, expect.objectContaining({ call: 'POST /issues', ok: false })]));
    expect(writes).toEqual([]);
  }, 60_000);

  it('previews a record panel at its width and needs files first', async () => {
    apps.define(f.org.id, { slug: 'panel', name: 'Panel', mounts: { page: false, record: ['deals'] } }, OWNER);
    await expect(apps.preview(f.org.id, 'panel')).rejects.toThrow(/no files yet/);
    await apps.writeFiles(f.org.id, 'panel', [{ path: 'index.html', content: '<div id="m"></div><script>conductor.ready().then(c => { document.getElementById("m").textContent = c.mount.kind + ":" + c.mount.recordId; document.body.style.height = "500px"; })</script>' }], [], OWNER);
    const p = await apps.preview(f.org.id, 'panel', { recordId: 'trr_1', waitMs: 300 });
    expect(p.width).toBe(820);
    expect(p.text).toContain('record:trr_1');
    expect(p.contentHeight).toBeGreaterThanOrEqual(500);
    await expect(apps.preview('org_other', 'panel')).rejects.toThrow();
  }, 60_000);

  it('bridge paths stay inside the org', () => {
    expect(previewPath('/trackers/deals')).toBe('/trackers/deals');
    for (const p of ['/../x', '/a/%2e%2e', 'x', '/a?b=1']) expect(() => previewPath(p)).toThrow();
  });
});
