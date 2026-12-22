const fs = require('fs');
const path = require('path');
const os = require('os');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool, JWT_SECRET, REGISTRATION_CODE_TTL_MINUTES, SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_REPLY_TO, CONTACT_RECIPIENT } = require('../config/db');
const { ADMIN_EDIT_EXCLUDED_PAGES, HEX_COLOR_PATTERN, LENGTH_VALUE_PATTERN, BORDER_STYLE_VALUES, normalizePagePath, isAdminEditablePagePath, validateEditablePagePath, normalizeHexColor, normalizeLengthValue, normalizeBorderStyle, normalizePositionMode, normalizeCoordinate, normalizeOpacityValue, isAdmin, isShopManager } = require('../utils/validation');
const { smtpTransport, normalizeEmailAddress, isValidEmailAddress, generateVerificationCode, maskVerificationTarget, sendVerificationMail, dispatchVerificationCode } = require('../utils/email');
// NOTE: utils/files.js `appDir` points at frontend/ (for the page editor).
// Restore destinations must be the PROJECT ROOT — that is utils/backup.js `appDir`.
const { fileBackupsDir, imagesDir, listImagesInDirectory, resolveEditableFilePath, storage, upload } = require('../utils/files');
const { ashWednesdayDate, ashWednesdayISO, checkAndRunSeasonReset, currentSeasonYear, easterDate, parseSeasonEndConfig, performSeasonReset, resolveSeasonEndDate, seasonEndISO } = require('../utils/season');
const { ENV_CONFIG_ALLOWLIST, envFilePath, parseEnvFile, serializeEnvFile, isSensitiveConfigKey } = require('../utils/envConfig');
const { appDir, BACKUP_CONFIG_KEYS, BACKUP_SCHEDULE_KEYS, backupIdSafe, collectBackupAppFiles, computeNextScheduledBackup, createBackup, DB_TABLES_INSERT_ORDER, execFileAsync, extractZip, isSafeColumnName, isSafeRclonePath, listZipEntries, makeS3Client, readBackupConfig, readBackupSchedule, reconcileBackupRecords, removeDir, resolveLocalBackupArtifacts, restoreDatabaseData, rcloneDeleteFile, rcloneDownloadFile, rcloneListFiles, rcloneRun, rcloneUploadFile, zipDirectory } = require('../utils/backup');

async function get__api_admin_backup_location(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const content = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf8') : '';
    const all = parseEnvFile(content);
    const config = {};
    const configuredSecrets = {};
    for (const key of BACKUP_CONFIG_KEYS) {
      if (isSensitiveConfigKey(key)) {
        configuredSecrets[key] = Boolean(all[key]);
        config[key] = '';
      } else {
        config[key] = all[key] ?? '';
      }
    }
    res.json({ config, configuredSecrets });
  } catch (err) {
    console.error('Failed to read backup location config', err);
    res.status(500).json({ error: 'Unable to read config' });
  }
}

async function put__api_admin_backup_location(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const updates = req.body.config;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return res.status(400).json({ error: 'config object is required' });
  }
  const safe = {};
  for (const key of BACKUP_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      if (typeof updates[key] !== 'string') return res.status(400).json({ error: `Value for ${key} must be a string` });
      const value = updates[key].trim();
      // Blank secret = keep the stored credential (the GET endpoint is now
      // write-only for secrets, so an unchanged field arrives as '').
      if (isSensitiveConfigKey(key) && value === '') continue;
      if (key === 'BACKUP_S3_ENDPOINT' && value) {
        let endpoint;
        try { endpoint = new URL(value); } catch (_e) { endpoint = null; }
        if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol)) {
          return res.status(400).json({ error: 'BACKUP_S3_ENDPOINT must be a valid http or https URL' });
        }
      }
      safe[key] = value;
    }
  }
  try {
    const original = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf8') : '';
    const updated = serializeEnvFile(original, safe);
    fs.writeFileSync(envFilePath, updated, 'utf8');
    res.json({ ok: true });
  } catch (err) {
    console.error('Failed to write backup location config', err);
    res.status(500).json({ error: 'Unable to save config' });
  }
}

async function get__api_admin_backup_rclone_check(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const cfg = readBackupConfig();
  if (!cfg.rcloneRemote) return res.json({ ok: false, error: 'BACKUP_RCLONE_REMOTE not set' });
  if (!isSafeRclonePath(cfg.rcloneRemote)) return res.json({ ok: false, error: 'Invalid remote name' });
  try {
    await rcloneRun(['lsd', `${cfg.rcloneRemote}:`, '--max-depth', '1']);
    res.json({ ok: true, remote: cfg.rcloneRemote });
  } catch (err) {
    console.error('[Backup] rclone connection check failed', err);
    res.json({ ok: false, error: 'Unable to reach the configured rclone remote. Check the server log for details.' });
  }
}

async function get__api_admin_backups(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const page = Math.max(1, Number.parseInt(req.query.page || '1', 10));
  const perPage = 10;
  try {
    const cfg = readBackupConfig();
    let all;
    try {
      // Reconcile the persistent backup list (backup_records) with the actual
      // artifacts in storage: record any backups found on disk/storage that
      // aren't yet tracked, and drop dormant rows whose files no longer exist.
      if (cfg.provider === 's3' && !cfg.s3Bucket) return res.status(400).json({ error: 'S3 bucket is not configured' });
      if (cfg.provider === 'rclone') {
        if (!cfg.rcloneRemote) return res.status(400).json({ error: 'rclone remote name is not configured' });
        if (!isSafeRclonePath(cfg.rcloneRemote)) return res.status(400).json({ error: 'Invalid rclone remote name' });
      }
      all = await reconcileBackupRecords(cfg);
    } catch (reconErr) {
      console.error('Failed to reconcile backups against storage', reconErr);
      all = [];
    }
    const total = all.length;
    const items = all.slice((page - 1) * perPage, page * perPage);
    res.json({ items, total, page, perPage, totalPages: Math.max(1, Math.ceil(total / perPage)) });
  } catch (err) {
    console.error('Failed to list backups', err);
    backupError(err, 'Unable to list backups');
    res.status(500).json({ error: 'Unable to list backups' });
  }
}

async function post__api_admin_backups(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const type = req.body.type;
  if (!['files', 'database', 'full'].includes(type)) {
    return res.status(400).json({ error: 'type must be files, database, or full' });
  }
  const label = typeof req.body.label === 'string' ? req.body.label : '';
  try {
    const manifest = await createBackup({ type, label, createdBy: req.user.email || String(req.user.userId) });
    res.status(201).json({ ok: true, backup: manifest });
  } catch (err) {
    console.error('Failed to create backup', err);
    backupError(err, 'Unable to create backup');
    res.status(500).json({ error: 'Unable to create backup' });
  }
}

async function get__api_admin_backup_schedule(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const content = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf8') : '';
    const all = parseEnvFile(content);
    const config = {};
    for (const key of BACKUP_SCHEDULE_KEYS) config[key] = all[key] ?? '';
    const sched = readBackupSchedule();
    const nextRun = sched.enabled ? computeNextScheduledBackup(sched).toISOString() : null;
    res.json({ config, nextRun, serverTime: new Date().toISOString() });
  } catch (err) {
    console.error('Failed to read backup schedule', err);
    res.status(500).json({ error: 'Unable to read schedule' });
  }
}

async function put__api_admin_backup_schedule(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const updates = req.body.config;
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    return res.status(400).json({ error: 'config object is required' });
  }
  const safe = {};
  for (const key of BACKUP_SCHEDULE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(updates, key)) {
      if (typeof updates[key] !== 'string') return res.status(400).json({ error: `Value for ${key} must be a string` });
      safe[key] = updates[key].trim();
    }
  }
  const bool = (safe.BACKUP_SCHEDULE_ENABLED || '').toLowerCase();
  if (bool && bool !== 'true' && bool !== 'false') return res.status(400).json({ error: 'BACKUP_SCHEDULE_ENABLED must be true or false' });
  const freq = safe.BACKUP_SCHEDULE_FREQUENCY || '';
  if (freq && !['daily', 'weekly', 'monthly'].includes(freq)) return res.status(400).json({ error: 'BACKUP_SCHEDULE_FREQUENCY must be daily, weekly, or monthly' });
  const type = safe.BACKUP_SCHEDULE_TYPE || '';
  if (type && !['full', 'files', 'database'].includes(type)) return res.status(400).json({ error: 'BACKUP_SCHEDULE_TYPE must be full, files, or database' });
  const bounds = { BACKUP_SCHEDULE_HOUR: [0, 23], BACKUP_SCHEDULE_MINUTE: [0, 59], BACKUP_SCHEDULE_DOW: [0, 6], BACKUP_SCHEDULE_DOM: [1, 31], BACKUP_SCHEDULE_RETENTION: [0, 9999] };
  for (const [k, [lo, hi]] of Object.entries(bounds)) {
    if (safe[k] && (!/^\d+$/.test(safe[k]) || Number(safe[k]) < lo || Number(safe[k]) > hi)) {
      return res.status(400).json({ error: `${k} must be an integer between ${lo} and ${hi}` });
    }
  }
  try {
    const original = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf8') : '';
    const updated = serializeEnvFile(original, safe);
    fs.writeFileSync(envFilePath, updated, 'utf8');
    res.json({ ok: true });
  } catch (err) {
    console.error('Failed to write backup schedule', err);
    res.status(500).json({ error: 'Unable to save schedule' });
  }
}

// Reject paths that could escape the app directory (path traversal).
function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 4096) return false;
  if (/[\0]/.test(rel)) return false;
  const normalized = path.normalize(rel).replace(/\\/g, '/');
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) return false;
  if (normalized.split('/').includes('..')) return false;
  return true;
}

// `isSafeRelativePath` above is the generic traversal guard. Restoration has
// an additional, stricter boundary. A backup archive may be tampered with or uploaded by someone who
// controls the storage bucket, and writing into these paths gives full code
// execution / credential control after the next restart. `.env` is restored
// separately via the explicit restoreConfig checkbox, never as a plain file.
const RESTORE_DENY_PATH = /^(?:\.env(?:\..*)?$|\.git\/|backend\/|scripts\/|node_modules\/|package(?:-lock)?\.json$|seed\.js$|\.npmrc$|.*\.(?:sql|sh|bat|ps1|js\.map)$)/i;
function isHighRiskRestorePath(rel) {
  if (!isSafeRelativePath(rel)) return true;
  const normalized = path.normalize(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  return RESTORE_DENY_PATH.test(normalized) ||
    normalized.split('/').some((seg) => seg === '.env' || seg.startsWith('.env.'));
}

// Schema dumps are executed verbatim against the database. Reject statements
// that could create roles, install extensions, read/write server files or
// escalate privileges before they ever reach the driver.
const UNSAFE_SCHEMA_SQL = /\b(?:GRANT|REVOKE|COPY\s|SET\s+(?:ROLE|SESSION\s+AUTHORIZATION)|CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE|TRIGGER|ROLE|USER|DATABASE|EXTENSION|SCHEMA)|DROP\s+(?:ROLE|USER|DATABASE|SCHEMA|FUNCTION)|ALTER\s+(?:ROLE|USER|SYSTEM)|pg_read_file|pg_write_file|lo_import|lo_export|dblink|pg_execute_server_program)\b/i;
function assertSafeSchemaSql(sql) {
  if (UNSAFE_SCHEMA_SQL.test(String(sql || ''))) {
    const e = new Error('Backup schema contains disallowed SQL statements');
    e.status = 400;
    throw e;
  }
}

// Keep intentional 4xx validation messages, but never echo a 500-level error:
// those contain absolute filesystem paths, SQL, S3 keys or upstream SDK text.
function backupError(err, fallback) {
  console.error('[Backup]', fallback, err);
  if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
    return String(err.message || fallback).slice(0, 200);
  }
  return fallback;
}

// Download a backup's manifest + zip into a per-request temp directory.
// Shared by the file-listing and restore endpoints. The caller owns cleanup of
// tmpDir. Per-request directories prevent concurrent requests (e.g. a file
// listing and a restore) from deleting each other's archive.
async function fetchBackupArtifacts(id, cfg) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krewe-art-'));
  const tmpZip = path.join(tmpDir, id + '.zip');
  let manifest;
  if (cfg.provider === 's3') {
    if (!cfg.s3Bucket) { const e = new Error('S3 bucket is not configured'); e.status = 400; throw e; }
    const { GetObjectCommand } = require('@aws-sdk/client-s3');
    const s3 = makeS3Client(cfg);
    try {
      const mRes = await s3.send(new GetObjectCommand({ Bucket: cfg.s3Bucket, Key: cfg.s3Prefix + id + '.json' }));
      manifest = JSON.parse(await mRes.Body.transformToString());
    } catch { const e = new Error('Backup not found'); e.status = 404; throw e; }
    const zRes = await s3.send(new GetObjectCommand({ Bucket: cfg.s3Bucket, Key: cfg.s3Prefix + id + '.zip' }));
    fs.writeFileSync(tmpZip, Buffer.from(await zRes.Body.transformToByteArray()));
  } else if (cfg.provider === 'rclone') {
    if (!cfg.rcloneRemote) { const e = new Error('rclone remote name is not configured'); e.status = 400; throw e; }
    if (!isSafeRclonePath(cfg.rcloneRemote)) { const e = new Error('Invalid rclone remote name'); e.status = 400; throw e; }
    const tmpManJson = path.join(tmpDir, id + '.json');
    try {
      await rcloneDownloadFile(cfg.rcloneRemote, cfg.rcloneFolder, id + '.json', tmpManJson);
      manifest = JSON.parse(fs.readFileSync(tmpManJson, 'utf8'));
    } catch (err) {
      if (/not found|does not exist/i.test(err.message)) { const e = new Error('Backup not found'); e.status = 404; throw e; }
      throw err;
    } finally {
      try { fs.unlinkSync(tmpManJson); } catch { }
    }
    await rcloneDownloadFile(cfg.rcloneRemote, cfg.rcloneFolder, id + '.zip', tmpZip);
  } else {
    // Search every local directory that the backup index scans, so backups
    // shown in the admin UI are always restorable (not just cfg.localPath).
    const { manifestPath, zipPath } = resolveLocalBackupArtifacts(cfg, id);
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.copyFileSync(zipPath, tmpZip);
  }
  return { tmpZip, tmpDir, manifest };
}

async function get__api_admin_backups__id_files(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { id } = req.params;
  if (!backupIdSafe(id)) return res.status(400).json({ error: 'Invalid backup id' });
  try {
    const cfg = readBackupConfig();
    const { tmpZip, tmpDir: artDir, manifest } = await fetchBackupArtifacts(id, cfg);
    try {
      const entries = await listZipEntries(tmpZip);
      const prefix = 'files/app/';
      const files = entries
        .filter((p) => p.startsWith(prefix) && !p.endsWith('/'))
        .map((p) => p.slice(prefix.length))
        .sort();
      const hasConfig = entries.includes('files/.env');
      res.json({
        id,
        contains: manifest.contains || [],
        files,
        hasConfig,
        hasSchema: entries.includes('schema.sql') || entries.includes('files/app/db-schema.sql') ||
          fs.existsSync(path.join(appDir, 'db-schema.sql')),
        hasSecurity: entries.includes('security.json'),
        capabilities: manifest.capabilities || null,
      });
    } catch (err) {
      backupError(err, 'Unable to read backup contents');
      res.status(500).json({ error: 'Unable to read backup contents' });
    } finally {
      try { removeDir(artDir); } catch { }
    }
  } catch (err) {
    const code = err.status || 500;
    res.status(code).json({ error: backupError(err, 'Unable to list backup files') });
  }
}

async function post__api_admin_backups__id_restore(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { id } = req.params;
  if (!backupIdSafe(id)) return res.status(400).json({ error: 'Invalid backup id' });
  const scope = req.body.scope;
  if (!['files', 'database', 'full'].includes(scope)) {
    return res.status(400).json({ error: 'scope must be files, database, or full' });
  }
  const selectedFiles = Array.isArray(req.body.selectedFiles) ? req.body.selectedFiles : null;
  const restoreConfig = req.body.restoreConfig === true;
  const restoreSchema = req.body.restoreSchema === true;
  const restoreSecurity = req.body.restoreSecurity === true;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krewe-rs-'));
  let artDir = null;
  try {
    const cfg = readBackupConfig();
    const artifacts = await fetchBackupArtifacts(id, cfg);
    artDir = artifacts.tmpDir;
    await extractZip(artifacts.tmpZip, tmpDir);

    const manifest = artifacts.manifest || {};
    const contains = Array.isArray(manifest.contains) ? manifest.contains : [];
    const wantFiles = scope === 'files' || scope === 'full';
    const wantDb = scope === 'database' || scope === 'full';
    const restored = [];
    const details = {};

    if (wantFiles) {
      if (!contains.includes('files')) return res.status(400).json({ error: 'This backup does not contain file data' });
      const srcAppDir = path.join(tmpDir, 'files', 'app');
      // appDir is the PROJECT ROOT (utils/backup.js). The page-editor module's
      // appDir points at frontend/; using that here wrote restored pages to
      // frontend/frontend/... and reported success without restoring anything.
      // Restoring .env replaces JWT_SECRET, DB credentials and payment keys.
      // It must be an explicit, per-request choice — never implied by a
      // "restore everything" request from a legacy client.
      const wantConfig = restoreConfig === true;
      let restoredCount = 0;
      const missing = [];

      const copyOne = (rel) => {
        // Selective restore is limited to site files. Server code, scripts,
        // package manifests and .env are never written back from an archive.
        if (!isSafeRelativePath(rel) || isHighRiskRestorePath(rel)) return 'invalid';
        const src = path.resolve(srcAppDir, rel);
        if (src !== srcAppDir && !src.startsWith(srcAppDir + path.sep)) return 'invalid';
        const dest = path.resolve(appDir, rel);
        if (dest === appDir || !dest.startsWith(appDir + path.sep)) return 'invalid';
        if (!fs.existsSync(src) || !fs.statSync(src).isFile()) return 'missing';
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(src, dest);
        return 'ok';
      };

      if (Array.isArray(selectedFiles)) {
        // Selective (individual-file) restore. Report missing selections
        // instead of claiming success when nothing was actually copied.
        for (const rel of selectedFiles) {
          const result = copyOne(rel);
          if (result === 'invalid') return res.status(400).json({ error: 'Invalid file path: ' + rel });
          if (result === 'missing') missing.push(rel);
          else restoredCount++;
        }
        if (selectedFiles.length > 0 && restoredCount === 0) {
          return res.status(404).json({
            error: 'None of the selected files exist in this backup' +
              (missing.length ? ': ' + missing.slice(0, 5).join(', ') : ''),
            missingFiles: missing,
          });
        }
      } else if (fs.existsSync(srcAppDir)) {
        // Complete file restore (legacy clients / offline full recovery).
        const walkRestore = (src, dest) => {
          fs.mkdirSync(dest, { recursive: true });
          for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
            const s = path.join(src, entry.name);
            const d = path.join(dest, entry.name);
            if (entry.isDirectory()) {
              // Never restore executable trees: that is an offline task.
              if (['.git', 'node_modules', 'backend', 'scripts'].includes(entry.name)) continue;
              walkRestore(s, d);
              continue;
            }
            const rel = path.relative(appDir, d).replace(/\\/g, '/');
            if (isHighRiskRestorePath(rel)) { details.skippedFiles = (details.skippedFiles || 0) + 1; continue; }
            fs.copyFileSync(s, d);
            restoredCount++;
          }
        };
        walkRestore(srcAppDir, appDir);
      }
      details.files = restoredCount;
      details.missingFiles = missing;
      if (restoredCount > 0) restored.push('files');

      if (wantConfig) {
        const envSrc = path.join(tmpDir, 'files', '.env');
        if (fs.existsSync(envSrc)) { fs.copyFileSync(envSrc, envFilePath); restored.push('config'); }
      }
    }

    if (wantDb) {
      if (!contains.includes('database')) return res.status(400).json({ error: 'This backup does not contain database data' });
      const dbFile = path.join(tmpDir, 'database.json');
      if (!fs.existsSync(dbFile)) return res.status(400).json({ error: 'Backup archive is missing database.json' });
      const dump = JSON.parse(fs.readFileSync(dbFile, 'utf8'));

      const readOptional = (rel) => {
        const f = path.join(tmpDir, rel);
        return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      };
      // New archives carry schema.sql + security.json at the root. Older ones
      // still contain the checked-in db-schema.sql among the site files.
      // Legacy archives (and DB-only backups) have no schema.sql. Fall back to
      // the checked-in schema used by init_db.sh when the target DB is empty.
      const repoSchema = path.join(appDir, 'db-schema.sql');
      const schemaSql = readOptional('schema.sql') || readOptional(path.join('files', 'app', 'db-schema.sql')) ||
        (fs.existsSync(repoSchema) ? fs.readFileSync(repoSchema, 'utf8') : '');
      // schema.sql is executed verbatim by restoreDatabaseData(). A tampered
      // archive could otherwise create roles, install extensions or read/write
      // server files. Only validate when the admin actually asked to apply it.
      if (restoreSchema) assertSafeSchemaSql(schemaSql);
      let security = null;
      try {
        const secText = readOptional('security.json');
        if (secText) security = JSON.parse(secText);
      } catch (err) { console.warn('[Restore] security.json unreadable:', err.message); }

      const pgClient = await pool.connect();
      try {
        const summary = await restoreDatabaseData(pgClient, dump, {
          schemaSql,
          security,
          applySchema: restoreSchema,
          applySecurity: restoreSecurity,
          allowRoles: false, // never let the web API create DB roles
          logger: (msg) => console.log('[Restore] ' + msg),
        });
        details.database = summary;
        restored.push('database');
        if (summary.schemaApplied) restored.push('schema');
        if (restoreSecurity && security) restored.push('security');
      } finally {
        pgClient.release();
      }
    }

    if (restored.length === 0) return res.status(400).json({ error: 'Nothing was restored' });
    res.json({ ok: true, restored, details });
  } catch (err) {
    res.status(err.status || 500).json({ error: backupError(err, 'Restore failed') });
  } finally {
    if (artDir) { try { removeDir(artDir); } catch {} }
    try { removeDir(tmpDir); } catch {}
  }
}

async function delete__api_admin_backups__id(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const { id } = req.params;
  if (!backupIdSafe(id)) return res.status(400).json({ error: 'Invalid backup id' });

  try {
    const cfg = readBackupConfig();
    if (cfg.provider === 's3') {
      if (!cfg.s3Bucket) return res.status(400).json({ error: 'S3 bucket is not configured' });
      const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
      const s3 = makeS3Client(cfg);
      await s3.send(new DeleteObjectCommand({ Bucket: cfg.s3Bucket, Key: cfg.s3Prefix + id + '.zip' }));
      await s3.send(new DeleteObjectCommand({ Bucket: cfg.s3Bucket, Key: cfg.s3Prefix + id + '.json' }));
    } else if (cfg.provider === 'rclone') {
      if (!cfg.rcloneRemote) return res.status(400).json({ error: 'rclone remote name is not configured' });
      if (!isSafeRclonePath(cfg.rcloneRemote)) return res.status(400).json({ error: 'Invalid rclone remote name' });
      await rcloneDeleteFile(cfg.rcloneRemote, cfg.rcloneFolder, id + '.zip');
      await rcloneDeleteFile(cfg.rcloneRemote, cfg.rcloneFolder, id + '.json');
    } else {
      const { manifestPath, zipPath } = resolveLocalBackupArtifacts(cfg, id, { requireZip: false });
      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
      if (fs.existsSync(manifestPath)) fs.unlinkSync(manifestPath);
    }
    res.json({ ok: true, deleted: id });
  } catch (err) {
    console.error('Failed to delete backup', err);
    backupError(err, 'Unable to delete backup');
    res.status(500).json({ error: 'Unable to delete backup' });
  }
}
module.exports = { delete__api_admin_backups__id,isSafeRelativePath,get__api_admin_backup_location,get__api_admin_backup_rclone_check,get__api_admin_backups,get__api_admin_backup_schedule,get__api_admin_backups__id_files,post__api_admin_backups,post__api_admin_backups__id_restore,put__api_admin_backup_location,put__api_admin_backup_schedule, };
