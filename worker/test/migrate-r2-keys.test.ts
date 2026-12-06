import { describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createTestD1 } from './d1-sqlite';
import { LEGACY_KEYS, migrateR2Keys, type MigrateDeps } from '../../scripts/migrate-r2-keys';

// One Clerk-era user (id without '@', out of scope) and two BCB users (id is the email).
function seed() {
  const db = createTestD1();
  db.raw.exec(`
    INSERT INTO users (id, email) VALUES
      ('user_2abcClerk', 'old@example.com'), ('budi@example.com', 'budi@example.com'), ('sari@example.com', 'sari@example.com');
    INSERT INTO assessments (id, user_id, stage) VALUES
      ('c1', 'user_2abcClerk', 'adult'),
      ('b1', 'budi@example.com', 'adult'), ('b2', 'budi@example.com', 'teenager'),
      ('s1', 'sari@example.com', 'adult');
  `);
  return db;
}

function backupOf(db: ReturnType<typeof seed>): string {
  const dir = mkdtempSync(join(tmpdir(), 'migrate-r2-'));
  const file = join(dir, 'backup.sql');
  writeFileSync(file, dumpSql(db));
  return file;
}

// A minimal stand-in for `wrangler d1 export` output: schema plus INSERTs.
function dumpSql(db: ReturnType<typeof seed>): string {
  const lines: string[] = [];
  const tables = db.raw.query("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as { name: string; sql: string }[];
  for (const t of tables) lines.push(`${t.sql};`);
  for (const t of tables) {
    for (const row of db.raw.query(`SELECT * FROM ${t.name}`).all() as Record<string, unknown>[]) {
      const values = Object.values(row).map((v) => (v === null ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replaceAll("'", "''")}'`));
      lines.push(`INSERT INTO ${t.name} VALUES(${values.join(',')});`);
    }
  }
  return lines.join('\n');
}

const argAfter = (cmd: string[], flag: string) => (cmd.includes(flag) ? cmd[cmd.indexOf(flag) + 1] : undefined);

// Fake wrangler: `r2 object get` writes its --file, `d1 export` writes its --output; fail() picks exit codes.
// getWrites decides what a successful get leaves in --file: a string, or null for nothing (default: a PDF header).
function fakeDeps(opts: { fail?: (cmd: string[]) => number; onExport?: (file: string) => void; getWrites?: (cmd: string[]) => string | null } = {}) {
  const commands: string[][] = [];
  const out: string[] = [];
  const tmpFiles: string[] = [];
  const presentAtPut: boolean[] = [];
  const deps: MigrateDeps = {
    exec: async (cmd) => {
      commands.push(cmd);
      const code = opts.fail?.(cmd) ?? 0;
      if (cmd.includes('get') && code === 0) {
        const f = argAfter(cmd, '--file')!;
        tmpFiles.push(f);
        const content = opts.getWrites ? opts.getWrites(cmd) : '%PDF-1.4 fake';
        if (content !== null) writeFileSync(f, content);
      }
      if (cmd.includes('put')) presentAtPut.push(existsSync(argAfter(cmd, '--file')!));
      if (cmd.includes('export')) opts.onExport?.(argAfter(cmd, '--output')!);
      return code;
    },
    log: (line) => out.push(line),
  };
  return { deps, commands, out, tmpFiles, presentAtPut };
}

const verb = (c: string[]) => c[4];

describe('migrate-r2-keys SQL selection', () => {
  it('selects only rows whose user_id has an @ and maps <user_id>/<id>.pdf to reports/<id>.pdf', () => {
    const db = seed();
    const rows = db.raw.query(LEGACY_KEYS.select).all() as { old_key: string; new_key: string }[];
    expect(rows).toEqual([
      { old_key: 'budi@example.com/b1.pdf', new_key: 'reports/b1.pdf' },
      { old_key: 'budi@example.com/b2.pdf', new_key: 'reports/b2.pdf' },
      { old_key: 'sari@example.com/s1.pdf', new_key: 'reports/s1.pdf' },
    ]);
  });
});

describe('migrate-r2-keys gates', () => {
  it('without flags is a dry run: lists every planned move, runs no command', async () => {
    const file = backupOf(seed());
    const { deps, commands, out } = fakeDeps();
    expect(await migrateR2Keys(['--backup-file', file], deps)).toBe(0);
    expect(commands).toEqual([]);
    const text = out.join('\n');
    expect(text).toContain('DRY RUN');
    expect(text).toContain('r2 objects: 3');
    expect(text).toContain('budi@example.com/b1.pdf -> reports/b1.pdf');
    expect(text).toContain('budi@example.com/b2.pdf -> reports/b2.pdf');
    expect(text).toContain('sari@example.com/s1.pdf -> reports/s1.pdf');
    expect(text).not.toContain('c1');
  });

  it('--apply without an existing backup file refuses and runs nothing', async () => {
    const { deps, commands } = fakeDeps();
    expect(await migrateR2Keys(['--apply'], deps)).not.toBe(0);
    expect(await migrateR2Keys(['--apply', '--backup-file', '/nonexistent/backup.sql'], deps)).not.toBe(0);
    const empty = join(mkdtempSync(join(tmpdir(), 'migrate-r2-')), 'empty.sql');
    writeFileSync(empty, '');
    expect(await migrateR2Keys(['--apply', '--backup-file', empty], deps)).not.toBe(0);
    expect(commands).toEqual([]);
  });

  it('--apply-backup only exports the remote database to the backup file', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'migrate-r2-')), 'backup.sql');
    const dump = dumpSql(seed());
    const { deps, commands } = fakeDeps({ onExport: (f) => writeFileSync(f, dump) });
    expect(await migrateR2Keys(['--apply-backup', '--backup-file', file], deps)).toBe(0);
    expect(commands).toEqual([['bunx', 'wrangler', 'd1', 'export', 'jatimetri-db', '--remote', '--output', file]]);
    expect(existsSync(file)).toBe(true);
  });

  it('--apply-backup refuses to overwrite an existing backup file', async () => {
    const file = backupOf(seed());
    const { deps, commands } = fakeDeps();
    expect(await migrateR2Keys(['--apply-backup', '--backup-file', file], deps)).not.toBe(0);
    expect(commands).toEqual([]);
  });

  it('rejects a --backup-file value that starts with "--" and runs nothing', async () => {
    const { deps, commands } = fakeDeps();
    expect(await migrateR2Keys(['--backup-file', '--apply'], deps)).not.toBe(0);
    expect(await migrateR2Keys(['--apply-backup', '--backup-file', '--apply'], deps)).not.toBe(0);
    expect(await migrateR2Keys(['--backup-file'], deps)).not.toBe(0);
    expect(commands).toEqual([]);
    expect(existsSync('--apply')).toBe(false);
  });
});

describe('migrate-r2-keys --apply', () => {
  it('runs get, put, delete per key, in order, all with --remote', async () => {
    const file = backupOf(seed());
    const { deps, commands, out, tmpFiles, presentAtPut } = fakeDeps();
    expect(await migrateR2Keys(['--apply', '--backup-file', file], deps)).toBe(0);
    const tmp = tmpFiles[0];
    expect(commands.slice(0, 3)).toEqual([
      ['bunx', 'wrangler', 'r2', 'object', 'get', 'jatimetri-reports/budi@example.com/b1.pdf', '--file', tmp, '--remote'],
      ['bunx', 'wrangler', 'r2', 'object', 'put', 'jatimetri-reports/reports/b1.pdf', '--file', tmp, '--content-type', 'application/pdf', '--remote'],
      ['bunx', 'wrangler', 'r2', 'object', 'delete', 'jatimetri-reports/budi@example.com/b1.pdf', '--remote'],
    ]);
    expect(commands.map(verb)).toEqual(['get', 'put', 'delete', 'get', 'put', 'delete', 'get', 'put', 'delete']);
    expect(commands.map((c) => c[5])).toEqual([
      'jatimetri-reports/budi@example.com/b1.pdf', 'jatimetri-reports/reports/b1.pdf', 'jatimetri-reports/budi@example.com/b1.pdf',
      'jatimetri-reports/budi@example.com/b2.pdf', 'jatimetri-reports/reports/b2.pdf', 'jatimetri-reports/budi@example.com/b2.pdf',
      'jatimetri-reports/sari@example.com/s1.pdf', 'jatimetri-reports/reports/s1.pdf', 'jatimetri-reports/sari@example.com/s1.pdf',
    ]);
    for (const c of commands) expect(c).toContain('--remote');
    expect(presentAtPut).toEqual([true, true, true]);
    expect(out.join('\n')).toContain('moved 3, skipped 0');
  });

  it('a failed get skips that key without put or delete and continues', async () => {
    const file = backupOf(seed());
    const { deps, commands, out } = fakeDeps({ fail: (c) => (verb(c) === 'get' && c[5].endsWith('/b2.pdf') ? 1 : 0) });
    expect(await migrateR2Keys(['--apply', '--backup-file', file], deps)).toBe(0);
    expect(commands.map(verb)).toEqual(['get', 'put', 'delete', 'get', 'get', 'put', 'delete']);
    expect(commands.some((c) => c[5] === 'jatimetri-reports/reports/b2.pdf')).toBe(false);
    expect(commands.some((c) => verb(c) === 'delete' && c[5].endsWith('/b2.pdf'))).toBe(false);
    const text = out.join('\n');
    expect(text).toContain('budi@example.com/b2.pdf');
    expect(text).toContain('moved 2, skipped 1');
  });

  it('a get that exits 0 without leaving a PDF skips that key without put or delete', async () => {
    const file = backupOf(seed());
    const { deps, commands, out } = fakeDeps({
      getWrites: (c) => (c[5].endsWith('/b2.pdf') ? null : c[5].endsWith('/s1.pdf') ? 'not a pdf' : '%PDF-1.4 fake'),
    });
    expect(await migrateR2Keys(['--apply', '--backup-file', file], deps)).toBe(0);
    expect(commands.map(verb)).toEqual(['get', 'put', 'delete', 'get', 'get']);
    expect(out.join('\n')).toContain('moved 1, skipped 2');
  });

  it('a failed put stops the run before any delete of that key or later keys', async () => {
    const file = backupOf(seed());
    const { deps, commands } = fakeDeps({ fail: (c) => (verb(c) === 'put' ? 1 : 0) });
    expect(await migrateR2Keys(['--apply', '--backup-file', file], deps)).toBe(1);
    expect(commands.map(verb)).toEqual(['get', 'put']);
  });

  it('a failed delete stops the run with exit 1', async () => {
    const file = backupOf(seed());
    const { deps, commands } = fakeDeps({ fail: (c) => (verb(c) === 'delete' ? 1 : 0) });
    expect(await migrateR2Keys(['--apply', '--backup-file', file], deps)).toBe(1);
    expect(commands.map(verb)).toEqual(['get', 'put', 'delete']);
  });

  it('removes the temp file and its private dir afterwards, also when a put fails', async () => {
    const file = backupOf(seed());
    const ok = fakeDeps();
    await migrateR2Keys(['--apply', '--backup-file', file], ok.deps);
    expect(ok.tmpFiles.length).toBe(3);
    for (const f of ok.tmpFiles) expect(existsSync(f)).toBe(false);
    expect(existsSync(dirname(ok.tmpFiles[0]))).toBe(false);
    expect(dirname(ok.tmpFiles[0]).startsWith(tmpdir())).toBe(true);

    const failing = fakeDeps({ fail: (c) => (verb(c) === 'put' ? 1 : 0) });
    await migrateR2Keys(['--apply', '--backup-file', file], failing.deps);
    expect(existsSync(dirname(failing.tmpFiles[0]))).toBe(false);
  });
});
