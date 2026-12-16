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
const { ENV_CONFIG_ALLOWLIST, envFilePath, parseEnvFile, serializeEnvFile } = require('../utils/envConfig');
const { appDir, BACKUP_CONFIG_KEYS, BACKUP_SCHEDULE_KEYS, backupIdSafe, collectBackupAppFiles, computeNextScheduledBackup, createBackup, DB_TABLES_INSERT_ORDER, execFileAsync, extractZip, isSafeColumnName, isSafeRclonePath, listZipEntries, makeS3Client, readBackupConfig, readBackupSchedule, reconcileBackupRecords, removeDir, resolveLocalBackupArtifacts, restoreDatabaseData, rcloneDeleteFile, rcloneDownloadFile, rcloneListFiles, rcloneRun, rcloneUploadFile, zipDirectory } = require('../utils/backup');

async function get__api_admin_backup_location(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  try {
    const content = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf8') : '';
    const all = parseEnvFile(content);
    const config = {};
    for (const key of BACKUP_CONFIG_KEYS) config[key] = all[key] ?? '';
    res.json({ config });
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
      safe[key] = updates[key].trim();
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
    res.json({ ok: false, error: err.message.slice(0, 300) });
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
    res.status(500).json({ error: 'Unable to list backups: ' + err.message });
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
    res.status(500).json({ error: 'Unable to create backup: ' + err.message });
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
      res.status(500).json({ error: 'Unable to read backup contents: ' + err.message });
    } finally {
      try { removeDir(artDir); } catch { }
    }
  } catch (err) {
    const code = err.status || 500;
    res.status(code).json({ error: err.message || 'Unable to list backup files' });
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
      const wantConfig = selectedFiles == null || restoreConfig;
      let restoredCount = 0;
      const missing = [];

      const copyOne = (rel) => {
        if (!isSafeRelativePath(rel)) return 'invalid';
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
            if (entry.isDirectory()) walkRestore(s, d);
            else { fs.copyFileSync(s, d); restoredCount++; }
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
    console.error('Failed to restore backup', err);
    res.status(err.status || 500).json({ error: 'Restore failed: ' + err.message });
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
    res.status(500).json({ error: 'Unable to delete backup: ' + err.message });
  }
}
module.exports = { delete__api_admin_backups__id,isSafeRelativePath,get__api_admin_backup_location,get__api_admin_backup_rclone_check,get__api_admin_backups,get__api_admin_backup_schedule,get__api_admin_backups__id_files,post__api_admin_backups,post__api_admin_backups__id_restore,put__api_admin_backup_location,put__api_admin_backup_schedule, };
