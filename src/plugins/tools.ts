import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { minimalEnv } from '../adapters/shared/proc.js';
import type { Kernel } from '../contracts/kernel.js';
import { jsonResult, type BuiltinToolProvider, type ToolCallContext, type ToolDef, type ToolResult } from '../contracts/tools.js';
import { confine } from '../connectors/files/provider.js';
import { parseWith } from '../connectors/config.js';
import { invalid, notFound } from '../shared/errors.js';
import type { PluginService } from './service.js';
import type { PluginManifest } from './types.js';

const MAX_OUTPUT = 20_000;
const DEFAULT_TIMEOUT_SEC = 600;

const runArgs = z.strictObject({
  plugin: z.string().min(1).max(40),
  args: z.array(z.string().max(4000)).max(200).default([]),
  command: z.string().max(40).optional(),
  cwd: z.string().max(1000).optional(),
  timeoutSec: z.number().int().min(5).max(3600).optional(),
});

/** Refuse a subcommand or flag the plugin forbids (servers that never exit, publishing, self-updates). */
export function deniedArg(m: PluginManifest, args: string[]): string | null {
  for (const d of m.runner?.deny ?? []) {
    if (d.startsWith('-')) {
      const hit = args.find((a) => a === d || a.startsWith(`${d}=`));
      if (hit) return hit;
    } else if (args.find((a) => !a.startsWith('-')) === d) return d;
  }
  return null;
}

/**
 * Paths in the arguments must stay inside the workspace: an absolute path, `~`, or anything with a
 * `..` segment (alone or as `--flag=value`) is resolved and refused when it lands outside. URLs pass.
 */
export function outsidePath(args: string[], cwd: string, workspace: string): string | null {
  const ws = realpathSync(workspace);
  for (const a of args) {
    for (const v of [a, a.includes('=') ? a.slice(a.indexOf('=') + 1) : null]) {
      if (!v || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) continue;
      if (v.startsWith('~')) return a;
      const looksLikePath = isAbsolute(v) || v.split(/[\\/]/).includes('..');
      if (!looksLikePath) continue;
      const abs = resolve(cwd, v);
      const rel = relative(ws, abs);
      const relLexical = relative(resolve(workspace), abs);
      const inside = (r: string): boolean => r === '' || (!r.startsWith('..') && !isAbsolute(r));
      if (!inside(rel) && !inside(relLexical)) return a;
    }
  }
  return null;
}

/** `conductor-plugins`: run an attached plugin's command for the agent, in its workspace, outside the agent sandbox. */
export function createPluginToolProvider(k: Kernel, plugins: PluginService): BuiltinToolProvider {
  function defs(ctx: ToolCallContext): ToolDef[] {
    const list = plugins.runnableIds(ctx.orgId, ctx.agentId);
    if (list.length === 0) return [];
    const names = list.map((m) => `${m.id} (${(m.bins ?? []).join(', ')})`).join('; ');
    return [{
      name: 'run',
      risk: 'write',
      description:
        `Run a command of a plugin attached to you, in your workspace: ${names}. Pass the arguments that would follow the command on a shell line ` +
        '(for HyperFrames, what follows `npx hyperframes`). It runs outside your sandbox, so tools that start Chrome (hyperframes render, snapshot, check) work, ' +
        'and paths must stay inside your workspace. Returns the exit code and the end of the output. Long renders are fine: raise timeoutSec.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          plugin: { type: 'string', enum: list.map((m) => m.id) },
          args: { type: 'array', items: { type: 'string' }, description: 'Arguments, one per item, e.g. ["render", "--quality", "looks", "-o", "out.mp4"].' },
          command: { type: 'string', description: 'Which of the plugin\'s commands (default: its first).' },
          cwd: { type: 'string', description: 'Folder inside your workspace to run in (default: the workspace).' },
          timeoutSec: { type: 'integer', minimum: 5, maximum: 3600 },
        },
        required: ['plugin', 'args'],
      },
    }];
  }

  async function run(ctx: ToolCallContext, raw: Record<string, unknown>): Promise<ToolResult> {
    const a = parseWith(runArgs, raw, 'run arguments');
    const p = plugins.runnable(ctx.orgId, ctx.agentId, a.plugin, a.command);
    if (!p.m.runner) throw invalid(`${p.m.name} is not run through this tool: its commands are on your PATH`);
    const root = realpathSync(ctx.workspacePath);
    const cwd = confine(root, a.cwd ?? '.', ctx.workspacePath);
    const denied = deniedArg(p.m, a.args);
    if (denied) throw invalid(`${p.m.name}: "${denied}" is not available to agents`);
    const escape = outsidePath(a.args, cwd, ctx.workspacePath);
    if (escape) throw invalid(`paths must stay inside your workspace: ${escape}`);
    const timeoutMs = Math.min(a.timeoutSec ?? p.m.runner.timeoutSec ?? DEFAULT_TIMEOUT_SEC, p.m.runner.timeoutSec ?? DEFAULT_TIMEOUT_SEC, 3600) * 1000;
    const cache = Object.fromEntries((p.m.runner.cacheEnv ?? []).map((name) => [name, p.cacheDir]));
    const base = minimalEnv({ ...p.m.runner.env, ...cache });
    const env = { ...base, PATH: [...p.pathDirs, base.PATH].filter(Boolean).join(':') };

    const started = Date.now();
    const out = await new Promise<{ code: number | null; signal: string | null; text: string; timedOut: boolean }>((done) => {
      let text = '';
      let timedOut = false;
      const child = spawn(p.exe, a.args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      const keep = (b: Buffer): void => {
        text += b.toString('utf8');
        if (text.length > MAX_OUTPUT * 2) text = text.slice(-MAX_OUTPUT);
      };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      }, timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        done({ code: null, signal: null, text: `${text}\n${err.message}`, timedOut });
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        done({ code, signal, text, timedOut });
      });
    });
    k.audit.record({
      orgId: ctx.orgId, actor: { kind: 'agent', id: ctx.agentId, runId: ctx.runId }, action: 'plugin.run', entityKind: 'plugin', entityId: p.m.id, runId: ctx.runId,
      data: { args: a.args.slice(0, 30).map((x) => x.slice(0, 200)), exitCode: out.code, ms: Date.now() - started },
    });
    const result = {
      plugin: p.m.id,
      exitCode: out.code,
      ...(out.timedOut ? { timedOut: `stopped after ${timeoutMs / 1000}s: raise timeoutSec or detach the job` } : {}),
      ...(out.signal && !out.timedOut ? { signal: out.signal } : {}),
      seconds: Math.round((Date.now() - started) / 100) / 10,
      output: out.text.length > MAX_OUTPUT ? `…${out.text.slice(-MAX_OUTPUT)}` : out.text,
    };
    return { ...jsonResult(result), ...(out.code === 0 ? {} : { isError: true }) };
  }

  return {
    id: 'conductor-plugins',
    description: 'Run the commands of plugins attached to you (HyperFrames, Whisper, yt-dlp and the owner\'s own) inside your workspace.',
    tools: (ctx) => defs(ctx),
    async call(ctx, tool, args) {
      if (tool !== 'run') throw notFound('tool', tool);
      return run(ctx, args);
    },
  };
}
