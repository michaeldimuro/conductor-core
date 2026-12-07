import { z } from 'zod';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, '2–40 lowercase letters, digits and dashes');
const repo = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'GitHub owner/name, e.g. yt-dlp/yt-dlp');
const pkg = z.string().regex(/^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,213}$/, 'a package name');
const bin = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

export const pluginAccess = z.strictObject({
  mode: z.enum(['all', 'agents', 'off']),
  agentIds: z.array(z.string().min(1).max(100)).max(500).default([]),
});

export const pluginInstall = z.strictObject({
  version: z.string().regex(/^v?[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/).optional(),
});

export const pluginCheck = z.strictObject({
  ids: z.array(slug).max(100).optional(),
});

/** The owner's own plugin: a GitHub repo installed as an npm package, a PyPI package or a release binary. */
export const customPlugin = z.strictObject({
  id: slug,
  name: z.string().trim().min(1).max(80),
  summary: z.string().trim().min(1).max(300),
  repo,
  homepage: z.string().url().max(500).optional(),
  install: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('npm'), package: pkg }),
    z.strictObject({ type: z.literal('pip'), package: pkg, python: z.string().regex(/^3\.\d{1,2}$/).optional() }),
    z.strictObject({ type: z.literal('github-binary'), assets: z.strictObject({ darwin: z.string().max(200).optional(), linux: z.string().max(200).optional() }), bin }),
  ]),
  bins: z.array(bin).max(10).default([]),
  skillsDir: z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/).refine((d) => !d.split('/').includes('..'), 'no .. segments').optional(),
  usage: z.string().trim().min(1).max(2000),
});
