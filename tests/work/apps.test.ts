import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgService, WorkService } from '../../src/contracts/org-work.js';
import type { BuiltinToolProvider } from '../../src/contracts/tools.js';
import { OWNER } from '../../src/contracts/types.js';
import { FrameTokens, framePolicy, injectSdk } from '../../src/api/app-frame.js';
import { appRoutes } from '../../src/api/routes/apps.js';
import type { Services } from '../../src/daemon/container.js';
import { buildSystemPrompt } from '../../src/runtime/prompt.js';
import { appIndex, createTasksToolProvider, createTrackerService, createWorkService, createWorkspaceAppService, type WorkspaceAppService } from '../../src/work/index.js';
import { imageUrls } from '../../src/work/tracker-schemas.js';
import { createTestKernel, type TestKernel } from '../helpers/kernel.js';
import { createFakeOrg, errorOf, mockApprovals, payloadOf, recordEvents, seedCompany, toolCtx, type Fixture } from './helpers.js';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('workspace apps: agent-built micro apps in the dashboard', () => {
  let k: TestKernel;
  let org: OrgService;
  let work: WorkService;
  let apps: WorkspaceAppService;
  let tools: BuiltinToolProvider;
  let f: Fixture;

  beforeEach(() => {
    k = createTestKernel();
    org = createFakeOrg(k);
    work = createWorkService(k, { org });
    apps = createWorkspaceAppService(k, org);
    tools = createTasksToolProvider(k, { work, org, approvals: mockApprovals(), trackers: createTrackerService(k, org), apps });
    f = seedCompany(k);
  });
  afterEach(() => k.dispose());

  it('an agent defines an app, writes text and binary files, and every change is versioned with history', async () => {
    const ev = recordEvents(k);
    const listed = payloadOf<{ apps: unknown[]; guide: string }>(await tools.call(toolCtx(f.dev), 'list_apps', {}));
    expect(listed.apps).toEqual([]);
    expect(listed.guide).toContain('window.conductor');

    const def = payloadOf<{ created: { slug: string; version: number; mounts: { page: boolean; record: string[] } } }>(
      await tools.call(toolCtx(f.dev), 'define_app', { slug: 'deal-gallery', name: 'Deal gallery', description: 'Photos of every open deal', mounts: { record: ['deals'] } }),
    );
    expect(def.created).toMatchObject({ slug: 'deal-gallery', version: 1, mounts: { page: true, record: ['deals'] } });

    const wrote = payloadOf<{ written: Array<{ path: string; bytes: number }>; app: { version: number } }>(await tools.call(toolCtx(f.dev), 'write_app_files', {
      app: 'deal-gallery',
      files: [
        { path: 'index.html', content: '<!doctype html><html><head><title>G</title></head><body><div id="root"></div><script type="module" src="./app.js"></script></body></html>' },
        { path: 'app.js', content: 'const ctx = await conductor.ready(); document.title = ctx.app.name;' },
        { path: 'assets/dot.png', base64: PNG_1PX },
      ],
      note: 'first version',
    }));
    expect(wrote.written.map((w) => w.path)).toEqual(['index.html', 'app.js', 'assets/dot.png']);
    expect(wrote.app.version).toBe(2);
    expect(apps.files(f.org.id, 'deal-gallery').map((x) => x.path)).toEqual(['app.js', 'assets/dot.png', 'index.html']);
    expect(apps.readFile(f.org.id, 'deal-gallery', 'assets/dot.png').text).toBeNull();

    // Another agent improves it: reads, then replaces and deletes.
    const read = payloadOf<{ text: string }>(await tools.call(toolCtx(f.marketer), 'read_app_file', { app: 'deal-gallery', path: 'app.js' }));
    expect(read.text).toContain('conductor.ready');
    await tools.call(toolCtx(f.marketer), 'write_app_files', { app: 'deal-gallery', files: [{ path: 'app.js', content: '/* v2 */' }], delete: ['assets/dot.png'], note: 'lighter' });

    const detail = payloadOf<{ app: { version: number; updatedBy: string }; history: Array<{ version: number; change: string; summary: string; actorId: string }> }>(
      await tools.call(toolCtx(f.dev), 'list_apps', { app: 'deal-gallery' }),
    );
    expect(detail.app.version).toBe(3);
    expect(detail.app.updatedBy).toBe(`agent:${f.marketer.id}`);
    expect(detail.history.map((h) => [h.version, h.change, h.summary])).toEqual([[3, 'files', 'lighter'], [2, 'files', 'first version'], [1, 'created', 'created "Deal gallery"']]);
    expect(ev.of('app.changed').map((e) => e.change)).toEqual(['created', 'files', 'files']);
  });

  it('keeps apps inside their folder and refuses autonomy-0 builders', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'board', name: 'Board' });
    for (const path of ['../escape.html', 'a/../../b', '.env', 'x/.git/config', '_conductor/sdk.js', 'a\\b.js']) {
      const r = await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'board', files: [{ path, content: 'x' }] });
      expect(errorOf(r)).toMatch(/validation|invalid/);
    }
    expect(errorOf(await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'board', files: [{ path: 'a.txt', content: 'x', base64: 'eA==' }] }))).toMatch(/exactly one/);
    // An absolute-looking path is taken as relative to the app: it can never leave the app's folder.
    await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'board', files: [{ path: '/etc/passwd', content: 'x' }] });
    expect(apps.files(f.org.id, 'board').map((x) => x.path)).toEqual(['etc/passwd']);
    expect(errorOf(await tools.call(toolCtx(f.intern), 'define_app', { slug: 'mine', name: 'Mine' }))).toMatch(/autonomy/);
    expect(apps.resolveFile(f.org.id, 'board', '../manifest.json')).toBeNull();
  });

  it('the owner pins apps and trackers to the sidebar; agents cannot', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'pipe', name: 'Pipeline' });
    expect(apps.get(f.org.id, 'pipe').pinned).toBe(true);
    expect(() => apps.define(f.org.id, { slug: 'pipe', pinned: false }, { kind: 'agent', id: f.dev.id })).toThrow(/owner's choice/);
    expect(errorOf(await tools.call(toolCtx(f.dev), 'define_app', { slug: 'pipe', pinned: false }))).toBeTruthy();
    expect(apps.update(f.org.id, 'pipe', { pinned: false, name: 'Deal Pipeline' }, OWNER)).toMatchObject({ pinned: false, name: 'Deal Pipeline' });
    // Apps from before pins: pinned when they have a page.
    const { writeFileSync, readFileSync } = await import('node:fs');
    const file = `${k.paths.appDir(f.org.slug, 'pipe')}/manifest.json`;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    delete raw.pinned;
    writeFileSync(file, JSON.stringify(raw));
    expect(apps.get(f.org.id, 'pipe').pinned).toBe(true);

    const trackers = createTrackerService(k, org);
    const t = trackers.create(f.org.id, { name: 'Deals', stages: [{ key: 'lead', label: 'Lead' }] }, OWNER);
    expect(t.pinned).toBe(false);
    expect(trackers.update(f.org.id, t.slug, { pinned: true }, OWNER).pinned).toBe(true);
  });

  it('has no count or size limits', async () => {
    for (let i = 0; i < 70; i++) apps.define(f.org.id, { slug: `app-${i}`, name: `App ${i}` }, OWNER);
    await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'app-0', files: Array.from({ length: 150 }, (_, i) => ({ path: `p/${i}.json`, content: '{}' })) });
    expect(apps.list(f.org.id)).toHaveLength(70);
    expect(apps.files(f.org.id, 'app-0')).toHaveLength(150);
    for (let i = 0; i < 2100; i++) apps.dataSet(f.org.id, 'app-1', `k${i}`, i, OWNER);
    expect(apps.dataList(f.org.id, 'app-1')).toHaveLength(2100);
    apps.dataSet(f.org.id, 'app-1', 'big', 'x'.repeat(30 * 1024 * 1024), OWNER);
    expect(apps.dataList(f.org.id, 'app-1').find((d) => d.key === 'big')!.bytes).toBeGreaterThan(30 * 1024 * 1024);
  });

  it('the data store is shared between the agent tools and the owner (the app)', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'pickups', name: 'Pickups map' });
    const ev = recordEvents(k);
    await tools.call(toolCtx(f.intern), 'app_data', { app: 'pickups', op: 'set', key: 'stops', value: [{ lat: 39.6, lng: -74.8, name: 'Hammonton' }] });
    apps.dataSet(f.org.id, 'pickups', 'note', 'owner typed this', OWNER);
    const all = payloadOf<{ data: Record<string, unknown> }>(await tools.call(toolCtx(f.dev), 'app_data', { app: 'pickups', op: 'get' }));
    expect(all.data).toEqual({ stops: [{ lat: 39.6, lng: -74.8, name: 'Hammonton' }], note: 'owner typed this' });
    expect(payloadOf<{ deleted: boolean }>(await tools.call(toolCtx(f.dev), 'app_data', { app: 'pickups', op: 'delete', key: 'note' })).deleted).toBe(true);
    expect(ev.of('app.data').map((e) => `${e.change}:${e.key}`)).toEqual(['set:stops', 'set:note', 'deleted:note']);
  });

  it('archiving hides an app; only its creator or a lead deletes it', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'chart', name: 'Profit chart', mounts: { overview: true } });
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'chart', status: 'archived' });
    expect(apps.list(f.org.id)).toEqual([]);
    expect(apps.list(f.org.id, { includeArchived: true })).toHaveLength(1);
    expect(() => apps.remove(f.org.id, 'chart', { kind: 'agent', id: f.junior.id })).toThrow(/creator or a lead/);
    apps.remove(f.org.id, 'chart', OWNER);
    expect(apps.find(f.org.id, 'chart')).toBeNull();
  });

  it('every agent prompt lists the apps and asks agents to build and improve them', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'deal-gallery', name: 'Deal gallery', description: 'Photos of open deals', mounts: { record: ['deals'] } });
    const prompt = buildSystemPrompt({
      org: f.org, dept: f.eng, agent: f.dev, manager: null, reports: [], recall: { profile: '', ownerModel: '', memories: [] },
      skills: [], budgetRemainingUsd: null, nativeSkills: false, apps: appIndex(k, apps, f.org.id),
    });
    expect(prompt).toContain('## Workspace apps');
    expect(prompt).toContain('Deal gallery (`deal-gallery`, v1, page, record:deals): Photos of open deals');
    expect(prompt).toMatch(/never tell the owner the dashboard "cannot show" or "cannot do" something: build it/);
    expect(prompt).toMatch(/every API of your organization \(never another organization/);
    expect(prompt).toMatch(/Any agent may improve any app/);
  });

  it('keeps every app inside its own organization', async () => {
    const other = seedCompany(k, 'Other Co');
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'mine', name: 'Mine' });
    await tools.call(toolCtx(f.dev), 'app_data', { app: 'mine', op: 'set', key: 'secret', value: 1 });
    // Another org's agents see neither the app nor its data, and cannot write to it.
    expect(payloadOf<{ apps: unknown[] }>(await tools.call(toolCtx(other.dev), 'list_apps', {})).apps).toEqual([]);
    expect(errorOf(await tools.call(toolCtx(other.dev), 'app_data', { app: 'mine', op: 'get' }))).toMatch(/not_found/);
    expect(errorOf(await tools.call(toolCtx(other.dev), 'write_app_files', { app: 'mine', files: [{ path: 'x.html', content: 'x' }] }))).toMatch(/not_found/);
    // A frame token minted for one org's app serves nothing of another org.
    const tokens = new FrameTokens(() => k.clock.now());
    const server = Fastify({ routerOptions: { maxParamLength: 8192 } });
    appRoutes(server, { apps, kernel: k } as unknown as Services, tokens);
    await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'mine', files: [{ path: 'index.html', content: 'ours' }] });
    expect((await server.inject({ method: 'GET', url: `/app-frames/${tokens.mint(other.org.id, 'mine').token}/` })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: `/app-frames/${tokens.mint(f.org.id, 'mine').token}/` })).body).toContain('ours');
    await server.close();
  });

  it('serves frames by capability token, with the SDK injected and a sandbox policy', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'deal-gallery', name: 'Deal gallery' });
    await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'deal-gallery', files: [
      { path: 'index.html', content: '<html><head><title>x</title></head><body>hi</body></html>' },
      { path: 'app.js', content: 'export const x = 1;' },
    ] });
    const tokens = new FrameTokens(() => k.clock.now());
    const server = Fastify({ routerOptions: { maxParamLength: 8192 } });
    appRoutes(server, { apps, kernel: k } as unknown as Services, tokens);
    const { token } = tokens.mint(f.org.id, 'deal-gallery');

    const page = await server.inject({ method: 'GET', url: `/app-frames/${token}/`, headers: { host: 'mac.example.ts.net' } });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.body).toMatch(/<head><script data-conductor-sdk>[\s\S]*window\.conductor = c;[\s\S]*<\/script><title>x<\/title>/);
    const csp = String(page.headers['content-security-policy']);
    expect(csp).toMatch(/^sandbox allow-scripts allow-forms allow-popups/);
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain('img-src');
    expect(csp).toContain('https://mac.example.ts.net');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(page.headers['cross-origin-resource-policy']).toBe('cross-origin');

    const js = await server.inject({ method: 'GET', url: `/app-frames/${token}/app.js` });
    expect(js.headers['content-type']).toContain('text/javascript');
    expect(js.body).toBe('export const x = 1;');
    // A client-side route falls back to the entry page; a missing asset is a 404.
    expect((await server.inject({ method: 'GET', url: `/app-frames/${token}/deals/123` })).body).toContain('hi');
    expect((await server.inject({ method: 'GET', url: `/app-frames/${token}/missing.png` })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: `/app-frames/${token}/..%2Fmanifest.json` })).statusCode).toBe(404);

    const forged = `${token.split('.')[0]}.AAAA`;
    expect((await server.inject({ method: 'GET', url: `/app-frames/${forged}/` })).statusCode).toBe(403);
    k.clock.advance(13 * 60 * 60 * 1000);
    expect((await server.inject({ method: 'GET', url: `/app-frames/${token}/` })).statusCode).toBe(403);
    await server.close();
  });

  it('injects the SDK into documents with or without a head', () => {
    expect(injectSdk('<p>x</p>')).toMatch(/^<script data-conductor-sdk>/);
    expect(injectSdk('<!doctype html><p>x</p>')).toMatch(/^<!doctype html><script data-conductor-sdk>/);
    expect(injectSdk('<html lang="en"><body/></html>')).toMatch(/^<html lang="en"><script data-conductor-sdk>/);
    expect(framePolicy({ headers: {} } as never)).toContain("default-src 'self'");
  });
});

describe('tracker pictures', () => {
  it('reads picture URLs from arrays, lists and Markdown, dropping anything else', () => {
    const fb = 'https://scontent-iad6-1.xx.fbcdn.net/v/t39/1.jpg?stp=dst-jpg_p720x720&_nc_cat=102';
    expect(imageUrls([fb, 'https://x.test/2.png'])).toEqual([fb, 'https://x.test/2.png']);
    expect(imageUrls(`![](${fb})\n![front](https://x.test/2.png "front")`)).toEqual([fb, 'https://x.test/2.png']);
    expect(imageUrls(`${fb}, https://x.test/2.png ${fb}`)).toEqual([fb, 'https://x.test/2.png']);
    expect(imageUrls('javascript:alert(1) ftp://x/y.png')).toEqual([]);
  });

  it('image and images fields coerce on write', async () => {
    const k = createTestKernel();
    try {
      const org = createFakeOrg(k);
      const trackers = createTrackerService(k, org);
      const f = seedCompany(k);
      trackers.create(f.org.id, {
        name: 'Deals', slug: 'deals', stages: [{ key: 'found', label: 'Found' }],
        fields: [{ key: 'photo', label: 'Photo', type: 'image' }, { key: 'photos', label: 'Photos', type: 'images' }],
      }, OWNER);
      const { record } = trackers.upsertRecord(f.org.id, 'deals', {
        title: 'EZ-GO cart', values: { photo: '![](https://x.test/1.jpg)', photos: ['https://x.test/1.jpg', 'https://x.test/2.jpg'] },
      }, OWNER);
      expect(record.values).toEqual({ photo: 'https://x.test/1.jpg', photos: ['https://x.test/1.jpg', 'https://x.test/2.jpg'] });
      expect(() => trackers.upsertRecord(f.org.id, 'deals', { id: record.id, values: { photos: 'not a url' } }, OWNER)).toThrow(/picture URLs/);
      const many = Array.from({ length: 120 }, (_, i) => `https://x.test/${i}.jpg`);
      expect(trackers.upsertRecord(f.org.id, 'deals', { id: record.id, values: { photos: many } }, OWNER).record.values.photos).toHaveLength(120);
    } finally {
      k.dispose();
    }
  });
});
