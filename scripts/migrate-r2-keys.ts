#!/usr/bin/env bun
// Moves the PDFs of BCB-era assessments (user_id is the account email, see worker/drizzle/0001_bcb_sso.sql)
// in the R2 bucket jatimetri-reports from the legacy key <user_id>/<assessmentId>.pdf to reports/<assessmentId>.pdf,
// so no key in the bucket contains an email.
//
//   bun scripts/migrate-r2-keys.ts --backup-file <path>                 dry run: planned moves, no command run
//   bun scripts/migrate-r2-keys.ts --apply-backup --backup-file <path>  export the remote D1 to <path> (new file only)
//   bun scripts/migrate-r2-keys.ts --apply --backup-file <path>         get, put, delete each object (remote)
//
// Keys are read from the backup file, so the dry run never touches the network. wrangler has no R2 list
// command: a legacy PDF whose assessment row is already gone is not found by this script.
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const D1_NAME = 'jatimetri-db';
export const R2_BUCKET = 'jatimetri-reports';

// Clerk-era rows (no '@') are out of scope: purge-clerk-era.ts removes them.
const ASSESSMENTS_WHERE = "user_id LIKE '%@%'";

export const LEGACY_KEYS = {
  assessments: ASSESSMENTS_WHERE,
  select:
    "SELECT user_id || '/' || id || '.pdf' AS old_key, 'reports/' || id || '.pdf' AS new_key " +
    `FROM assessments WHERE ${ASSESSMENTS_WHERE} ORDER BY user_id, id`,
};

export interface MigrateDeps {
  exec(cmd: string[]): Promise<number>;
  log(line: string): void;
}

interface Move {
  old_key: string;
  new_key: string;
}

const wrangler = (...args: string[]) => ['bunx', 'wrangler', ...args];

function readMoves(file: string): Move[] {
  const db = new Database(':memory:');
  db.exec(readFileSync(file, 'utf8'));
  const moves = db.query(LEGACY_KEYS.select).all() as Move[];
  db.close();
  return moves;
}

// What a fetched object must start with before it is stored under the new key.
const PDF_MAGIC = '%PDF-';

// A get that exits 0 must also leave a PDF behind: the move does not rely on wrangler's exit code alone.
const isPdfFile = (file: string): boolean =>
  existsSync(file) && readFileSync(file).subarray(0, PDF_MAGIC.length).toString('latin1') === PDF_MAGIC;

const isUsableFile = (file: string | undefined): file is string =>
  !!file && existsSync(file) && statSync(file).isFile() && statSync(file).size > 0;

export async function migrateR2Keys(argv: string[], deps: MigrateDeps): Promise<number> {
  const apply = argv.includes('--apply');
  const applyBackup = argv.includes('--apply-backup');
  const i = argv.indexOf('--backup-file');
  const backupFile = i >= 0 ? argv[i + 1] : undefined;
  // `--backup-file --apply` would otherwise treat the flag as the file name.
  if (i >= 0 && (!backupFile || backupFile.startsWith('--'))) {
    deps.log('--backup-file needs a path that does not start with "--".');
    return 2;
  }

  if (applyBackup) {
    if (!backupFile) {
      deps.log('--apply-backup needs --backup-file <path>.');
      return 2;
    }
    if (existsSync(backupFile)) {
      deps.log(`Refusing to overwrite the existing backup ${backupFile}.`);
      return 2;
    }
    const code = await deps.exec(wrangler('d1', 'export', D1_NAME, '--remote', '--output', backupFile));
    if (code !== 0 || !isUsableFile(backupFile)) {
      deps.log(`Backup failed (exit ${code}); nothing moved.`);
      return 1;
    }
    deps.log(`Backup written to ${backupFile}. Check it, then run again with --apply --backup-file ${backupFile}.`);
    return 0;
  }

  if (apply && !isUsableFile(backupFile)) {
    deps.log('--apply needs --backup-file pointing to an existing, non-empty backup (make one with --apply-backup).');
    return 2;
  }

  deps.log(apply ? 'APPLY: moving objects in production.' : 'DRY RUN: no command is run.');
  let moves: Move[] = [];
  if (isUsableFile(backupFile)) {
    moves = readMoves(backupFile);
    deps.log(`Legacy email-keyed rows in ${backupFile}: r2 objects: ${moves.length}`);
  } else {
    deps.log('No backup file given or found: keys unknown (make one with --apply-backup --backup-file <path>).');
  }
  for (const m of moves) deps.log(`R2 move: ${m.old_key} -> ${m.new_key}`);
  if (!apply) return 0;

  // The PDF holds user data: keep it in a private dir (mkdtemp is mode 700) and never leave it behind.
  const dir = mkdtempSync(join(tmpdir(), 'jatimetri-r2-migrate-'));
  const tmp = join(dir, 'object.pdf');
  let moved = 0;
  let skipped = 0;
  try {
    for (const m of moves) {
      try {
        const got = await deps.exec(wrangler('r2', 'object', 'get', `${R2_BUCKET}/${m.old_key}`, '--file', tmp, '--remote'));
        if (got !== 0) {
          deps.log(`Skipped ${m.old_key}: get exited ${got} (no PDF or unreadable).`);
          skipped++;
          continue;
        }
        if (!isPdfFile(tmp)) {
          deps.log(`Skipped ${m.old_key}: get exited 0 but left no PDF; nothing written or deleted.`);
          skipped++;
          continue;
        }
        const put = await deps.exec(
          wrangler('r2', 'object', 'put', `${R2_BUCKET}/${m.new_key}`, '--file', tmp, '--content-type', 'application/pdf', '--remote'),
        );
        if (put !== 0) {
          deps.log(`Put of ${m.new_key} failed (exit ${put}); ${m.old_key} kept, rerun is safe. Moved ${moved}, skipped ${skipped}.`);
          return 1;
        }
        const del = await deps.exec(wrangler('r2', 'object', 'delete', `${R2_BUCKET}/${m.old_key}`, '--remote'));
        if (del !== 0) {
          deps.log(`Delete of ${m.old_key} failed (exit ${del}); its copy ${m.new_key} exists, rerun is safe. Moved ${moved}, skipped ${skipped}.`);
          return 1;
        }
        moved++;
      } finally {
        rmSync(tmp, { force: true });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  deps.log(`Done: moved ${moved}, skipped ${skipped}.`);
  return 0;
}

if (import.meta.main) {
  const deps: MigrateDeps = {
    exec: async (cmd) => Bun.spawn(cmd, { stdio: ['inherit', 'inherit', 'inherit'] }).exited,
    log: (line) => console.log(line),
  };
  process.exit(await migrateR2Keys(process.argv.slice(2), deps));
}
