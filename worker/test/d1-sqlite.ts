// Minimal D1 adapter over bun:sqlite for tests: same prepare/bind/run/all/first surface the worker uses.
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database, D1PreparedStatement } from '../src/app';

export function createTestD1(): D1Database & { raw: Database } {
  const raw = new Database(':memory:');
  for (const f of ['0000_round_scorpion.sql', '0001_bcb_sso.sql']) {
    const sql = readFileSync(join(import.meta.dir, '..', 'drizzle', f), 'utf8').replaceAll('--> statement-breakpoint', '');
    raw.exec(sql);
  }
  const prepare = (query: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...values: unknown[]) => prepare(query, values),
    async run() {
      const r = raw.prepare(query).run(...(params as never[]));
      return { results: [], success: true, meta: { changes: r.changes } };
    },
    async all<T>() {
      return { results: raw.prepare(query).all(...(params as never[])) as T[], success: true };
    },
    async first<T>() {
      return (raw.prepare(query).get(...(params as never[])) as T | undefined) ?? null;
    },
  });
  return { prepare: (q: string) => prepare(q), raw };
}

export function createTestR2() {
  const objects = new Map<string, ArrayBuffer>();
  return {
    objects,
    async put(key: string, value: ArrayBuffer) { objects.set(key, value); },
    // Like R2: keys in lexicographic order, at most `limit` (default and max 1000) per page, and an
    // opaque cursor while more keys remain. The cursor is the last key returned, not an index, so keys
    // deleted between pages do not shift the next page, as with a real R2 cursor.
    async list(o: { prefix?: string; cursor?: string; limit?: number } = {}) {
      const after = o.cursor;
      const keys = [...objects.keys()].filter((k) => k.startsWith(o.prefix ?? '') && (after === undefined || k > after)).sort();
      const page = keys.slice(0, Math.min(o.limit ?? 1000, 1000));
      const truncated = page.length < keys.length;
      return { objects: page.map((key) => ({ key })), truncated, ...(truncated ? { cursor: page[page.length - 1] } : {}) };
    },
    // R2 deletes at most 1000 keys per call.
    async delete(keys: string | string[]) {
      const list = [keys].flat();
      if (list.length > 1000) throw new Error('R2 delete accepts at most 1000 keys');
      for (const k of list) objects.delete(k);
    },
  };
}
