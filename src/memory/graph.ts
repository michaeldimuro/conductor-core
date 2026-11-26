import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import type { Kernel } from '../contracts/kernel.js';
import type { Actor } from '../contracts/types.js';
import { memoryEdges } from '../db/schema/index.js';
import { invalid } from '../shared/errors.js';
import { newId } from '../shared/ids.js';

export type MemoryEdge = typeof memoryEdges.$inferSelect;

const name = z.string().trim().min(1).max(200);
export const linkInput = z.strictObject({
  subject: name,
  relation: z.string().trim().min(1).max(80).regex(/^[\p{L}\p{N} _'-]+$/u, 'a short verb phrase, e.g. "sells", "works at", "asked price"'),
  object: name,
  note: z.string().trim().max(1000).optional(),
  confidence: z.number().min(0).max(1).optional(),
  /** Single-valued relation (a price, a status, an employer): this object replaces earlier ones. */
  replaces: z.boolean().optional(),
});
export type LinkInput = z.infer<typeof linkInput>;

const key = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, ' ');
const rel = (s: string): string => key(s).replace(/ /g, '_');

/** How a relation reads in a prompt: `Jane Doe —sells→ 2015 Honda Civic (asked price: $8,500)`. */
export const edgeLine = (e: Pick<MemoryEdge, 'subject' | 'relation' | 'object' | 'note'>): string =>
  `${e.subject} —${e.relation.replace(/_/g, ' ')}→ ${e.object}${e.note ? ` (${e.note.slice(0, 160)})` : ''}`;

/**
 * The org's knowledge graph. Agents state relations as they learn them
 * (`memory_link`); restating one reinforces it; a single-valued relation
 * supersedes the old value instead of contradicting it. Recall walks the
 * graph from the entities a task mentions.
 */
export class MemoryGraph {
  constructor(private readonly k: Kernel) {}

  link(orgId: string, raw: unknown, actor: Actor, sourceRunId?: string | null): MemoryEdge {
    const r = linkInput.safeParse(raw);
    if (!r.success) throw invalid(`memory_link: ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
    const v = r.data;
    const now = this.k.clock.now();
    const sk = key(v.subject);
    const ok = key(v.object);
    const relation = rel(v.relation);
    if (sk === ok) throw invalid('memory_link: subject and object are the same entity');
    return this.k.db.transaction((tx) => {
      if (v.replaces) {
        tx.update(memoryEdges).set({ status: 'superseded', updatedAt: now })
          .where(and(eq(memoryEdges.orgId, orgId), eq(memoryEdges.subjectKey, sk), eq(memoryEdges.relation, relation), eq(memoryEdges.status, 'active'))).run();
      }
      const existing = tx.select().from(memoryEdges)
        .where(and(eq(memoryEdges.orgId, orgId), eq(memoryEdges.subjectKey, sk), eq(memoryEdges.relation, relation), eq(memoryEdges.objectKey, ok))).get();
      if (existing) {
        const confidence = Math.min(1, Math.max(existing.confidence, v.confidence ?? existing.confidence) + 0.05);
        tx.update(memoryEdges).set({
          status: 'active', mentions: existing.mentions + 1, confidence, updatedAt: now,
          ...(v.note ? { note: v.note } : {}), ...(sourceRunId ? { sourceRunId } : {}),
        }).where(eq(memoryEdges.id, existing.id)).run();
        return tx.select().from(memoryEdges).where(eq(memoryEdges.id, existing.id)).get()!;
      }
      const row = {
        id: newId('memoryEdge'), orgId, subject: v.subject, subjectKey: sk, relation, object: v.object, objectKey: ok,
        note: v.note ?? '', confidence: v.confidence ?? 0.7, sourceRunId: sourceRunId ?? null,
        authorKind: actor.kind, authorId: actor.id ?? actor.kind, createdAt: now, updatedAt: now,
      };
      tx.insert(memoryEdges).values(row).run();
      return tx.select().from(memoryEdges).where(eq(memoryEdges.id, row.id)).get()!;
    });
  }

  unlink(orgId: string, edgeId: string): boolean {
    return this.k.db.update(memoryEdges).set({ status: 'superseded', updatedAt: this.k.clock.now() })
      .where(and(eq(memoryEdges.orgId, orgId), eq(memoryEdges.id, edgeId))).run().changes > 0;
  }

  /** Relations around an entity, breadth-first up to `depth` hops (1–2), strongest and newest first. */
  neighbors(orgId: string, entity: string, opts: { depth?: number; limit?: number; includeSuperseded?: boolean } = {}): MemoryEdge[] {
    const depth = Math.min(2, Math.max(1, opts.depth ?? 1));
    const limit = Math.min(200, opts.limit ?? 40);
    const seen = new Set<string>();
    const out: MemoryEdge[] = [];
    let frontier = [key(entity)];
    const visited = new Set(frontier);
    for (let hop = 0; hop < depth && frontier.length && out.length < limit; hop++) {
      const rows = this.k.db.select().from(memoryEdges)
        .where(and(
          eq(memoryEdges.orgId, orgId),
          opts.includeSuperseded ? undefined : eq(memoryEdges.status, 'active'),
          or(inArray(memoryEdges.subjectKey, frontier), inArray(memoryEdges.objectKey, frontier)),
        ))
        .orderBy(desc(memoryEdges.confidence), desc(memoryEdges.updatedAt)).limit(limit * 2).all();
      const next: string[] = [];
      for (const e of rows) {
        if (seen.has(e.id) || out.length >= limit) continue;
        seen.add(e.id);
        out.push(e);
        for (const n of [e.subjectKey, e.objectKey]) {
          if (visited.has(n)) continue;
          visited.add(n);
          next.push(n);
        }
      }
      frontier = next.slice(0, 50);
    }
    return out;
  }

  /** Relations about the known entities a text mentions (whole-word, case-insensitive). */
  about(orgId: string, text: string, limit = 12): MemoryEdge[] {
    const hay = ` ${key(text).replace(/[^\p{L}\p{N}$ ]+/gu, ' ')} `;
    const names = this.k.db.selectDistinct({ n: memoryEdges.subjectKey }).from(memoryEdges)
      .where(and(eq(memoryEdges.orgId, orgId), eq(memoryEdges.status, 'active'))).limit(5000).all().map((r) => r.n)
      .concat(this.k.db.selectDistinct({ n: memoryEdges.objectKey }).from(memoryEdges)
        .where(and(eq(memoryEdges.orgId, orgId), eq(memoryEdges.status, 'active'))).limit(5000).all().map((r) => r.n));
    const hits = [...new Set(names)]
      .filter((n) => n.length >= 3 && hay.includes(` ${n.replace(/[^\p{L}\p{N}$ ]+/gu, ' ')} `))
      .sort((a, b) => b.length - a.length)
      .slice(0, 6);
    const out = new Map<string, MemoryEdge>();
    for (const n of hits) for (const e of this.neighbors(orgId, n, { limit })) if (out.size < limit) out.set(e.id, e);
    return [...out.values()];
  }
}
