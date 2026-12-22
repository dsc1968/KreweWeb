// Express application: middleware, static assets, and API routers.
// This module intentionally does NOT call app.listen() — see server.js.

// Any rejected promise from an async route handler is forwarded to the express
// error middleware instead of becoming an unhandledRejection (which terminates
// Node >= 15 by default). Must be loaded before the routers are created.
require('express-async-errors');

const express = require('express');
const cors = require('cors');
const path = require('path');
const helmet = require('helmet');
const multer = require('multer');
const {
  authLimiter, otpSendLimiter, otpVerifyLimiter, publicWriteLimiter, uploadLimiter,
} = require('./middlewares/rateLimit');

const app = express();

// Behind a reverse proxy set TRUST_PROXY=<hop count> so req.ip / req.secure are
// the real client's. Opt-in keeps direct-exposure installs from trusting a
// spoofable X-Forwarded-* header.
const trustProxy = Number.parseInt(process.env.TRUST_PROXY || '', 10);
if (Number.isInteger(trustProxy) && trustProxy > 0) app.set('trust proxy', trustProxy);

// HTTPS enforcement is opt-in: this app is often served over plain HTTP on a LAN
// with NODE_ENV=production, and an unconditional redirect would make those
// installs unreachable. Set ENFORCE_HTTPS=true once TLS is actually available.
if (process.env.ENFORCE_HTTPS === 'true') {
  app.use((req, res, next) => {
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (req.secure || proto === 'https') return next();
    return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
  });
}

// Security response headers. CSP is REPORT-ONLY: the page editor and the admin
// configuration UI rely on inline scripts/styles, so enforcing a strict policy
// here would break the product. Reports let us tighten it incrementally.
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false,
  hsts: false,
}));
app.use(helmet.contentSecurityPolicy({
  reportOnly: true,
  useDefaults: false,
  directives: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'", 'https://js.stripe.com', 'https://www.paypal.com'],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: ["'self'", 'https://api.stripe.com', 'https://api-m.paypal.com', 'https://api-m.sandbox.paypal.com'],
    frameSrc: ["'self'", 'https://js.stripe.com', 'https://www.paypal.com'],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'self'"],
    reportUri: ['/api/csp-report'],
  },
}));
app.use((req, res, next) => {
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  // HSTS is meaningless (and browsers ignore it) on plain HTTP, so only emit it
  // for requests that genuinely arrived over HTTPS.
  if (req.secure || proto === 'https') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.set('Permissions-Policy', 'geolocation=(), camera=(), microphone=(), payment=(self)');
  next();
});

// CORS stays public by default (same behaviour as before) so existing
// integrations keep working. Set CORS_ORIGIN=https://a.example,https://b.example
// to lock it down; credentials are never allowed with the wildcard default.
const allowedOrigins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => {
    if (!allowedOrigins.length) return cb(null, '*');
    if (!origin || allowedOrigins.includes(origin)) return cb(null, origin || '*');
    return cb(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
}));
app.use(express.json());
app.post('/api/csp-report',
  express.json({ type: ['application/csp-report', 'application/json'] }),
  (req, res) => {
    if (process.env.CSP_LOG_REPORTS === 'true') {
      console.warn('[CSP report]', JSON.stringify(req.body || {}).slice(0, 2000));
    }
    res.status(204).end();
  });

// Serve the frontend (moved from app/ to frontend/). Dev/build artefacts are
// served from this directory by express.static; do not expose them.
const frontendDir = path.join(__dirname, '..', 'frontend');
const BLOCKED_STATIC_PATH = /^\/(?:seed\.js|README\.md|db-init\.sql|db-schema\.sql|package(?:-lock)?\.json|scripts\/(?:.*)|assets\/\.env)/i;
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (BLOCKED_STATIC_PATH.test(req.path)) return res.status(403).end();
  next();
});
// Prevent browsers from caching JS/CSS so admin/editor fixes are always picked
// up immediately (avoids stale-script issues where some pages keep old behavior).
app.use((req, res, next) => {
  if (/\.(js|css|html)$/i.test(req.path)) {
    res.set('Cache-Control', 'no-cache');
  }
  next();
});
app.use(express.static(frontendDir, {
  dotfiles: 'deny',
  setHeaders(res) { res.setHeader('X-Content-Type-Options', 'nosniff'); },
}));

// Path-scoped abuse limits. Registered before the routers so no handler is
// reached after the limit is exhausted.
app.use('/api/auth/login', authLimiter);
app.use(['/api/auth/register/request-code', '/api/auth/mfa/send'], otpSendLimiter);
app.use(['/api/auth/register/verify-code', '/api/auth/mfa/verify'], otpVerifyLimiter);
app.use(['/api/contact', '/api/join-request', '/api/parade-application'], publicWriteLimiter);
app.use('/api/admin/upload-image', uploadLimiter);

// Domain routers (handlers live in backend/controllers, wired in backend/routes).
app.use(require('./routes/auth'));
app.use(require('./routes/contact'));
app.use(require('./routes/content'));
app.use(require('./routes/albums'));
app.use(require('./routes/users'));
app.use(require('./routes/shop'));
app.use(require('./routes/backup'));
app.use(require('./routes/config'));
app.use(require('./routes/health'));
app.use(require('./routes/misc'));

// Single terminal error handler. Details stay in the server log; the client
// never receives stack traces, SQL fragments, file paths or upstream messages.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const isMulter = err instanceof multer.MulterError;
  const status = Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 500
    ? err.statusCode
    : (err.status === 413 || err.type === 'entity.too.large' ? 413 : (isMulter ? 400 : 500));
  const message = status === 413
    ? 'Request body is too large'
    : (status < 500 && (err.expose || isMulter)
        ? String(err.message || 'Bad request').slice(0, 200)
        : (status < 500 ? 'Bad request' : 'An unexpected error occurred'));
  console.error('[Request error]', req.method, req.path, '->', status, err);
  res.status(status).json({ error: message });
});

module.exports = app;
