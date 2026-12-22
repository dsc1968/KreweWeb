const fs = require('fs');
const path = require('path');
const multer = require('multer');
// This module lives in backend/utils/, so reaching the real (served) frontend
// at the project ROOT requires going up TWO levels. app.js serves the root
// `frontend/`, so uploads and saved pages must land there -- otherwise images
// 404 (the <img> falls back to its alt text) and page saves are written to an
// unserved directory.
const appDir = path.join(__dirname, '..', '..', 'frontend');
const fileBackupsDir = path.join(__dirname, '..', '_file_backups');
const imagesDir = path.join(__dirname, '..', '..', 'frontend', 'assets', 'images');
if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, imagesDir);
  },
  filename: function (req, file, cb) {
    // Sanitize the original name and keep its extension so the file is served
    // as a real image. Previously the `target` field (e.g. "user-added" or
    // "content") was mistakenly used AS the filename and the extension was
    // dropped, which produced a nameless/extensionless file and broke image
    // rendering. `target` is no longer used for naming.
    const safeName = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
    const name = Date.now() + '_' + safeName;
    cb(null, name);
  }
});
// Only real raster images may be uploaded. SVG is deliberately excluded: it is
// active XML that can carry script, and express.static serves it as text/html
// in some configurations. Both the extension AND the declared MIME type must
// match, and the size is capped so a single request cannot fill the disk.
const ALLOWED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 8, parts: 10 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext) || !ALLOWED_IMAGE_MIME.has(file.mimetype)) {
      const err = new Error('Only JPG, PNG, GIF or WebP images up to 5MB are allowed');
      err.statusCode = 400;
      err.expose = true; // safe, user-facing validation message
      return cb(err);
    }
    cb(null, true);
  },
});

function listImagesInDirectory(baseDir, currentDir = baseDir, files = []) {
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  entries.forEach((entry) => {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      listImagesInDirectory(baseDir, fullPath, files);
      return;
    }

    const extension = path.extname(entry.name).toLowerCase();
    if (!['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg'].includes(extension)) return;
    const relativePath = path.relative(baseDir, fullPath).split(path.sep).join('/');
    files.push(`/assets/images/${relativePath}`);
  });
  return files;
}


function resolveEditableFilePath(requestedPath) {
  if (!requestedPath || typeof requestedPath !== 'string') return null;
  const ext = path.extname(requestedPath).toLowerCase();
  if (!['.html', '.css'].includes(ext)) return null;
  const relative = requestedPath.startsWith('/') ? requestedPath.slice(1) : requestedPath;
  const resolved = path.resolve(appDir, relative);
  // Must remain inside the app/ directory
  if (!resolved.startsWith(appDir + path.sep) && resolved !== appDir) return null;
  return resolved;
}

module.exports = { appDir,fileBackupsDir,imagesDir,listImagesInDirectory,resolveEditableFilePath,storage,upload, };
