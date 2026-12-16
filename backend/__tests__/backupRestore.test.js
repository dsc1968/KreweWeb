// Regression tests for backup/restore. Run with: npm test
// These cover the defects that made individual-file, full-site and database
// restores fail in production, without needing a live PostgreSQL server.
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  appDir,
  candidateBackupDirs,
  computeRestoreInsertOrder,
  encodeValueForColumn,
  normalizeSchemaSql,
  resolveLocalBackupArtifacts,
} = require('../utils/backup');
const { isSafeRelativePath } = require('../controllers/backupController');

describe('restore destination root', () => {
  test('backup utils expose the PROJECT ROOT as appDir', () => {
    expect(path.resolve(appDir)).toBe(path.resolve(__dirname, '..', '..'));
  });

  test('controller uses that root, not the page-editor frontend/ dir', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'backupController.js'), 'utf8');
    expect(src).not.toMatch(/const \{[^}]*\bappDir\b[^}]*\} = require\('\.\.\/utils\/files'\)/);
    expect(src).toMatch(/const \{[^}]*\bappDir\b[^}]*\} = require\('\.\.\/utils\/backup'\)/);
  });
});

describe('local backup artifact lookup', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'krewe-bk-test-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const writePair = (dir, id) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.json'), '{}');
    fs.writeFileSync(path.join(dir, id + '.zip'), 'zip');
  };

  test('finds backups that live outside cfg.localPath (why the UI gave 404s)', () => {
    const empty = path.join(tmp, 'empty');
    const legacy = path.join(tmp, '_backups');
    writePair(legacy, 'backup_ok');
    const cfg = { localPath: empty, localSearchDirs: [empty, legacy] };
    expect(resolveLocalBackupArtifacts(cfg, 'backup_ok').zipPath)
      .toBe(path.join(legacy, 'backup_ok.zip'));
  });

  test('rejects unsafe ids and reports missing pairs as 404', () => {
    const cfg = { localPath: tmp, localSearchDirs: [tmp] };
    expect(() => resolveLocalBackupArtifacts(cfg, '../etc/passwd')).toThrow(/Invalid backup id/);
    expect(() => {
      try { resolveLocalBackupArtifacts(cfg, 'backup_missing'); }
      catch (err) { expect(err.status).toBe(404); throw err; }
    }).toThrow(/Backup not found/);
  });

  test('an orphaned manifest is still locatable for deletion', () => {
    fs.writeFileSync(path.join(tmp, 'backup_orphan.json'), '{}');
    const cfg = { localPath: tmp, localSearchDirs: [tmp] };
    expect(() => resolveLocalBackupArtifacts(cfg, 'backup_orphan')).toThrow(/Backup not found/);
    expect(resolveLocalBackupArtifacts(cfg, 'backup_orphan', { requireZip: false }).manifestPath)
      .toBe(path.join(tmp, 'backup_orphan.json'));
  });

  test('candidateBackupDirs de-duplicates and resolves paths', () => {
    const dirs = candidateBackupDirs({ localPath: tmp, localSearchDirs: [tmp, path.join(tmp, '.'), path.join(tmp, 'other')] });
    expect(dirs).toEqual([tmp, path.join(tmp, 'other')]);
  });
});

describe('jsonb / security data restoration', () => {
  test('JS arrays for jsonb columns become JSON text, not PG array literals', () => {
    expect(encodeValueForColumn(['admin'], 'jsonb')).toBe('["admin"]');
    expect(encodeValueForColumn({ a: 1 }, 'json')).toBe('{"a":1}');
    expect(encodeValueForColumn('{"x":1}', 'jsonb')).toBe('{"x":1}');
    expect(encodeValueForColumn(null, 'jsonb')).toBe(null);
    expect(encodeValueForColumn(7, 'integer')).toBe(7);
    expect(encodeValueForColumn({ type: 'Buffer', data: [1, 2] }, 'bytea')).toEqual(Buffer.from([1, 2]));
  });

  test('snapshot DDL is safe to apply to an empty database via node-postgres', () => {
    const ddl = [
      '\\restrict abc123',
      'CREATE SCHEMA public;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      'CREATE TABLE public.users (id integer);',
      '\\unrestrict abc123',
    ].join('\n');
    const out = normalizeSchemaSql(ddl);
    expect(out).not.toMatch(/\\restrict|\\unrestrict/);
    expect(out).not.toMatch(/CREATE SCHEMA/);
    expect(out).not.toMatch(/set_config\('search_path'/);
    expect(out).toMatch(/CREATE TABLE public\.users/);
  });

  test('tables are inserted parents-first', async () => {
    const client = {
      async query(sql) {
        if (/table_constraints/.test(sql)) {
          return { rows: [
            { child: 'album_images', parent: 'photo_albums' },
            { child: 'user_profiles', parent: 'users' },
          ] };
        }
        return { rows: [] };
      },
    };
    const order = await computeRestoreInsertOrder(client, ['album_images', 'photo_albums', 'user_profiles', 'users']);
    expect(order).toHaveLength(4);
    expect(order.indexOf('photo_albums')).toBeLessThan(order.indexOf('album_images'));
    expect(order.indexOf('users')).toBeLessThan(order.indexOf('user_profiles'));
  });
});

describe('selective file restore path safety', () => {
  test('accepts normal project-relative paths', () => {
    expect(isSafeRelativePath('frontend/board.html')).toBe(true);
    expect(isSafeRelativePath('backend/app.js')).toBe(true);
  });

  test('rejects traversal, absolute, empty and NUL paths', () => {
    for (const bad of ['', '../server.js', 'a/../../.env', '/etc/passwd', '..\\windows\\system32', 'x\0y']) {
      expect(isSafeRelativePath(bad)).toBe(false);
    }
  });
});
