// Path-scoped rate limiters. Deliberately NOT a global limiter: the admin UI
// issues a lot of legitimate background requests and a blanket limit would
// break normal use. Only the unauthenticated / abuse-prone endpoints are
// throttled. Set TRUST_PROXY=<hop count> when running behind a reverse proxy
// so req.ip is the real client instead of the proxy address.
const { rateLimit } = require('express-rate-limit');

const BASE = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // express-rate-limit v8 throws on certain proxy/X-Forwarded-For setups.
  // A misconfigured header should never turn into a 500 for a real visitor,
  // so use the permissive validation mode and document TRUST_PROXY instead.
  validate: false,
};

function limiter(options) {
  return rateLimit({ ...BASE, ...options });
}

// Password guessing. Successful logins are not counted, so genuine users are
// never locked out by normal use.
const authLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  message: { error: 'Too many sign-in attempts. Please try again later.' },
});

// Sending a code is expensive (email/SMS gateway) and can be used to harass a
// victim or enumerate accounts, so keep it tight.
const otpSendLimiter = limiter({
  windowMs: 10 * 60 * 1000,
  limit: 5,
  message: { error: 'Too many code requests. Please wait before requesting another.' },
});

// Verifying is cheap but still brute-forceable; the per-challenge attempt cap
// in authController is the primary defence, this is the backstop.
const otpVerifyLimiter = limiter({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  message: { error: 'Too many verification attempts. Please request a new code.' },
});

// Public write endpoints (contact form, join requests, parade applications).
const publicWriteLimiter = limiter({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  message: { error: 'Too many submissions. Please try again later.' },
});

// Image uploads write to disk; cap them even for authenticated picture admins.
const uploadLimiter = limiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: { error: 'Too many uploads. Please try again later.' },
});

module.exports = {
  authLimiter,
  otpSendLimiter,
  otpVerifyLimiter,
  publicWriteLimiter,
  uploadLimiter,
};
