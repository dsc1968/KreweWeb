const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool, JWT_SECRET, REGISTRATION_CODE_TTL_MINUTES, SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_REPLY_TO, CONTACT_RECIPIENT, JOIN_REQUEST_RECIPIENTS } = require('../config/db');
const { ADMIN_EDIT_EXCLUDED_PAGES, HEX_COLOR_PATTERN, LENGTH_VALUE_PATTERN, BORDER_STYLE_VALUES, normalizePagePath, isAdminEditablePagePath, validateEditablePagePath, normalizeHexColor, normalizeLengthValue, normalizeBorderStyle, normalizePositionMode, normalizeCoordinate, normalizeOpacityValue, isAdmin, isShopManager, isFloatAdmin, normalizeRoleSet, primaryRole, isElevatedRoleName } = require('../utils/validation');
const { smtpTransport, normalizeEmailAddress, isValidEmailAddress, generateVerificationCode, maskVerificationTarget, sendVerificationMail, dispatchVerificationCode, dispatchMfaCode, verifyPlivoOtp, isSmsConfigured, timingSafeEqualText } = require('../utils/email');
const { randomBase32Secret, verifyTotp, buildOtpauthUri } = require('../utils/totp');

// Optional QR-code rendering for authenticator-app provisioning. When the
// `qrcode` package is installed we return a PNG data URI so the client can
// show a scannable code; otherwise we fall back to a copyable secret + URI.
let QRCode = null;
try { QRCode = require('qrcode'); } catch (_qrErr) { QRCode = null; }

// Builds the provisioning details an authenticator app needs to enroll: the
// otpauth:// URI (for QR scanning) plus the raw base32 secret (for manual
// entry) and, when available, a scannable QR image data URI.
async function buildAuthenticatorProvisioning(email, secret, issuer = 'Krewe Mystique') {
  const otpauthUri = buildOtpauthUri({ issuer, account: email, secretBase32: secret });
  let qr = null;
  if (QRCode && QRCode.toDataURL) {
    try {
      qr = await QRCode.toDataURL(otpauthUri, { margin: 2, width: 240 });
    } catch (_qrErr) {
      qr = null;
    }
  }
  return { method: 'authenticator', otpauthUri, secret, qr, issuer };
}
const { appDir, fileBackupsDir, imagesDir, listImagesInDirectory, resolveEditableFilePath, storage, upload } = require('../utils/files');
const { ashWednesdayDate, ashWednesdayISO, checkAndRunSeasonReset, currentSeasonYear, easterDate, parseSeasonEndConfig, performSeasonReset, resolveSeasonEndDate, seasonEndISO } = require('../utils/season');
const { ENV_CONFIG_ALLOWLIST, envFilePath, parseEnvFile, serializeEnvFile } = require('../utils/envConfig');
const { appDir: _bAppDir, getSiteSetting, setSiteSetting, BACKUP_CONFIG_KEYS, backupIdSafe, collectBackupAppFiles, DB_TABLES_INSERT_ORDER, execFileAsync, extractZip, fileBackupsDir: _bFb, isSafeColumnName, isSafeRclonePath, listLocalBackupsFromDir, listRcloneBackupManifests, listS3BackupManifests, makeS3Client, rcloneDeleteFile, rcloneDownloadFile, rcloneListFiles, rcloneRun, rcloneUploadFile, readBackupConfig, removeDir, zipDirectory } = require('../utils/backup');

// ── MFA configuration & helpers ──────────────────────────────────────────────

const MFA_MODES = ['off', 'admins_only', 'registration', 'registration_and_login'];

const MFA_METHODS = ['email', 'sms', 'authenticator'];

// The MFA methods the site can actually offer right now. SMS is only included
// when the SMS gateway (Plivo) is configured — the same condition
// dispatchMfaCode() uses — so dropping it here hides the SMS option in the UI.
// The TOTP "authenticator" method needs no gateway, so it is always offered.
// Email remains the default/primary method (see policy + UI defaults).
function getAvailableMfaMethods() {

  const methods = ['email', 'authenticator'];
  if (isSmsConfigured()) methods.push('sms');
  return methods;
}
const MFA_CODE_TTL_MINUTES = REGISTRATION_CODE_TTL_MINUTES; // reuse verification TTL
const MFA_MAX_ATTEMPTS = 5;
const REGISTRATION_MAX_ATTEMPTS = 5;

// Typed, signed JWTs. Limiting the accepted algorithm blocks alg-confusion, and
// issuer/audience make tokens minted for one purpose useless for another.
// The MFA token is deliberately NOT usable as an access token (see below).
const TOKEN_ISSUER = 'krewe-api';
const TOKEN_AUDIENCE = 'krewe-web';
const ACCESS_TOKEN_OPTS = { expiresIn: '7d', algorithm: 'HS256', issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE };
const MFA_TOKEN_OPTS = { expiresIn: '10m', algorithm: 'HS256', issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE };
const MFA_VERIFY_OPTS = { algorithms: ['HS256'], issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE };

// The frontend authenticates with the token returned in the JSON body (see
// getToken() in frontend/auth.js), so the cookie is a secondary path. Making it
// HttpOnly + Strict does not change any client behaviour but removes a
// script-readable copy of the credential. `secure` is only set when the
// request actually arrived over HTTPS, so plain-HTTP local installs keep
// working.
function setSessionCookie(req, res, token) {
  const forwarded = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = req.secure === true || forwarded === 'https';
  res.cookie('krewe_token', token, {
    path: '/', httpOnly: true, secure, sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

function clearSessionCookie(req, res) {
  const forwarded = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = req.secure === true || forwarded === 'https';
  res.clearCookie('krewe_token', { path: '/', httpOnly: true, secure, sameSite: 'strict' });
}

async function getMfaMode() {
  try {
    const v = await getSiteSetting('mfa_mode');
    return MFA_MODES.includes(v) ? v : 'off';
  } catch {
    return 'off';
  }
}

// Anyone with elevated privilege over a plain member: full admins plus every
// scoped limited-admin role (store, float, finance, picture, website). All
// require MFA. The list lives in validation.js so new capabilities are
// automatically covered.
function isElevatedRole(role) {
  return isElevatedRoleName(role);
}

// Whether MFA is mandated for this user under the current system policy.
function mfaPolicyRequires(role, mode, email) {
  // The legacy bootstrap admin (admin@krewe.local) used to be exempt from MFA
  // so a fresh install could sign in before email/SMS was configured. That
  // well-known account is no longer created by default; keep the bypass only
  // as an explicit opt-in for installations that still rely on it.
  if (email && email.toLowerCase() === 'admin@krewe.local' &&
      process.env.BOOTSTRAP_ADMIN_MFA_EXEMPT === 'true') return false;
  if (mode === 'off') return false;
  // Only 'registration_and_login' forces MFA for every role at login. The other
  // enforced modes ('admins_only' and 'registration') require MFA at login
  // for elevated roles only - regular members and guests are not prompted.
  // ('registration' still requires MFA during sign-up via registrationRequiresMfa().)
  if (mode === 'registration_and_login') return true;
  return isElevatedRole(role);
}

// Whether a plain member must enroll MFA during registration (sign-up).
function registrationRequiresMfa(mode) {
  return mode === 'registration' || mode === 'registration_and_login';
}



function issueMfaToken(userId) {
  // mfaChallenge is retained for older clients that inspect the claim, while
  // token_use is what the backend now enforces. authenticateToken() rejects
  // both, so this limited credential can never be used as a session token.
  return jwt.sign(
    { userId, token_use: 'mfa', mfaChallenge: true },
    JWT_SECRET,
    { ...MFA_TOKEN_OPTS, jwtid: crypto.randomUUID() }
  );
}

function verifyMfaToken(token) {
  const decoded = jwt.verify(token, JWT_SECRET, MFA_VERIFY_OPTS);
  if (!decoded || decoded.token_use !== 'mfa' || !Number.isInteger(decoded.userId)) {
    throw new Error('invalid mfa token');
  }
  return decoded.userId;
}

function maskMfaTarget(method, target) {
  if (method === 'sms') {
    const digits = String(target || '').replace(/\D/g, '');
    return digits.length >= 4 ? `***-***-${digits.slice(-4)}` : 'your phone';
  }
  return maskVerificationTarget(target);
}

async function startMfaChallenge(userId, method, target, secret) {
  const expiresAt = new Date(Date.now() + MFA_CODE_TTL_MINUTES * 60 * 1000);
  await pool.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
  let code = null;
  let requestUuid = null;
  let delivery;
  if (method === 'authenticator') {
    // TOTP: there is no code to "send". The shared secret is either one
    // we just generated (enrollment) or the user's stored secret (login).
    // We stash it in the `code` column so mfa/verify can recompute the TOTP.
    let sec = secret || null;
    if (!sec) {
      const r = await pool.query('SELECT mfa_secret FROM users WHERE id = $1', [userId]);
      sec = (r.rows[0] && r.rows[0].mfa_secret) || null;
    }
    code = sec;
    target = target || '';
    delivery = undefined;
  } else if (method === 'email') {
    code = generateVerificationCode();
    delivery = await dispatchMfaCode('email', target, code);
  } else {
    // SMS: Plivo generates the code (Verify API) or we generate it locally
    // (Messaging API / dev fallback). Store whichever applies.
    delivery = await dispatchMfaCode('sms', target, null);
    if (delivery && delivery.requestUuid) requestUuid = delivery.requestUuid;
    if (delivery && delivery.code) code = delivery.code;
    else if (delivery && delivery.devCode) code = delivery.devCode;
  }
  await pool.query(
    `INSERT INTO mfa_challenges (user_id, method, target, code, request_uuid, attempts, expires_at)
     VALUES ($1, $2, $3, $4, $5, 0, $6)`,
    [userId, method, target, code, requestUuid, expiresAt]
  );
  return delivery;
}


async function post__api_auth_register_request_code(req, res) {
  const email = normalizeEmailAddress(req.body.email);
  const fullName = typeof req.body.full_name === 'string' ? req.body.full_name.trim() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const verificationMethod = 'email';
  const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
  // Registration defaults new members to email MFA; they can switch to SMS later
  // from their profile. We deliberately ignore any mfa_method sent by the client.
  const mfaMethod = 'email';

  if (!email || !fullName || !password) {
    return res.status(400).json({ error: 'Email, full name and password are required' });
  }

  if (!isValidEmailAddress(email)) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }

  try {
    const existingUser = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existingUser.rowCount > 0) {
      return res.status(409).json({ error: 'Email already in use' });
    }

    // A phone number is optional at registration, but when supplied it must be
    // unique - just like the email. Reject duplicates against existing profiles
    // and any other in-flight (non-expired) pending registration. Exclude the
    // caller's own pending row (matched by email) so re-requesting a code does
    // not flag their own number as taken.
    if (phone) {
      const existingPhone = await pool.query('SELECT 1 FROM user_profiles WHERE phone = $1 LIMIT 1', [phone]);
      if (existingPhone.rowCount > 0) {
        return res.status(409).json({ error: 'Phone number already in use' });
      }
      const pendingPhone = await pool.query(
        'SELECT 1 FROM pending_registrations WHERE phone = $1 AND email <> $2 AND expires_at > NOW() LIMIT 1',
        [phone, email]
      );
      if (pendingPhone.rowCount > 0) {
        return res.status(409).json({ error: 'Phone number already in use' });
      }
    }

    const salt = bcrypt.genSaltSync(10);
    const hash = bcrypt.hashSync(password, salt);
    const verificationCode = generateVerificationCode();
    const verificationTarget = email;
    const expiresAt = new Date(Date.now() + REGISTRATION_CODE_TTL_MINUTES * 60 * 1000);

    await pool.query('DELETE FROM pending_registrations WHERE expires_at < NOW()', []);
    await pool.query(
      `INSERT INTO pending_registrations (
         email, phone, full_name, password_hash, verification_method, verification_target, verification_code, desired_mfa_method, attempts, expires_at, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, NOW())
       ON CONFLICT (email)
       DO UPDATE SET
         phone = EXCLUDED.phone,
         full_name = EXCLUDED.full_name,
         password_hash = EXCLUDED.password_hash,
         verification_method = EXCLUDED.verification_method,
         verification_target = EXCLUDED.verification_target,
         verification_code = EXCLUDED.verification_code,
         desired_mfa_method = EXCLUDED.desired_mfa_method,
         attempts = 0,
         expires_at = EXCLUDED.expires_at,
         created_at = NOW()`,
      [email, phone || null, fullName, hash, verificationMethod, verificationTarget, verificationCode, mfaMethod, expiresAt]
    );

    let deliveryWarning = '';
    try {
      await dispatchVerificationCode(verificationTarget, verificationCode);
    } catch (deliveryError) {
      if (process.env.NODE_ENV === 'production') {
        throw deliveryError;
      }

      console.warn('Verification delivery failed in development; using dev fallback', deliveryError);
      deliveryWarning = 'Verification delivery is not configured, using development fallback code.';
    }

    const response = {
      message: deliveryWarning || `Verification code sent to ${maskVerificationTarget(verificationTarget)}.`,
      verificationRequired: true,
      verificationMethod,
      expiresInMinutes: REGISTRATION_CODE_TTL_MINUTES,
    };

    res.status(202).json(response);
  } catch (error) {
    console.error('Registration verification request failed', error);
    if (error.statusCode) {
      // Never echo upstream/configuration details (SMTP host, SMS errors, ...).
      return res.status(error.statusCode).json({ error: 'Unable to send a verification code right now. Please contact an administrator.' });
    }
    res.status(500).json({ error: 'Unable to start registration verification' });
  }
}

async function post__api_auth_register_verify_code(req, res) {
  const email = normalizeEmailAddress(req.body.email);
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';

  if (!email || !code) {
    return res.status(400).json({ error: 'Email and verification code are required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM pending_registrations WHERE expires_at < NOW()');

        const pendingResult = await client.query(
      `SELECT email, full_name, password_hash, verification_code, attempts, expires_at, phone, desired_mfa_method
       FROM pending_registrations WHERE email = $1 FOR UPDATE`,
      [email]
    );

    if (pendingResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'No pending registration found. Request a new verification code.' });
    }

    const pending = pendingResult.rows[0];
    // Cap guesses per pending registration. Combined with the request-code
    // rate limiter this makes a 6-digit email code impractical to brute force.
    if (pending.expires_at && new Date(pending.expires_at) < new Date()) {
      await client.query('ROLLBACK');
      return res.status(410).json({ error: 'That code has expired. Request a new one.' });
    }
    if (Number(pending.attempts || 0) >= REGISTRATION_MAX_ATTEMPTS) {
      await client.query('ROLLBACK');
      return res.status(429).json({ error: 'Too many attempts. Request a new code.' });
    }
    if (!timingSafeEqualText(code, String(pending.verification_code || ''))) {
      await client.query('UPDATE pending_registrations SET attempts = attempts + 1 WHERE email = $1', [email]);
      await client.query('COMMIT');
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    if (pending.phone) {
      const dupPhone = await client.query('SELECT 1 FROM user_profiles WHERE phone = $1 LIMIT 1', [pending.phone]);
      if (dupPhone.rowCount > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Phone number already in use' });
      }
    }

    const insertResult = await client.query(
      `INSERT INTO users (email, full_name, role, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, full_name, role, joined_at`,
      [pending.email, pending.full_name, 'disabled', pending.password_hash]
    );
    const user = insertResult.rows[0];

    const mode = await getMfaMode();
    await client.query('DELETE FROM pending_registrations WHERE email = $1', [email]);

    // When MFA is required at registration we seed email as the default method
    // and treat the email verification code just entered as the single required
    // MFA step (it already proves ownership of the address). We enroll email MFA
    // and log the user straight in below - there is no need to send a second,
    // separate MFA code to the same address. Members who prefer SMS or an
    // authenticator app can switch from their profile later.
    if (registrationRequiresMfa(mode)) {
      await client.query(
        "UPDATE users SET mfa_method = 'email', mfa_enrolled = TRUE WHERE id = $1",
        [user.id]
      );
    }

    await client.query('COMMIT');
    // Notify admins of new pending registration
    try {
      if (JOIN_REQUEST_RECIPIENTS) {
        const recipients = JOIN_REQUEST_RECIPIENTS
          .split(',')
          .map(e => e.trim())
          .filter(e => e.length > 0);
        if (recipients.length > 0) {
          const emailBody = `
            New Krewe Registration Pending Approval

            Email: ${pending.email}
            Full Name: ${pending.full_name}
            Phone: ${pending.phone || 'Not provided'}
          `;
          await smtpTransport.sendMail({
            from: SMTP_FROM,
            to: recipients.join(', '),
            subject: 'New Krewe Registration Pending Approval',
            text: emailBody.trim()
          });
        }
      }
    } catch (emailError) {
      console.error('Failed to send registration approval notification:', emailError);
    }
    const token = generateToken(user);
    setSessionCookie(req, res, token);
    res.status(201).json({
      user: {
        id: user.id,
        email: user.email,
        phone: pending.phone,
        full_name: user.full_name,
        role: user.role,
      },
      token,
      mfaEnrolled: registrationRequiresMfa(mode),
      message: 'Account created. An administrator will review your application.',
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Registration verification failed', error);
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That email is already in use' });
    }
    res.status(500).json({ error: 'Unable to complete registration' });
  } finally {
    client.release();
  }
}

// Direct registration is intentionally disabled: creating an account without
// proving ownership of the email address allowed anyone to squat addresses and
// left the account's MFA enrollment to an unverified party. All public sign-ups
// now go through /api/auth/register/request-code -> /verify-code, regardless of
// the site's MFA mode. Kept as a handler so old bookmarks get a clear message.
async function post__api_auth_register(_req, res) {
  return res.status(400).json({ error: 'Email verification is required. Please request a verification code.' });
}

async function post__api_auth_login(req, res) {
  const email = normalizeEmailAddress(req.body.email);
  const password = req.body.password;
  if (!email || !password) return res.status(400).json({ error: 'Email and password required' });
  try {
    const result = await pool.query(
      `SELECT u.id, u.email, u.full_name, u.role, u.roles, u.password_hash, u.mfa_method, u.mfa_enrolled,
              u.token_version, u.must_change_password, p.phone AS profile_phone
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.email = $1`,
      [email]
    );
    if (result.rowCount === 0) return res.status(401).json({ error: 'Invalid credentials' });
    const user = result.rows[0];
    if (user.role === 'disabled') return res.status(403).json({ error: 'Account is disabled' });
    const ok = bcrypt.compareSync(password, user.password_hash || '');
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    const mode = await getMfaMode();
    if (mfaPolicyRequires(user.role, mode, user.email)) {
      if (!user.mfa_enrolled) {
        return res.json({
          mfaEnrollmentRequired: true,
          mfaToken: issueMfaToken(user.id),
          availableMethods: getAvailableMfaMethods(),
          message: 'Multi-factor authentication is required for your account. Choose a sign-in method to continue.',
        });
      }
      let method = user.mfa_method;
      let target = user.email;
      let notice = null;
      if (method === 'authenticator') {
        target = user.email;
      } else if (method === 'sms') {
        target = user.profile_phone || user.email;
        const smsBlockedNoPhone = !user.profile_phone;
        const smsBlockedNoGateway = !isSmsConfigured();
        if (smsBlockedNoPhone || smsBlockedNoGateway) {
          method = 'email';
          target = user.email;
          notice = smsBlockedNoPhone
            ? 'SMS was selected but no phone number is on file, so email was used instead.'
            : 'SMS is not configured on this site, so email was used instead.';
        }
      }
      const delivery = await startMfaChallenge(user.id, method, target);
      return res.json({
        mfaRequired: true,
        mfaToken: issueMfaToken(user.id),
        method,
        maskedTarget: maskMfaTarget(method, target),
        deliveryNotice: (delivery && delivery.notice) || notice,
      });
    }

    const token = generateToken(user);
    setSessionCookie(req, res, token);
    res.json({
      user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role, roles: normalizeRoleSet(Array.isArray(user.roles) && user.roles.length ? user.roles : user.role) },
      token,
      // Advisory: the account was approved with a temporary password. The UI
      // uses this to prompt for a change; it is not a hard gate (see SECURITY.md).
      mustChangePassword: Boolean(user.must_change_password),
    });
  } catch (error) {
    console.error('Login failed', error);
    res.status(500).json({ error: 'Unable to login' });
  }
}

async function get__api_profile(req, res) {
  try {
    const mode = await getMfaMode();
    const result = await pool.query(
      `SELECT u.id, u.email, u.full_name, u.role, u.roles, u.joined_at, u.mfa_method, u.mfa_enrolled,
              p.phone, p.address, p.city, p.state, p.zip,
              p.birthdate, p.occupation, p.organizations, p.sponsor_name,
              p.spouse_name, p.kids_names, p.kids_birthdays,
              p.grandchildren_names, p.grandchildren_birthdays,
              p.guest_name, p.float_riders,
              p.member_float_number, p.spouse_float_number, p.guest_float_number,
              p.kids_float_numbers, p.rider_float_numbers, p.rider_float_names,
              p.company_name, p.company_address, p.company_city, p.company_state,
              p.company_zip, p.secondary_contact_name, p.secondary_contact_email,
              p.secondary_contact_phone,
              p.parade_application,
              COALESCE(p.dues_paid, false)        AS dues_paid,
              COALESCE(p.guest_fee_paid, false)   AS guest_fee_paid,
              COALESCE(p.beads_paid, false)       AS beads_paid,
              COALESCE(p.costume_paid, false)     AS costume_paid,
              COALESCE(p.vendor_fee_paid, false)  AS vendor_fee_paid,
              COALESCE(p.float_captain, false)    AS float_captain
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.id = $1`,
      [req.user.userId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'User not found' });
    const row = result.rows[0];
    // The Float Admin is the source of truth for captaincy: it is recorded as
    // floats.captain_user_id. Surface it as `captain_of` so the profile page
    // can display it read-only (a member cannot self-appoint as captain).
    let captain_of = null;
    const capRes = await pool.query('SELECT id, name, float_number FROM floats WHERE captain_user_id = $1', [req.user.userId]);
    if (capRes.rowCount > 0) captain_of = { id: capRes.rows[0].id, name: capRes.rows[0].name, float_number: capRes.rows[0].float_number };
    // Older rows may have stored these JSON columns as an empty object `{}`
    // rather than an array; normalise so the client can always use .forEach().
    const asArray = (v) => (Array.isArray(v) ? v : []);
    res.json({
      ...row,
      captain_of,
      parade_application: row.parade_application || null,
      roles: normalizeRoleSet(Array.isArray(row.roles) && row.roles.length ? row.roles : row.role),
      mfa_mode: mode,
      mfa_available_methods: getAvailableMfaMethods(),
      mfa_registration_required: registrationRequiresMfa(mode),

      mfa_elevated_forced: mode !== 'off',
      kids_names: asArray(row.kids_names),
      kids_birthdays: asArray(row.kids_birthdays),
      grandchildren_names: asArray(row.grandchildren_names),
      grandchildren_birthdays: asArray(row.grandchildren_birthdays),
      float_riders: asArray(row.float_riders),
      kids_float_numbers: asArray(row.kids_float_numbers),
      rider_float_numbers: asArray(row.rider_float_numbers),
      rider_float_names: asArray(row.rider_float_names),
      float_locked: (await getSiteSetting('float_admin_lock')) === 'true',
    });
  } catch (error) {
    console.error('Failed to fetch profile', error);
    res.status(500).json({ error: 'Unable to fetch profile' });
  }
}

// Compare two rider arrays regardless of key ordering (each rider is
// { name, comment, float_id }); returns true when they describe the same set.
function riderSignature(arr) {
  const list = Array.isArray(arr) ? arr : [];
  return list
    .map((r) => {
      const o = (r && typeof r === 'object') ? r : {};
      return `${o.name || ''}|${o.comment || ''}|${o.float_id ?? ''}`;
    })
    .sort()
    .join('\u0000');
}
function sameRiders(a, b) { return riderSignature(a) === riderSignature(b); }
function arrEqual(a, b) {
  const x = Array.isArray(a) ? a : [];
  const y = Array.isArray(b) ? b : [];
  if (x.length !== y.length) return false;
  return x.map(String).sort().join('\u0000') === y.map(String).sort().join('\u0000');
}

async function put__api_profile_details(req, res) {
  const userId = req.user.userId;
  const phone       = typeof req.body.phone       === 'string' ? req.body.phone.trim().slice(0, 30)    : null;
  const address     = typeof req.body.address     === 'string' ? req.body.address.trim().slice(0, 200)  : null;
  const city        = typeof req.body.city        === 'string' ? req.body.city.trim().slice(0, 100)     : null;
  const state       = typeof req.body.state       === 'string' ? req.body.state.trim().slice(0, 50)     : null;
  const zip         = typeof req.body.zip         === 'string' ? req.body.zip.trim().slice(0, 20)       : null;
  const birthdate   = typeof req.body.birthdate   === 'string' && req.body.birthdate ? req.body.birthdate : null;
  const occupation  = typeof req.body.occupation  === 'string' ? req.body.occupation.trim().slice(0, 150) : null;
  const organizations = typeof req.body.organizations === 'string' ? req.body.organizations.trim().slice(0, 500) : null;
  const sponsor_name  = typeof req.body.sponsor_name  === 'string' ? req.body.sponsor_name.trim().slice(0, 100)  : null;
  const spouse_name   = typeof req.body.spouse_name   === 'string' ? req.body.spouse_name.trim().slice(0, 100)   : null;
  const guest_name    = typeof req.body.guest_name    === 'string' ? req.body.guest_name.trim().slice(0, 100)    : null;
  // Vendor-only company + secondary-contact details (ignored for non-vendor roles).
  const company_name            = typeof req.body.company_name            === 'string' ? req.body.company_name.trim().slice(0, 200) : null;
  const company_address         = typeof req.body.company_address         === 'string' ? req.body.company_address.trim().slice(0, 200) : null;
  const company_city            = typeof req.body.company_city            === 'string' ? req.body.company_city.trim().slice(0, 100) : null;
  const company_state           = typeof req.body.company_state           === 'string' ? req.body.company_state.trim().slice(0, 50) : null;
  const company_zip             = typeof req.body.company_zip             === 'string' ? req.body.company_zip.trim().slice(0, 20) : null;
  const secondary_contact_name  = typeof req.body.secondary_contact_name  === 'string' ? req.body.secondary_contact_name.trim().slice(0, 100) : null;
  const secondary_contact_email = typeof req.body.secondary_contact_email === 'string' ? req.body.secondary_contact_email.trim().slice(0, 200) : null;
  const secondary_contact_phone = typeof req.body.secondary_contact_phone === 'string' ? req.body.secondary_contact_phone.trim().slice(0, 30) : null;
  // Vendor parade-entry application (full object captured by the Join the Parade form).
  // Only stored when the caller supplies a plain object, so unrelated saves
  // never clear it.
  let paradeApplication = null;
  if (req.body.parade_application && typeof req.body.parade_application === 'object' && !Array.isArray(req.body.parade_application)) {
    paradeApplication = req.body.parade_application;
  }
  // The member's chosen MFA method (from the profile form). Accept the values
  // the UI offers; coerce anything unexpected back to the default 'email'.
  const mfa_method = (typeof req.body.mfa_method === 'string' && ['none', 'email', 'sms', 'authenticator'].includes(req.body.mfa_method))
    ? req.body.mfa_method
    : 'email';

  const kidsRaw = req.body.kids_names;
  if (!Array.isArray(kidsRaw)) return res.status(400).json({ error: 'kids_names must be an array' });
  let kids_names = kidsRaw.map((k) => String(k).trim().slice(0, 100)).filter(Boolean);

  const kidsBdRaw = Array.isArray(req.body.kids_birthdays) ? req.body.kids_birthdays : [];
  let kids_birthdays = kidsBdRaw.map((v) => (typeof v === 'string' && v ? v : null));

  const gcNamesRaw = Array.isArray(req.body.grandchildren_names) ? req.body.grandchildren_names : [];
  let grandchildren_names = gcNamesRaw.map((k) => String(k).trim().slice(0, 100)).filter(Boolean);

  const gcBdRaw = Array.isArray(req.body.grandchildren_birthdays) ? req.body.grandchildren_birthdays : [];
  let grandchildren_birthdays = gcBdRaw.map((v) => (typeof v === 'string' && v ? v : null));

  const ridersRaw = req.body.float_riders;
  if (!Array.isArray(ridersRaw)) return res.status(400).json({ error: 'float_riders must be an array' });
  // Each rider is { name, comment, float_id }; tolerate legacy string entries.
  let float_riders = ridersRaw.map((r) => {
    if (r && typeof r === 'object') {
      const name = typeof r.name === 'string' ? r.name.trim().slice(0, 100) : '';
      const comment = typeof r.comment === 'string' ? r.comment.trim().slice(0, 500) : '';
      const rawFid = typeof r.float_id === 'string' ? parseInt(r.float_id, 10) : r.float_id;
      const float_id = Number.isInteger(rawFid) && rawFid > 0 ? rawFid : null;
      if (!name && !comment && !float_id) return null;
      return { name, comment, float_id };
    }
    const name = String(r).trim().slice(0, 100);
    return name ? { name, comment: '', float_id: null } : null;
  }).filter(Boolean);

  // Legacy parallel-array fields are no longer edited; keep them in sync if
  // supplied, otherwise reset to empty.
  let rider_float_names = Array.isArray(req.body.rider_float_names)
    ? req.body.rider_float_names.map((v) => String(v ?? '').trim().slice(0, 100))
    : [];
  let rider_float_numbers = Array.isArray(req.body.rider_float_numbers)
    ? req.body.rider_float_numbers.map((v) => String(v ?? '').trim().slice(0, 20))
    : [];
  let float_captain = Boolean(req.body.float_captain);
  const memberFloatRaw = typeof req.body.member_float_number === 'string' ? req.body.member_float_number.trim() : '';
  
  let member_float_number = memberFloatRaw ? memberFloatRaw.slice(0, 20) : null;
  // Link the member to a float when they supply a float number that matches an
  // existing float. This makes them appear on that float's roster in the admin
  // tool (the float admin lists members by float_id).
  let floatIdForProfile = null;
  if (member_float_number) {
    try {
      const fr = await pool.query('SELECT id FROM floats WHERE float_number = $1 LIMIT 1', [member_float_number]);
      if (fr.rowCount > 0) floatIdForProfile = fr.rows[0].id;
    } catch (_e) { /* leave unlinked if lookup fails */ }
  }

  if (mfa_method === 'sms' && !phone) {
    return res.status(400).json({ error: 'A phone number is required to use SMS for MFA.' });
  }

  // Capture the member's prior MFA settings so we only force an SMS
  // verification when something actually changed: they switched their
  // method TO "sms", or they edited the phone number the code is sent to.
  // Saving unrelated profile fields must not re-prompt on every save.
  let prevMfaMethod = 'email';
  let prevPhone = '';
  try {
    const prevRes = await pool.query(
      'SELECT u.mfa_method, p.phone FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1',
      [userId]
    );
    const prevRow = prevRes.rows[0] || {};
    prevMfaMethod = prevRow.mfa_method || 'email';
    prevPhone = (prevRow.phone || '').toString().trim();
  } catch (_prevErr) {
    // If we can't read the prior values, fail safe to re-prompting (treat as a
    // change) so we never silently skip a security step.
    prevMfaMethod = 'email';
    prevPhone = '';
  }

  // When floats are locked, only the Float Admin may change float assignments.
  // Keep the member's existing float/riders data and ignore incoming changes.
  // Track whether this request actually attempted a float change so we can tell
  // the caller (instead of silently dropping it and returning a misleading 200).
  let floatChangeAttempted = false;
  const floatsLocked = (await getSiteSetting('float_admin_lock')) === 'true';
  if (floatsLocked && !isFloatAdmin(req)) {
    try {
      const cur = await pool.query(
        'SELECT float_riders, rider_float_names, rider_float_numbers, member_float_number, float_id, float_captain FROM user_profiles WHERE user_id = $1',
        [userId]
      );
      const c = cur.rows.length ? cur.rows[0] : {};
      const asArray = (v) => (Array.isArray(v) ? v : []);
      const currentMemberNumber = c.member_float_number != null ? c.member_float_number : null;
      const currentFloatId = c.float_id != null ? c.float_id : null;
      const currentCaptain = Boolean(c.float_captain);
      // Did this request try to change any float-related field?
      if (
        !sameRiders(float_riders, c.float_riders) ||
        !arrEqual(rider_float_names, c.rider_float_names) ||
        !arrEqual(rider_float_numbers, c.rider_float_numbers) ||
        (member_float_number || null) !== currentMemberNumber ||
        (floatIdForProfile ?? null) !== currentFloatId ||
        Boolean(float_captain) !== currentCaptain
      ) {
        floatChangeAttempted = true;
      }
      // Keep the member's existing float/riders data and ignore incoming changes.
      float_riders = asArray(c.float_riders);
      rider_float_names = asArray(c.rider_float_names);
      rider_float_numbers = asArray(c.rider_float_numbers);
      member_float_number = currentMemberNumber;
      floatIdForProfile = currentFloatId;
      float_captain = currentCaptain;
    } catch (_e) { /* keep computed values if lookup fails */ }
  }

  // Guests may only maintain their own personal/contact details. Ignore any
  // family or float-roster fields they submit so they can never appear on a
  // float or in another member's family tree via the API.
  if (req.user.role === 'guest') {
    kids_names = []; kids_birthdays = [];
    grandchildren_names = []; grandchildren_birthdays = [];
    float_riders = []; rider_float_names = []; rider_float_numbers = [];
    float_captain = false; member_float_number = null; floatIdForProfile = null;
  }

  try {
    await pool.query(
      `INSERT INTO user_profiles (
         user_id, phone, address, city, state, zip, birthdate, occupation, organizations,
         sponsor_name, spouse_name, kids_names, kids_birthdays,
         grandchildren_names, grandchildren_birthdays,


         guest_name, float_riders, rider_float_names, rider_float_numbers, float_captain, member_float_number, float_id,
         company_name, company_address, company_city, company_state, company_zip,
         secondary_contact_name, secondary_contact_email, secondary_contact_phone, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17::jsonb,$18::jsonb,$19::jsonb,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         phone=EXCLUDED.phone, address=EXCLUDED.address,
         city=EXCLUDED.city, state=EXCLUDED.state, zip=EXCLUDED.zip,
         birthdate=EXCLUDED.birthdate, occupation=EXCLUDED.occupation,
         organizations=EXCLUDED.organizations, sponsor_name=EXCLUDED.sponsor_name,
         spouse_name=EXCLUDED.spouse_name,
         kids_names=EXCLUDED.kids_names, kids_birthdays=EXCLUDED.kids_birthdays,
         grandchildren_names=EXCLUDED.grandchildren_names,
         grandchildren_birthdays=EXCLUDED.grandchildren_birthdays,
         guest_name=EXCLUDED.guest_name, float_riders=EXCLUDED.float_riders,
         rider_float_names=EXCLUDED.rider_float_names,
         rider_float_numbers=EXCLUDED.rider_float_numbers,
         float_captain=EXCLUDED.float_captain,
         member_float_number=EXCLUDED.member_float_number, float_id=EXCLUDED.float_id,
         company_name=EXCLUDED.company_name, company_address=EXCLUDED.company_address,
         company_city=EXCLUDED.company_city, company_state=EXCLUDED.company_state,
         company_zip=EXCLUDED.company_zip,
         secondary_contact_name=EXCLUDED.secondary_contact_name,
         secondary_contact_email=EXCLUDED.secondary_contact_email,
         secondary_contact_phone=EXCLUDED.secondary_contact_phone,
         updated_at=NOW()`,
      [
        userId, phone||null, address||null, city||null, state||null, zip||null,
        birthdate||null, occupation||null, organizations||null,
        sponsor_name||null, spouse_name||null,
        JSON.stringify(kids_names), JSON.stringify(kids_birthdays),
        JSON.stringify(grandchildren_names), JSON.stringify(grandchildren_birthdays),
        guest_name||null, JSON.stringify(float_riders),
        JSON.stringify(rider_float_names), JSON.stringify(rider_float_numbers), float_captain,
        member_float_number||null, floatIdForProfile,
        company_name||null, company_address||null, company_city||null, company_state||null,
        company_zip||null, secondary_contact_name||null, secondary_contact_email||null,
        secondary_contact_phone||null,
      ]
    );
    // Persist the vendor parade-entry application (stored as JSONB). Kept as a
    // separate statement so the large base-profile upsert above is untouched.
    if (paradeApplication) {
      await pool.query(
        'UPDATE user_profiles SET parade_application = $2::jsonb, updated_at = NOW() WHERE user_id = $1',
        [userId, JSON.stringify(paradeApplication)]
      );
    }

    // For the authenticator app we defer committing mfa_method until the
    // TOTP code is verified (enrollment), so we don't update it here.
    if (mfa_method !== 'authenticator') {
      await pool.query('UPDATE users SET mfa_method = $1 WHERE id = $2', [mfa_method, userId]);
    }

    // Start an MFA challenge only when the member is actually (re)enrolling a
    // method. For SMS that means they switched TO "sms" or changed the phone
    // number; for the authenticator app it means they switched TO it. This
    // keeps re-prompting off for saves of unrelated profile fields.
    const switchedToSms = mfa_method === 'sms' && prevMfaMethod !== 'sms';
    const switchedToAuth = mfa_method === 'authenticator' && prevMfaMethod !== 'authenticator';
    const phoneChanged = (phone || '').trim() !== prevPhone;
    const needSmsChallenge = mfa_method === 'sms' && !!phone && (switchedToSms || phoneChanged);

    let mfaChallenge = null;
    if (mfa_method === 'authenticator' && switchedToAuth) {
      // Begin authenticator enrollment: generate a secret, stash it on the
      // challenge, and return the provisioning details (QR + secret).
      try {
        const u = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
        const secret = randomBase32Secret();
        await startMfaChallenge(userId, 'authenticator', u.rows[0].email, secret);
        const info = await buildAuthenticatorProvisioning(u.rows[0].email, secret);
        mfaChallenge = { ...info, mfaChallengeSent: true, mfaToken: issueMfaToken(userId) };
      } catch (authErr) {
        mfaChallenge = { mfaChallengeSent: false, error: 'Unable to start authenticator setup: ' + (authErr.message || authErr) };
      }
    } else if (needSmsChallenge) {
      try {
        const delivery = await startMfaChallenge(userId, 'sms', phone);
        mfaChallenge = {
          mfaChallengeSent: true,
          mfaToken: issueMfaToken(userId),
          method: 'sms',
          maskedTarget: maskMfaTarget('sms', phone),
          deliveryNotice: (delivery && delivery.notice) || null,
        };
      } catch (smsErr) {
        mfaChallenge = { mfaChallengeSent: false, error: 'SMS could not be sent: ' + (smsErr.message || smsErr) };
      }
    }

    const responseBody = { ok: true, mfaChallenge };
    // When floats are locked and a non-float-admin tried to change float data,
    // be explicit about it rather than returning a misleading success.
    if (floatChangeAttempted) {
      responseBody.floatLocked = true;
      responseBody.floatChangesIgnored = true;
      responseBody.message =
        'Floats are locked by the Float Admin, so your float assignment changes were not saved.';
    }
    res.json(responseBody);
  } catch (error) {
    console.error('Failed to update profile details', error);
    res.status(500).json({ error: 'Unable to update profile details' });
  }
}

async function get__api_members(req, res) {
  try {
    // Only the fields a member directory needs: no email addresses or account
    // statuses are exposed by this endpoint (and it now requires auth).
    const result = await pool.query('SELECT id, full_name, joined_at FROM users WHERE role = $1 ORDER BY joined_at DESC', ['member']);
    res.json(result.rows);
  } catch (error) {
    console.error('Failed to fetch members', error);
    res.status(500).json({ error: 'Unable to fetch members' });
  }
}
async function get__api_mfa_policy(req, res) {
  try {
    const mode = await getMfaMode();
    res.json({
      mfaMode: mode,
      registrationRequiresMfa: registrationRequiresMfa(mode),
      // Public sign-ups always verify the email address, independently of MFA.
      emailVerificationRequired: true,
      elevatedForcedMfa: mode !== 'off',
      availableMethods: getAvailableMfaMethods(),
    });
  } catch (error) {
    console.error('Failed to read MFA policy', error);
    res.status(500).json({ error: 'Unable to read MFA policy' });
  }
}

async function post__api_auth_mfa_send(req, res) {
  const auth = typeof req.body.mfaToken === 'string' ? req.body.mfaToken : '';
  let userId;
  try { userId = verifyMfaToken(auth); } catch { return res.status(401).json({ error: 'Invalid or expired session' }); }
  const method = req.body.method;
  if (!MFA_METHODS.includes(method)) return res.status(400).json({ error: 'Invalid MFA method' });
  try {
    const u = await pool.query('SELECT u.email, p.phone FROM users u LEFT JOIN user_profiles p ON p.user_id = u.id WHERE u.id = $1', [userId]);
    const user = u.rows[0];
    if (method === 'authenticator') {
      // Surface the provisioning details (QR + secret) for the client to scan.
      // Prefer a secret already staged on an in-flight challenge; otherwise fall
      // back to the user's stored secret (re-scanning an already-enrolled app).
      let secret = null;
      const ch = await pool.query(
        'SELECT code FROM mfa_challenges WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
        [userId]
      );
      if (ch.rowCount > 0 && ch.rows[0].code) secret = ch.rows[0].code;
      if (!secret) {
        const ur = await pool.query('SELECT mfa_secret, email FROM users WHERE id = $1', [userId]);
        if (ur.rows[0] && ur.rows[0].mfa_secret) {
          secret = ur.rows[0].mfa_secret;
          await startMfaChallenge(userId, 'authenticator', ur.rows[0].email, secret);
        }
      }
      if (!secret) {
        // First-time enrollment: generate a fresh secret and stage it on the
        // challenge. It is committed to users.mfa_secret only after the TOTP
        // code is verified, so an aborted enrollment leaves the account as-is.
        secret = randomBase32Secret();
        await startMfaChallenge(userId, 'authenticator', user.email, secret);
      }
      const info = await buildAuthenticatorProvisioning(user.email, secret);
      return res.json({ ...info, mfaChallengeSent: true, mfaToken: issueMfaToken(userId) });
    }
    let target;
    if (method === 'sms') {
      // The delivery target comes from the account, never from the request.
      // Trusting req.body.phone let anyone holding the password (or a stolen
      // MFA challenge token) redirect the code to their own handset and
      // silently take over the account's second factor.
      target = user.phone || null;
      if (!target) return res.status(400).json({ error: 'A phone number on your profile is required to use SMS.' });
    } else {
      target = user.email;
    }
    const delivery = await startMfaChallenge(userId, method, target);
    res.json({
      mfaChallengeSent: true,
      mfaToken: issueMfaToken(userId),
      method,
      maskedTarget: maskMfaTarget(method, target),
      deliveryNotice: delivery && delivery.notice,
    });
  } catch (error) {
    console.error('Failed to send MFA code', error);
    res.status(500).json({ error: 'Unable to send MFA code' });
  }
}

async function post__api_auth_mfa_verify(req, res) {
  const auth = typeof req.body.mfaToken === 'string' ? req.body.mfaToken : '';
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
  if (!auth || !code) return res.status(400).json({ error: 'MFA token and code are required' });
  let userId;
  try { userId = verifyMfaToken(auth); } catch { return res.status(401).json({ error: 'Invalid or expired session' }); }
  const client = await pool.connect();
  try {
    const ch = await client.query('SELECT * FROM mfa_challenges WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1', [userId]);
    if (ch.rowCount === 0) return res.status(400).json({ error: 'No MFA challenge is pending. Start over.' });
    const c = ch.rows[0];
    if (new Date(c.expires_at) < new Date()) {
      await client.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
      return res.status(400).json({ error: 'That code has expired. Request a new one.' });
    }
    if (c.attempts >= MFA_MAX_ATTEMPTS) {
      await client.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
      return res.status(429).json({ error: 'Too many attempts. Request a new code.' });
    }
    let verified = false;

    if (c.method === 'authenticator') {
      // TOTP: validate the submitted code against the shared secret
      // (stored in the challenge's `code` column) with a ±1 step window.
      verified = verifyTotp(c.code, code, { window: 1 });
    } else if (c.request_uuid) {
      // SMS delivered via the Plivo Verify API: let Plivo validate the OTP.
      try {
        verified = await verifyPlivoOtp(
          process.env.PLIVO_AUTH_ID,
          process.env.PLIVO_AUTH_TOKEN,
          process.env.PLIVO_VERIFY_APP_ID,
          c.request_uuid,
          code
        );
      } catch (_e) {
        verified = false;
      }
    } else {
      verified = timingSafeEqualText(code, String(c.code || ''));
    }
    if (!verified) {
      await client.query('UPDATE mfa_challenges SET attempts = attempts + 1 WHERE user_id = $1', [userId]);
      return res.status(400).json({ error: 'Invalid code' });
    }
    await client.query('DELETE FROM mfa_challenges WHERE user_id = $1', [userId]);
    // For the authenticator (TOTP) method the shared secret is staged on the
    // challenge (in the `code` column) only until it is verified. Persist it to
    // users.mfa_secret here so future logins can recompute the rolling code —
    // otherwise deleting the challenge would lose the secret and lock the user
    // out of their account. Email/SMS have no secret to store.
    if (c.method === 'authenticator') {
      await client.query(
        'UPDATE users SET mfa_method = $1, mfa_enrolled = TRUE, mfa_secret = $3 WHERE id = $2',
        [c.method, userId, c.code]
      );
    } else {
      await client.query('UPDATE users SET mfa_method = $1, mfa_enrolled = TRUE WHERE id = $2', [c.method, userId]);
    }
    const userRes = await client.query('SELECT id, email, full_name, role, roles, token_version FROM users WHERE id = $1', [userId]);
    const user = userRes.rows[0];
    const token = generateToken(user);
    setSessionCookie(req, res, token);
    res.json({
      user: { id: user.id, email: user.email, full_name: user.full_name, role: user.role, roles: normalizeRoleSet(Array.isArray(user.roles) && user.roles.length ? user.roles : user.role) },
      token,
      mfaEnrolled: true,
    });
  } catch (error) {
    console.error('MFA verification failed', error);
    res.status(500).json({ error: 'Unable to verify MFA code' });
  } finally {
    client.release();
  }
}

async function put__api_profile_mfa(req, res) {
  const userId = req.user.userId;
  const method = req.body.method;
  if (!MFA_METHODS.includes(method)) return res.status(400).json({ error: 'Invalid MFA method' });
  try {
    if (method === 'authenticator') {
      const u = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
      const secret = randomBase32Secret();
      await startMfaChallenge(userId, 'authenticator', u.rows[0].email, secret);
      const info = await buildAuthenticatorProvisioning(u.rows[0].email, secret);
      return res.json({ ...info, mfaChallengeSent: true, mfaToken: issueMfaToken(userId) });
    }
    let phone = null;
    if (method === 'sms') {
      phone = (req.body.phone && String(req.body.phone).trim()) || null;
      if (!phone) return res.status(400).json({ error: 'A phone number is required to use SMS.' });
    }
    if (phone) {
      await pool.query(
        `INSERT INTO user_profiles (user_id, phone, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET phone = EXCLUDED.phone, updated_at = NOW()`,
        [userId, phone]
      );
    }
    const u = await pool.query('SELECT email FROM users WHERE id = $1', [userId]);
    const target = method === 'sms' ? phone : u.rows[0].email;
    const delivery = await startMfaChallenge(userId, method, target);
    res.json({
      mfaChallengeSent: true,
      mfaToken: issueMfaToken(userId),
      method,
      maskedTarget: maskMfaTarget(method, target),
      deliveryNotice: delivery && delivery.notice,
    });
  } catch (error) {
    console.error('Failed to start MFA enrollment', error);
    res.status(500).json({ error: 'Unable to start MFA enrollment' });
  }
}


// -- Self-service change password --
// Lets any authenticated user change their own password. The current password
// is verified before the new one is stored, so a stolen session token cannot be
// used to silently reset the password. Available to every role/profile type
// (member, guest, admin, store_admin, etc.) since it only ever touches the
// caller's own account.
async function put__api_profile_password(req, res) {
  const userId = req.user.userId;
  const currentPassword = typeof req.body.current_password === 'string' ? req.body.current_password : '';
  const newPassword = typeof req.body.new_password === 'string' ? req.body.new_password : '';

  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Current and new password are required' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  // Reject reusing the current password to encourage a distinct new password.
  if (newPassword === currentPassword) {
    return res.status(400).json({ error: 'New password must be different from your current password' });
  }

  try {
    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'User not found' });
    const user = result.rows[0];

    const ok = bcrypt.compareSync(currentPassword, user.password_hash || '');
    if (!ok) return res.status(401).json({ error: 'Current password is incorrect' });

    const salt = bcrypt.genSaltSync(10);
    const hash = bcrypt.hashSync(newPassword, salt);
    // Bump the per-user token version so every previously issued session
    // (including stolen ones) stops working. The fallback keeps password
    // changes functional on a database that has not run the additive migration.
    try {
      await pool.query(
        'UPDATE users SET password_hash = $1, must_change_password = FALSE, token_version = COALESCE(token_version, 0) + 1 WHERE id = $2',
        [hash, userId]
      );
    } catch (updateErr) {
      if (!updateErr || updateErr.code !== '42703') throw updateErr; // undefined_column
      await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, userId]);
    }

    // Issue a replacement token for the *current* session so changing your
    // password does not log you out, while all other sessions are revoked.
    const fresh = await pool.query(
      'SELECT id, email, full_name, role, roles, token_version FROM users WHERE id = $1', [userId]);
    const freshToken = fresh.rowCount ? generateToken(fresh.rows[0]) : null;
    if (freshToken) setSessionCookie(req, res, freshToken);
    res.json({ ok: true, passwordChanged: true, token: freshToken });
  } catch (error) {
    console.error('Failed to change password', error);
    res.status(500).json({ error: 'Unable to change password' });
  }
}

function generateToken(user) {
  const roles = normalizeRoleSet(Array.isArray(user.roles) && user.roles.length ? user.roles : user.role);
  const version = Number.isInteger(user.token_version) ? user.token_version : 0;
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
      role: primaryRole(roles),
      roles,
      token_use: 'access',
      tv: version,
    },
    JWT_SECRET,
    { ...ACCESS_TOKEN_OPTS, jwtid: crypto.randomUUID() }
  );
}

// Server-side logout. The UI may also clear its own copy of the token; bumping
// the token version makes a stolen/cached copy useless even if the client
// forgets to delete it. Best-effort: a legacy DB without the column is fine.
async function post__api_auth_logout(req, res) {
  const userId = req.user && req.user.userId;
  if (Number.isInteger(userId)) {
    try {
      await pool.query('UPDATE users SET token_version = COALESCE(token_version, 0) + 1 WHERE id = $1', [userId]);
    } catch (err) {
      if (!err || err.code !== '42703') console.error('Failed to revoke session', err);
    }
  }
  clearSessionCookie(req, res);
  res.json({ ok: true });
}

module.exports = { generateToken, get__api_mfa_policy, get__api_members, get__api_profile, post__api_auth_login, post__api_auth_logout, post__api_auth_mfa_send, post__api_auth_mfa_verify, post__api_auth_register, post__api_auth_register_request_code, post__api_auth_register_verify_code, put__api_profile_details, put__api_profile_mfa, put__api_profile_password };
