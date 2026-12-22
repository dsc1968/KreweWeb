// Small express guards that must run BEFORE a body/ multipart parser.
const { canManagePictureCatalogs } = require('../utils/validation');

// multer has already written the uploaded file to disk by the time a route
// handler checks authorization, so the check has to be a pre-route middleware.
function requirePictureCatalog(req, res, next) {
  if (!canManagePictureCatalogs(req)) return res.status(403).json({ error: 'Forbidden' });
  next();
}

module.exports = { requirePictureCatalog };
