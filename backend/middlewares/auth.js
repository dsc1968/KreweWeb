// Authentication middleware: verifies the JWT bearer token (or krewe_token cookie)
// and attaches the authenticated user to req.user before the route handler runs.
const jwt = require('jsonwebtoken');
const { pool, JWT_SECRET } = require('../config/db');
const { normalizeRoleSet, primaryRole } = require('../utils/validation');

// Only HS256 tokens are accepted. Pinning the algorithm prevents algorithm-
// confusion attacks. Issuer/audience are enforced when present on the payload so
// tokens minted before this hardening (no iss/aud claims) keep working.
const VERIFY_OPTS = { algorithms: ['HS256'] };
const TOKEN_ISSUER = 'krewe-api';
const TOKEN_AUDIENCE = 'krewe-web';

async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1];
  if (!token && req.headers.cookie) {
    const cookieMatch = req.headers.cookie
      .split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith('krewe_token='));
    if (cookieMatch) token = cookieMatch.slice('krewe_token='.length);
  }
  if (!token) return res.status(401).json({ error: 'Missing token' });

  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET, VERIFY_OPTS);
  } catch (_error) {
    return res.status(401).json({ error: 'Invalid token' });
  }

  // An MFA challenge / enrollment token is a limited credential: it may only
  // be used with the MFA endpoints, never as a full-access session token.
  // Tokens with no token_use claim are pre-hardening access tokens and remain
  // valid until they expire (no forced re-login).
  if (payload.token_use === 'mfa' || payload.mfaChallenge === true ||
      payload.token_use === 'password_change' ||
      (payload.iss && payload.iss !== TOKEN_ISSUER) ||
      (payload.aud && payload.aud !== TOKEN_AUDIENCE) ||
      !Number.isInteger(payload.userId)) {
    return res.status(401).json({ error: 'Invalid token type' });
  }

  try {
    // Keep this as the FIRST query in the middleware: the authoritative role
    // lookup is what makes role changes take effect without re-login.
    const userResult = await pool.query(
      'SELECT id, role, roles, token_version FROM users WHERE id = $1', [payload.userId]);
    if (userResult.rowCount === 0) {
      return res.status(401).json({ error: 'User no longer exists' });
    }

    const currentUser = userResult.rows[0];
    // Session revocation: tokens embed the user's token_version at issue time.
    // A legacy row (column absent) / legacy token (claim absent) is treated as
    // version 0 so existing sessions are never invalidated by this upgrade.
    const currentVersion = Number.isInteger(currentUser.token_version) ? currentUser.token_version : 0;
    if (payload.tv != null && payload.tv !== currentVersion) {
      return res.status(401).json({ error: 'Session expired' });
    }

    // Resolve the authoritative role set from the DB (fresh on every request so
    // role changes take effect without re-login). Fall back to the legacy
    // single `role` when `roles` has not been populated yet.
    const roles = normalizeRoleSet(
      Array.isArray(currentUser.roles) && currentUser.roles.length ? currentUser.roles : currentUser.role
    );
    if (roles.includes('disabled')) {
      return res.status(403).json({ error: 'Account is disabled' });
    }

    req.user = {
      ...payload,
      role: primaryRole(roles),
      roles,
    };
    next();
  } catch (error) {
    console.error('Token authentication lookup failed', error);
    res.status(500).json({ error: 'Unable to validate token' });
  }
}


module.exports = { authenticateToken };
