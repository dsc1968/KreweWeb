// Email/SMTP transport + verification mail helpers (copied verbatim from server.js).
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const {
  SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_REPLY_TO,
  REGISTRATION_CODE_TTL_MINUTES,
} = require('../config/db');

const smtpTransport = SMTP_HOST && SMTP_PORT && SMTP_FROM
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: SMTP_USER || SMTP_PASS ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
      // Fail fast instead of hanging for ~60s when the SMTP server is
      // unreachable or slow.
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    })
  : null;
function normalizeEmailAddress(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidEmailAddress(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function generateVerificationCode() {
  // Cryptographically secure: Math.random() is predictable enough to make a
  // 6-digit email/SMS OTP brute-forceable in practice.
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// Constant-time equality for secrets (OTP codes, tokens). Buffers must be the
// same length, so hash both sides first: the comparison time then depends on
// neither the content nor the length of the user-supplied value.
function timingSafeEqualText(a, b) {
  const left = crypto.createHash('sha256').update(String(a == null ? '' : a)).digest();
  const right = crypto.createHash('sha256').update(String(b == null ? '' : b)).digest();
  return crypto.timingSafeEqual(left, right);
}

// Development-only escape hatch for reading OTPs from the server log. Production
// never logs a code; set ALLOW_DEV_OTP_LOG=false to disable it in development.
function devOtpLoggingAllowed() {
  return process.env.NODE_ENV !== 'production' && process.env.ALLOW_DEV_OTP_LOG !== 'false';
}

function maskVerificationTarget(target) {
  const [localPart = '', domain = ''] = target.split('@');
  const maskedLocal = localPart.length <= 2 ? `${localPart.charAt(0) || ''}*` : `${localPart.slice(0, 2)}***`;
  return domain ? `${maskedLocal}@${domain}` : 'your email';
}

async function sendVerificationMail({ to, subject, text, html }) {
  if (!smtpTransport) {
    const error = new Error('Email delivery is not configured. Set SMTP_HOST, SMTP_PORT, and SMTP_FROM.');
    error.statusCode = 503;
    throw error;
  }

  await smtpTransport.sendMail({
    from: SMTP_FROM,
    to,
    subject,
    text,
    html,
    replyTo: SMTP_REPLY_TO || undefined,
  });
}

async function dispatchVerificationCode(target, code) {
  const emailSubject = 'Your Krewe Mystique verification code';
  const emailText = [
    'Your verification code is below.',
    '',
    `Code: ${code}`,
    '',
    `This code expires in ${REGISTRATION_CODE_TTL_MINUTES} minutes.`,
    'If you did not request this code, you can ignore this message.',
  ].join('\n');
  const emailHtml = `
    <div style="font-family: Arial, sans-serif; color: #111827; line-height: 1.6;">
      <h2 style="margin-bottom: 0.5rem;">Krewe Mystique verification</h2>
      <p>Your verification code is:</p>
      <p style="font-size: 2rem; font-weight: 700; letter-spacing: 0.2rem; margin: 1rem 0;">${code}</p>
      <p>This code expires in ${REGISTRATION_CODE_TTL_MINUTES} minutes.</p>
      <p>If you did not request this code, you can ignore this message.</p>
    </div>
  `;

  // Send a real email whenever an SMTP transport is configured, regardless of
  // NODE_ENV. Checking NODE_ENV first here meant verification emails were
  // silently never sent unless the server ran as NODE_ENV=production, even when
  // SMTP was fully configured. Only when SMTP is unavailable do we fall back to
  // a logged dev code (development) or a hard error (production) — this keeps
  // registration working when the SMTP server is genuinely unreachable.
  if (smtpTransport) {
    await sendVerificationMail({
      to: target,
      subject: emailSubject,
      text: emailText,
      html: emailHtml,
    });
    return;
  }

  if (devOtpLoggingAllowed()) {
    console.info(`[registration-verification] email code for ${maskVerificationTarget(target)}: ${code}`);
    return;
  }

  const error = new Error('Email verification is not configured. Set SMTP_HOST, SMTP_PORT, and SMTP_FROM.');
  error.statusCode = 503;
  throw error;
}


// Normalise a phone number to E.164 so carrier/SMS gateways (Textedly, Twilio,
// etc.) can route it. Strips formatting, keeps an existing '+', and assumes
// US/Canada (+1) when a 10-digit local number is supplied.
function normalizePhoneToE164(raw) {
  if (!raw) return raw;
  const withPlus = String(raw).trim();
  if (withPlus.startsWith('+')) {
    return '+' + withPlus.replace(/\D/g, '');
  }
  const digits = withPlus.replace(/\D/g, '');
  if (digits.length === 10) return '+1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return '+' + digits;
  return '+' + digits;
}

// Sends an MFA sign-in code. Email is fully implemented; SMS is sent through
// Plivo when PLIVO_AUTH_ID / PLIVO_AUTH_TOKEN / PLIVO_SOURCE_NUMBER are set
// (configured in Admin → Site Configuration → SMS Gateway / Plivo). Falls back to a
// development log of the code when Plivo is not configured.
async function dispatchMfaCode(method, target, code) {
  if (method === 'sms') {
    const phoneNumber = normalizePhoneToE164(target);
    const plivoAuthId = process.env.PLIVO_AUTH_ID;
    const plivoAuthToken = process.env.PLIVO_AUTH_TOKEN;
    const plivoSource = process.env.PLIVO_SOURCE_NUMBER;
    const plivoAppId = process.env.PLIVO_VERIFY_APP_ID;
    const masked = String(phoneNumber || '').replace(/\D/g, '').slice(-4).padStart(4, '*');

    // Prefer the simple Plivo Messaging API when a source number is configured.
    // It is the most reliable method and what MFA used before the Verify-API
    // switch. We generate and return the code so the caller can persist it for
    // verification.
    if (plivoAuthId && plivoAuthToken && plivoSource) {
      try {
        const smsCode = typeof code === 'string' && code ? code : generateVerificationCode();
        // Call the small Plivo REST surface directly. The plivo SDK dragged in
        // `axios`/`request` and a large dependency tree for one POST; native
        // fetch is available on Node 18+ and keeps the audit surface tiny.
        const basic = Buffer.from(`${plivoAuthId}:${plivoAuthToken}`).toString('base64');
        const resp = await fetch(`https://api.plivo.com/v1/Account/${encodeURIComponent(plivoAuthId)}/Message/`, {
          method: 'POST',
          headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            src: plivoSource,
            dst: phoneNumber,
            text: `Your Krewe Mystique login code is ${smsCode}. It expires in ${REGISTRATION_CODE_TTL_MINUTES} minutes.`,
          }),
          signal: AbortSignal.timeout(10000),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || (data && data.error)) {
          throw new Error((data && (data.error || data.message)) || `Messaging API HTTP ${resp.status}`);
        }
        console.log(`[mfa] Plivo SMS sent -> ${masked}`);
        return { delivered: true, method: 'sms', code: smsCode };
      } catch (err) {
        const detail = (err && (err.message || err.toString())) || 'unknown error';
        if (process.env.NODE_ENV === 'production') {
          const error = new Error('SMS delivery failed: ' + detail);
          error.statusCode = 502;
          throw error;
        }
        console.warn(`[mfa] Plivo Messaging error (${detail}); using development fallback for ${masked}`);
      }
    }

    // Fall back to the Plivo Verify API (app-based OTP) when only a Verify App is
    // configured. Plivo generates/holds the code; we store the request_uuid.
    if (plivoAuthId && plivoAuthToken && plivoAppId) {
      try {
        const basic = Buffer.from(`${plivoAuthId}:${plivoAuthToken}`).toString('base64');
        const resp = await fetch(`https://api.plivo.com/v1/Account/${plivoAuthId}/Verify/Session/`, {
          method: 'POST',
          headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ recipient: phoneNumber, app_uuid: plivoAppId, channel: 'sms', brand_name: 'Krewe Mystique' }),
          signal: AbortSignal.timeout(10000),
        });
        const data = await resp.json().catch(() => ({}));
        const requestUuid = data && data.session_uuid;
        if (!resp.ok || !requestUuid) {
          throw new Error((data && (data.error || data.message)) || `Verify API HTTP ${resp.status}`);
        }
        console.log(`[mfa] Plivo Verify SMS sent -> ${masked} (session ${requestUuid})`);
        return { delivered: true, method: 'sms', requestUuid };
      } catch (err) {
        const detail = (err && (err.message || err.toString())) || 'unknown error';
        if (process.env.NODE_ENV === 'production') {
          const error = new Error('SMS delivery failed: ' + detail);
          error.statusCode = 502;
          throw error;
        }
        console.warn(`[mfa] Plivo Verify error (${detail}); using development fallback for ${masked}`);
      }
    }

    // Neither Plivo method is configured -> development fallback (log the code).
    if (process.env.NODE_ENV === 'production') {
      const error = new Error('SMS delivery is not configured. Set PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN and PLIVO_SOURCE_NUMBER (Messaging) or PLIVO_VERIFY_APP_ID (Verify) in Admin → Site Configuration → SMS Gateway (Plivo), then restart the server.');
      error.statusCode = 503;
      throw error;
    }
    const fallbackCode = typeof code === 'string' && code ? code : generateVerificationCode();
    if (devOtpLoggingAllowed()) {
      console.warn(`[mfa] SMS not configured; dev fallback code for ${masked}: ${fallbackCode}`);
    }
    return {
      delivered: false,
      method: 'sms',
      notice: devOtpLoggingAllowed()
        ? 'SMS delivery is not yet configured. The code is shown in the server log (development mode).'
        : 'SMS delivery is not configured.',
      devCode: devOtpLoggingAllowed() ? fallbackCode : undefined,
    };
  }


  const emailSubject = 'Your Krewe Mystique login code';
  const emailText = [
    'Your login verification code is below.',
    '',
    `Code: ${code}`,
    '',
    `This code expires in ${REGISTRATION_CODE_TTL_MINUTES} minutes.`,
    'If you did not request this code, you can ignore this message.',
  ].join('\n');
  const emailHtml = `
    <div style="font-family: Arial, sans-serif; color: #111827; line-height: 1.6;">
      <h2 style="margin-bottom: 0.5rem;">Krewe Mystique verification</h2>
      <p>Your login verification code is:</p>
      <p style="font-size: 2rem; font-weight: 700; letter-spacing: 0.2rem; margin: 1rem 0;">${code}</p>
      <p>This code expires in ${REGISTRATION_CODE_TTL_MINUTES} minutes.</p>
      <p>If you did not request this code, you can ignore this message.</p>
    </div>
  `;

  // Send a real email whenever an SMTP transport is configured, regardless of
  // NODE_ENV. Checking NODE_ENV first here meant MFA emails were silently
  // never sent unless the server ran as NODE_ENV=production — even when SMTP
  // was fully configured — which is the "no email is being sent" symptom. Only
  // when SMTP is unavailable do we fall back to a logged dev code (development)
  // or a hard error (production).
  if (smtpTransport) {
    await sendVerificationMail({ to: target, subject: emailSubject, text: emailText, html: emailHtml });
    return { delivered: true, method: 'email' };
  }

  if (devOtpLoggingAllowed()) {
    console.info(`[mfa] email code for ${maskVerificationTarget(target)}: ${code}`);
    return { delivered: false, method: 'email', devCode: code };
  }

  const error = new Error('Email delivery is not configured. Set SMTP_HOST, SMTP_PORT, and SMTP_FROM.');
  error.statusCode = 503;
  throw error;
}

// Validates an OTP via the Plivo Verify API using the stored request_uuid.
// Returns true only when Plivo reports the OTP as valid.
async function verifyPlivoOtp(authId, authToken, appId, requestUuid, otp) {
  if (!authId || !authToken || !appId || !requestUuid) return false;
  try {
    const basic = Buffer.from(`${authId}:${authToken}`).toString('base64');
    const resp = await fetch(`https://api.plivo.com/v1/Account/${authId}/Verify/Session/${requestUuid}/`, {
      method: 'POST',
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ otp: String(otp) }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json().catch(() => ({}));
    // A 2xx response with no error payload means Plivo accepted the OTP
    // ("session validated successfully.").
    if (resp.ok && !(data && data.error)) return true;
    return false;
  } catch (_e) {
    return false;
  }
}

// True when the SMS gateway is actually able to send a code. This mirrors the
// condition dispatchMfaCode() uses to decide whether it can deliver an SMS:
// either the Plivo Messaging API (auth id + token + source number) OR the
// Plivo Verify API (auth id + token + verify app id) must be configured.
// It is the authoritative "is SMS available?" check used to hide the SMS MFA
// option from users when the gateway is not set up.
function isSmsConfigured() {
  const authId = process.env.PLIVO_AUTH_ID;
  const authToken = process.env.PLIVO_AUTH_TOKEN;
  const source = process.env.PLIVO_SOURCE_NUMBER;
  const verifyApp = process.env.PLIVO_VERIFY_APP_ID;
  return Boolean(authId && authToken && (source || verifyApp));
}


module.exports = {
  smtpTransport,
  normalizeEmailAddress,
  isValidEmailAddress,
  generateVerificationCode,
  maskVerificationTarget,
  sendVerificationMail,
  dispatchVerificationCode,
  dispatchMfaCode, verifyPlivoOtp, isSmsConfigured, timingSafeEqualText,
};

