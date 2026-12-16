#!/usr/bin/env node
/**
 * Offline backup / disaster-recovery restore.
 *
 * Works on a fresh install BEFORE the web server is running and BEFORE any
 * admin account exists (the /api/admin/backups/* endpoints require an admin
 * login, which is impossible on an empty database).
 *
 * Examples:
 *   node scripts/restore.js --list --zip /path/backup_2026-...zip
 *   node scripts/restore.js --zip /path/backup_....zip --scope full --target /path/site
 *   node scripts/restore.js --id backup_2026-... --file frontend/board.html
 *   node scripts/restore.js --id backup_2026-... --scope database
 *   node scripts/restore.js --id backup_2026-... --scope schema
 *   node scripts/restore.js --id backup_2026-... --scope security --with-security
 *
 * Requires: npm install has been run, and the target PostgreSQL database has
 * been created (scripts/init_db.sh does that, including the login role and
 * grants). Pass --db-url or set DATABASE_URL (or keep it in <target>/.env).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { Client } = require('pg');
const unzipper = require('unzipper');

const {
  readBackupConfig,
  resolveLocalBackupArtifacts,
  removeDir,
  restoreDatabaseData,
  restoreSecuritySnapshot,
  normalizeSchemaSql,
} = require('../backend/utils/backup');
const { parseEnvFile } = require('../backend/utils/envConfig');

const SCOPES = new Set(['full', 'files', 'database', 'schema', 'security']);
const DEFAULT_TARGET = path.resolve(__dirname, '..');

function usage() {
  console.log(`Krewe offline restore

Usage:
  node scripts/restore.js --zip <file.zip> | --id <backup_id> [options]

Options:
  --scope <name>      full (default) | files | database | schema | security
  --target <dir>      site root to restore files into (default: ${DEFAULT_TARGET})
  --file <relpath>    restore ONLY this file; repeatable. Implies scope=files
  --db-url <url>      PostgreSQL connection string (else DATABASE_URL / .env)
  --with-config       also restore .env (default for full / whole-site files)
  --no-config         never restore .env
  --with-security     also re-create DB roles / grants / owners
  --list              show archive contents, change nothing
  --dry-run           show the plan, change nothing
  --force-schema      apply schema DDL even when tables already exist
  --help              show this message

A fresh install needs: npm install, scripts/init_db.sh (creates DB + role),
then this tool with --scope full. No server or admin login is required.`);
}

function parseArgs(argv) {
  const opts = {
    zip: null, id: null, scope: 'full', target: DEFAULT_TARGET,
    files: [], dbUrl: null, withConfig: null, withSecurity: false,
    list: false, dryRun: false, forceSchema: false, help: false,
  };
  const need = (i, flag) => {
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--zip') { opts.zip = need(i, a); i++; }
    else if (a === '--id') { opts.id = need(i, a); i++; }
    else if (a === '--scope') { opts.scope = need(i, a); i++; }
    else if (a === '--target') { opts.target = path.resolve(need(i, a)); i++; }
    else if (a === '--file') { opts.files.push(need(i, a)); i++; }
    else if (a === '--db-url') { opts.dbUrl = need(i, a); i++; }
    else if (a === '--with-config') opts.withConfig = true;
    else if (a === '--no-config') opts.withConfig = false;
    else if (a === '--with-security') opts.withSecurity = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--force-schema') opts.forceSchema = true;
    else throw new Error('Unknown option: ' + a);
  }
  if (!SCOPES.has(opts.scope)) throw new Error('Invalid --scope ' + opts.scope);
  if (opts.files.length) opts.scope = 'files';
  return opts;
}

function safeRelative(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/')) return false;
  const normalized = path.normalize(rel).replace(/\\/g, '/');
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) return false;
  if (normalized.split('/').includes('..')) return false;
  return true;
}

function walkFiles(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

function readOptional(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function findZip(opts) {
  if (opts.zip) {
    const zip = path.resolve(opts.zip);
    if (!fs.existsSync(zip)) throw new Error('Backup zip not found: ' + zip);
    return zip;
  }
  if (opts.id) {
    const cfg = readBackupConfig();
    if (cfg.provider !== 'local') {
      throw new Error('Provider is ' + cfg.provider + ': download the archive and use --zip');
    }
    return resolveLocalBackupArtifacts(cfg, opts.id).zipPath;
  }
  throw new Error('Provide --zip <file.zip> or --id <backup_id>');
}

function findDbUrl(opts, target) {
  if (opts.dbUrl) return opts.dbUrl;
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const env = readOptional(path.join(target, '.env'));
  const parsed = env ? parseEnvFile(env) : {};
  if (parsed.DATABASE_URL) return parsed.DATABASE_URL;
  throw new Error('No database URL. Use --db-url, set DATABASE_URL, or put it in ' + path.join(target, '.env'));
}

async function existingTableCount(client) {
  const res = await client.query(
    `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'`
  );
  return res.rows[0].n;
}

async function applySchema(client, ddl, label) {
  const sql = normalizeSchemaSql(ddl);
  if (!/CREATE TABLE/i.test(sql)) throw new Error('Schema SQL contains no CREATE TABLE statements');
  console.log('  Applying database schema DDL (' + label + ')…');
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw new Error('Schema apply failed: ' + err.message);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { usage(); return; }
  const zipPath = findZip(opts);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krewe-offline-restore-'));

  let client = null;
  try {
    console.log('Archive: ' + zipPath);
    await fs.createReadStream(zipPath).pipe(unzipper.Extract({ path: tmpDir })).promise();

    const manifestText = readOptional(path.join(tmpDir, 'manifest.json'));
    const manifest = manifestText ? JSON.parse(manifestText) : { id: path.basename(zipPath, '.zip'), contains: [] };
    const contains = Array.isArray(manifest.contains) ? manifest.contains : [];
    const caps = manifest.capabilities || null;

    const srcAppDir = path.join(tmpDir, 'files', 'app');
    const archiveFiles = walkFiles(srcAppDir);
    const hasEnv = fs.existsSync(path.join(tmpDir, 'files', '.env'));
    const hasData = fs.existsSync(path.join(tmpDir, 'database.json'));
    // Legacy / DB-only archives have no DDL of their own; the checked-in
    // db-schema.sql (used by init_db.sh) is the fallback for an empty database.
    const schemaSql = readOptional(path.join(tmpDir, 'schema.sql')) ||
      readOptional(path.join(tmpDir, 'files', 'app', 'db-schema.sql')) ||
      readOptional(path.join(opts.target, 'db-schema.sql')) ||
      readOptional(path.join(DEFAULT_TARGET, 'db-schema.sql'));
    const securityText = readOptional(path.join(tmpDir, 'security.json'));

    if (opts.list) {
      console.log('Backup id      : ' + manifest.id);
      console.log('Type / date    : ' + (manifest.type || '?') + ' / ' + (manifest.created_at || '?'));
      console.log('Contains       : ' + (contains.join(', ') || 'unknown'));
      console.log('Site files     : ' + archiveFiles.length + (hasEnv ? ' (+ .env)' : ''));
      console.log('Database data  : ' + (hasData ? 'yes' + (caps ? ` (${caps.tables} tables, ${caps.rows} rows)` : '') : 'no'));
      console.log('Schema DDL     : ' + (schemaSql ? 'yes' : 'no'));
      console.log('Security info  : ' + (securityText ? 'yes' : 'no'));
      if (archiveFiles.length) console.log('Sample files   :\n  ' + archiveFiles.slice(0, 8).join('\n  '));
      return;
    }

    // ── Files ────────────────────────────────────────────────────────────
    const wantsFiles = opts.scope === 'full' || opts.scope === 'files';
    const wantsDb = opts.scope === 'full' || opts.scope === 'database' || opts.scope === 'schema' || opts.scope === 'security';
    const restoreAllFiles = opts.files.length === 0;
    const withConfig = opts.withConfig === null
      ? restoreAllFiles && wantsFiles
      : opts.withConfig;

    let selected = [];
    let missing = [];
    if (wantsFiles) {
      if (!contains.includes('files') && archiveFiles.length === 0) {
        throw new Error('This backup does not contain website files');
      }
      for (const f of opts.files) {
        if (!safeRelative(f)) throw new Error('Invalid --file path: ' + f);
      }
      selected = restoreAllFiles
        ? archiveFiles.slice()
        : archiveFiles.filter((f) => opts.files.some((r) => path.normalize(r).replace(/\\/g, '/') === f));
      for (const r of opts.files) {
        if (!selected.includes(r)) missing.push(r);
      }
      if (!restoreAllFiles && selected.length === 0) {
        throw new Error('None of the requested files exist in this backup: ' + missing.join(', '));
      }
      if (!withConfig) selected = selected.filter((f) => f !== '.env');
    }

    // ── Plan / dry run ───────────────────────────────────────────────────
    console.log('Target         : ' + opts.target);
    console.log('Scope          : ' + opts.scope);
    console.log('Files to write : ' + selected.length + (wantsFiles ? '' : ' (files not in scope)'));
    console.log('.env config    : ' + (withConfig && hasEnv ? 'yes' : 'no'));
    console.log('Database       : ' + (wantsDb ? 'yes' : 'no'));
    if (wantsDb) {
      console.log('  data / schema / security: ' + (hasData ? 'yes' : 'no') + ' / ' + (schemaSql ? 'yes' : 'no') + ' / ' +
        (opts.withSecurity && securityText ? 'yes' : 'no'));
    }
    if (opts.dryRun) { console.log('\nDry run — nothing changed.'); return; }

    // ── Website code ─────────────────────────────────────────────────────
    let written = 0;
    if (wantsFiles) {
      fs.mkdirSync(opts.target, { recursive: true });
      for (const rel of selected) {
        if (!safeRelative(rel)) continue;
        const src = path.resolve(srcAppDir, rel);
        const dest = path.resolve(opts.target, rel);
        if (dest === opts.target || !dest.startsWith(opts.target + path.sep)) throw new Error('Unsafe path: ' + rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        written++;
      }
      if (withConfig && hasEnv) {
        fs.copyFileSync(path.join(tmpDir, 'files', '.env'), path.join(opts.target, '.env'));
        written++;
      }
      // Verify every requested file now exists at the real project-root path.
      const notWritten = selected.filter((rel) => !fs.existsSync(path.resolve(opts.target, rel)));
      if (notWritten.length) throw new Error('Files were not restored: ' + notWritten.slice(0, 5).join(', '));
      console.log(`  Files restored and verified: ${written}` + (missing.length ? ` (${missing.length} requested file(s) absent from archive)` : ''));
    }

    if (!wantsDb) {
      console.log('\nDone.');
      return;
    }

    // ── Database ─────────────────────────────────────────────────────────
    const dbUrl = findDbUrl(opts, opts.target);
    client = new Client({ connectionString: dbUrl });
    await client.connect();
    const before = await existingTableCount(client);
    let security = null;
    if (securityText) {
      try { security = JSON.parse(securityText); } catch (e) { console.warn('  security.json unreadable:', e.message); }
    }
    const logger = (msg) => console.log('  ' + msg);

    if (opts.scope === 'schema') {
      if (!schemaSql) throw new Error('This backup has no schema DDL');
      if (before > 0 && !opts.forceSchema) {
        console.log(`  Database already has ${before} tables; nothing to do (use --force-schema to override)`);
      } else {
        await applySchema(client, schemaSql, 'schema-only scope');
        console.log('  Tables now: ' + await existingTableCount(client));
      }
    } else if (opts.scope === 'security') {
      if (!security) throw new Error('This backup has no security snapshot');
      const summary = await restoreSecuritySnapshot(client, security, { allowRoles: true, logger });
      console.log('  Security summary: ' + JSON.stringify(summary));
    } else {
      if (!hasData) throw new Error('This backup has no database.json');
      const dump = JSON.parse(readOptional(path.join(tmpDir, 'database.json')));
      if (before === 0 && !schemaSql) {
        throw new Error('Database has no tables and this backup has no schema DDL. Run scripts/init_db.sh or --scope schema first.');
      }
      const summary = await restoreDatabaseData(client, dump, {
        schemaSql,
        security,
        applySchema: true,       // create the schema when the DB is empty
        applySecurity: opts.withSecurity,
        allowRoles: true,         // offline tool is allowed to re-create roles
        logger,
      });
      console.log(`  Rows restored: ${summary.rows} across ${summary.tables} table(s)` +
        (summary.schemaApplied ? ' (schema created)' : '') +
        (summary.skippedTables.length ? `; skipped unknown tables: ${summary.skippedTables.join(', ')}` : '') +
        (summary.security ? `; security: ${JSON.stringify(summary.security)}` : ''));

      // Verify row counts for the tables that were restored.
      let mismatches = 0;
      for (const [table, rows] of Object.entries(dump)) {
        if (!Array.isArray(rows) || !rows.length || summary.skippedTables.includes(table)) continue;
        const res = await client.query(`SELECT count(*)::int AS n FROM "${table}"`);
        if (res.rows[0].n !== rows.length) { mismatches++; console.warn(`  Mismatch: ${table} expected ${rows.length}, found ${res.rows[0].n}`); }
      }
      console.log(mismatches ? `  WARNING: ${mismatches} table(s) did not verify` : '  Database row counts verified');
    }
    console.log('\nDone. Start the server with: npm start');
  } finally {
    if (client) { try { await client.end(); } catch {} }
    try { removeDir(tmpDir); } catch {}
  }
}

main().catch((err) => {
  console.error('\nRestore failed: ' + err.message);
  process.exitCode = 1;
});
