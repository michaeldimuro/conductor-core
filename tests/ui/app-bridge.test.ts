import { describe, expect, it } from 'vitest';
import { bridgeFilePath, bridgePath, bridgeQuery, bridgeRoute } from '../../ui/src/lib/app-bridge.js';

describe('workspace app bridge: anything in its own organization, nothing outside it', () => {
  it('reaches every route of the org, reads and writes alike', () => {
    expect(bridgePath('GET', '/trackers/deals/records')).toBe('/trackers/deals/records');
    expect(bridgePath('GET', '/issues/12/')).toBe('/issues/12');
    expect(bridgePath('GET', '/')).toBe('');
    for (const [m, p] of [['GET', '/connectors'], ['POST', '/agents/jules/run'], ['DELETE', '/tracker-records/trr_1'], ['PATCH', '/goals/g1'], ['PUT', '/apps/other/data/x'], ['post', '/approvals/apr_1/decide']] as const) {
      expect(bridgePath(m, p)).toBe(p);
    }
  });

  it('can never climb out of the org (the dashboard prefixes /orgs/<this org>)', () => {
    for (const p of ['/../other-org/issues', '/trackers/../../orgs/other', '/trackers/%2e%2e/x', '/trackers/a%2Fb', '/a%5cb', 'issues', '//evil.test/x', '/issues?orgId=other', '/issues#x', '/issues\\x']) {
      expect(() => bridgePath('GET', p)).toThrow();
    }
    expect(() => bridgePath('TRACE', '/issues')).toThrow();
  });

  it('files, routes and queries', () => {
    expect(bridgeFilePath('run_1/shot.png')).toBe('/artifacts/files/run_1/shot.png');
    expect(bridgeFilePath('/issues/12/artifacts/x.png')).toBe('/issues/12/artifacts/x.png');
    expect(() => bridgeFilePath('../other/x.png')).toThrow();
    expect(bridgeRoute('/issues/12')).toBe('/issues/12');
    expect(() => bridgeRoute('https://evil.test')).toThrow();
    expect(() => bridgeRoute('//evil.test')).toThrow();
    expect(() => bridgeRoute('/../../o/other-org')).toThrow();
    expect(bridgeQuery({ status: ['todo', 'doing'], limit: 5, skip: undefined })).toEqual({ status: 'todo,doing', limit: '5' });
  });
});
