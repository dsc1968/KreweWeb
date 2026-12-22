const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { pool, JWT_SECRET, REGISTRATION_CODE_TTL_MINUTES, SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM, SMTP_REPLY_TO, CONTACT_RECIPIENT, JOIN_REQUEST_RECIPIENTS, APPROVAL_EMAIL_SUBJECT, APPROVAL_EMAIL_BODY, DENIAL_EMAIL_SUBJECT, DENIAL_EMAIL_BODY } = require('../config/db');
const { ADMIN_EDIT_EXCLUDED_PAGES, HEX_COLOR_PATTERN, LENGTH_VALUE_PATTERN, BORDER_STYLE_VALUES, normalizePagePath, isAdminEditablePagePath, validateEditablePagePath, normalizeHexColor, normalizeLengthValue, normalizeBorderStyle, normalizePositionMode, normalizeCoordinate, normalizeOpacityValue, isAdmin, isShopManager, primaryRole, normalizeRoleSet, canEditPageContent, canManagePictureCatalogs } = require('../utils/validation');
const { smtpTransport, normalizeEmailAddress, isValidEmailAddress, generateVerificationCode, maskVerificationTarget, sendVerificationMail, dispatchVerificationCode } = require('../utils/email');
const { appDir, fileBackupsDir, imagesDir, listImagesInDirectory, resolveEditableFilePath, storage, upload } = require('../utils/files');
const { ashWednesdayDate, ashWednesdayISO, checkAndRunSeasonReset, currentSeasonYear, easterDate, parseSeasonEndConfig, performSeasonReset, resolveSeasonEndDate, seasonEndISO } = require('../utils/season');
const { ENV_CONFIG_ALLOWLIST, envFilePath, parseEnvFile, serializeEnvFile } = require('../utils/envConfig');
const { appDir: _bAppDir, BACKUP_CONFIG_KEYS, backupIdSafe, collectBackupAppFiles, DB_TABLES_INSERT_ORDER, execFileAsync, extractZip, fileBackupsDir: _bFb, isSafeColumnName, isSafeRclonePath, listLocalBackupsFromDir, listRcloneBackupManifests, listS3BackupManifests, makeS3Client, rcloneDeleteFile, rcloneDownloadFile, rcloneListFiles, rcloneRun, rcloneUploadFile, readBackupConfig, removeDir, zipDirectory } = require('../utils/backup');

// Replace {{placeholder}} tokens in a template string with provided values.
function renderTemplate(template, vars) {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match
  );
}

// Parse the configured join-request recipient list into a clean array of
// addresses. Used to CC a copy of approval/denial emails to the registrars.
function joinRequestRecipients() {
  if (!JOIN_REQUEST_RECIPIENTS) return [];
  return JOIN_REQUEST_RECIPIENTS.split(',').map((s) => s.trim()).filter(Boolean);
}

// Default email copy (used when the admin has not configured a custom template).
const DEFAULT_APPROVAL_SUBJECT = 'Krewe Registration Approved';
const DEFAULT_APPROVAL_BODY = `Your Krewe registration has been approved!

Email: {{email}}
Temporary Password: {{temp_password}}

Please log in and change your password immediately.`;

const DEFAULT_DENIAL_SUBJECT = 'Krewe Registration Denied';
const DEFAULT_DENIAL_BODY = `Thank you for your interest in joining Krewe Mystique.

Unfortunately, your registration request has been denied at this time. If you believe this is an error, please contact the krewe leadership.`;

async function get__api_calendar_events(req, res) {
  const pagePath = normalizePagePath(req.query.page);

  try {
    const result = await pool.query(
      `SELECT page_path, day_of_month, title, is_deleted, updated_at
       FROM calendar_events
       WHERE page_path = $1
       ORDER BY day_of_month ASC`,
      [pagePath]
    );
    res.json({ pagePath, items: result.rows });
  } catch (error) {
    console.error('Failed to fetch calendar events', error);
    res.status(500).json({ error: 'Unable to fetch calendar events' });
  }
}

async function post__api_admin_upload_image(req, res) {
  if (!canManagePictureCatalogs(req)) return res.status(403).json({ error: 'Forbidden' });
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  // return path relative to static root
  const rel = '/assets/images/' + path.basename(req.file.filename);
  res.json({ path: rel });
}

async function get__api_admin_images(req, res) {
  if (!canManagePictureCatalogs(req)) return res.status(403).json({ error: 'Forbidden' });

  try {
    const images = listImagesInDirectory(imagesDir).sort((left, right) => left.localeCompare(right));
    res.json({ items: images });
  } catch (error) {
    console.error('Failed to list images', error);
    res.status(500).json({ error: 'Unable to list images' });
  }
}

async function put__api_admin_calendar_events(req, res) {
  if (!canEditPageContent(req)) return res.status(403).json({ error: 'Forbidden' });

  const pagePath = normalizePagePath(req.body.pagePath);
  if (!validateEditablePagePath(res, pagePath)) return;
  const dayOfMonth = Number.parseInt(req.body.dayOfMonth, 10);
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';

  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    return res.status(400).json({ error: 'Valid day of month is required' });
  }

  if (!title) {
    return res.status(400).json({ error: 'Event title is required' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO calendar_events (page_path, day_of_month, title, is_deleted, updated_at, updated_by)
       VALUES ($1, $2, $3, FALSE, NOW(), $4)
       ON CONFLICT (page_path, day_of_month)
       DO UPDATE SET
         title = EXCLUDED.title,
         is_deleted = FALSE,
         updated_at = NOW(),
         updated_by = EXCLUDED.updated_by
       RETURNING page_path, day_of_month, title, is_deleted, updated_at`,
      [pagePath, dayOfMonth, title, req.user.userId]
    );

    res.json({ item: result.rows[0] });
  } catch (error) {
    console.error('Failed to save calendar event', error);
    res.status(500).json({ error: 'Unable to save calendar event' });
  }
}

async function delete__api_admin_calendar_events(req, res) {
  if (!canEditPageContent(req)) return res.status(403).json({ error: 'Forbidden' });

  const pagePath = normalizePagePath(req.body.pagePath);
  if (!validateEditablePagePath(res, pagePath)) return;
  const dayOfMonth = Number.parseInt(req.body.dayOfMonth, 10);

  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
    return res.status(400).json({ error: 'Valid day of month is required' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO calendar_events (page_path, day_of_month, title, is_deleted, updated_at, updated_by)
       VALUES ($1, $2, NULL, TRUE, NOW(), $3)
       ON CONFLICT (page_path, day_of_month)
       DO UPDATE SET
         title = NULL,
         is_deleted = TRUE,
         updated_at = NOW(),
         updated_by = EXCLUDED.updated_by
       RETURNING page_path, day_of_month, title, is_deleted, updated_at`,
      [pagePath, dayOfMonth, req.user.userId]
    );

    res.json({ item: result.rows[0], deleted: true });
  } catch (error) {
    console.error('Failed to delete calendar event', error);
    res.status(500).json({ error: 'Unable to delete calendar event' });
  }
}
async function post__api_join_request(req, res) {
  const { full_name, email, phone, birthdate, occupation, sponsor_name, address, city, state, zip,
          company_name, company_address, company_city, company_state, company_zip,
          secondary_contact_name, secondary_contact_email, secondary_contact_phone,
          is_vendor } = req.body || {};

  // Coerce each client-supplied field once. A JSON body such as
  // {"phone": 5555555555} used to throw "phone.trim is not a function" inside
  // an unauthenticated handler; on Node >= 15 that unhandled rejection could
  // terminate the whole process.
  const text = (value) => (value == null || value === '' ? null
    : (typeof value === 'string' ? value : String(value)));

  // Validate required fields
  if (!full_name || !email) {
    return res.status(400).json({ error: 'Full name and email are required' });
  }

  if (!isValidEmailAddress(email)) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }

  // Normalize email
  const normEmail = normalizeEmailAddress(email);
  // Normalize phone: treat numeric/non-string values and empty strings as null.
  const rawPhone = text(phone);
  const normPhone = rawPhone ? rawPhone.trim() || null : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Check if email already exists
    const existingUser = await client.query('SELECT id, role, roles FROM users WHERE email = $1', [normEmail]);
    if (existingUser.rowCount > 0) {
      const u = existingUser.rows[0];
      const existingRoles = normalizeRoleSet(Array.isArray(u.roles) && u.roles.length ? u.roles : u.role);
      // A vendor applying to join the krewe keeps the same profile but gains the
      // member role (true dual member+vendor). Everyone else reusing an email is
      // a genuine conflict.
      if (existingRoles.includes('vendor') && !existingRoles.includes('member')) {
        const mergedRoles = normalizeRoleSet([...existingRoles, 'member']);
        await client.query('UPDATE users SET roles = $1::jsonb, role = $2 WHERE id = $3', [JSON.stringify(mergedRoles), primaryRole(mergedRoles), u.id]);
        await client.query(
          `UPDATE user_profiles
              SET phone = COALESCE(NULLIF($1, ''), phone), address = COALESCE(NULLIF($2, ''), address),
                  city = COALESCE(NULLIF($3, ''), city), state = COALESCE(NULLIF($4, ''), state),
                  zip = COALESCE(NULLIF($5, ''), zip)
            WHERE user_id = $6`,
          [rawPhone || '', text(address) || '', text(city) || '', text(state) || '', text(zip) || '', u.id]
        );
        await client.query('COMMIT');
        try {
          const recipients = JOIN_REQUEST_RECIPIENTS
            ? JOIN_REQUEST_RECIPIENTS.split(',').map((s) => s.trim()).filter(Boolean)
            : (CONTACT_RECIPIENT ? [CONTACT_RECIPIENT] : []);
          if (recipients.length) {
            await smtpTransport.sendMail({
              from: SMTP_FROM,
              to: recipients.join(', '),
              subject: 'Vendor Requesting Krewe Membership',
              text: `A vendor has requested krewe membership.\n\nEmail: ${normEmail}\nFull Name: ${full_name}\nPhone: ${normPhone || 'Not provided'}`
            });
          }
          try {
            await smtpTransport.sendMail({
              from: SMTP_FROM,
              to: normEmail,
              subject: 'Krewe Membership Request Received',
              text: `Thank you for requesting krewe membership, ${full_name}. We have received your request and will review it and contact you via email.`
            });
          } catch (uErr) { console.error('Failed to send vendor membership confirmation:', uErr); }
        } catch (emailErr) { console.error('Failed to send vendor membership notification:', emailErr); }
        return res.json({ message: 'Your membership request has been received. We will review it and contact you via email.' });
      }
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Email already in use' });
    }

    // Check pending registration email duplicate (optional, we will delete anyway)
    // Check phone duplicate if provided
    if (normPhone) {
      const existingPhone = await client.query('SELECT 1 FROM user_profiles WHERE phone = $1', [normPhone]);
      if (existingPhone.rowCount > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Phone number already in use' });
      }
      // Check pending registration phone duplicate
      const pendingPhone = await client.query('SELECT 1 FROM pending_registrations WHERE phone = $1', [normPhone]);
      if (pendingPhone.rowCount > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Phone number already in use' });
      }
    }
    // Clean up any pending registration for this email
    await client.query('DELETE FROM pending_registrations WHERE email = $1', [normEmail]);

    const requestedRole = is_vendor ? 'vendor' : 'member';
    // Insert disabled user with empty password hash (login blocked by role)
    const userResult = await client.query(
      `INSERT INTO users (email, full_name, role, roles, password_hash)
       VALUES ($1, $2, 'disabled', to_jsonb(ARRAY[$3]::text[]), '')
       RETURNING id, email, full_name`,
      [normEmail, text(full_name), requestedRole]
    );
    const user = userResult.rows[0];

    // Insert basic profile (optional fields)
    await client.query(
      `INSERT INTO user_profiles (



         user_id, phone, address, city, state, zip, birthdate, occupation, sponsor_name,
         company_name, company_address, company_city, company_state, company_zip,
         secondary_contact_name, secondary_contact_email, secondary_contact_phone
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [user.id, normPhone, text(address), text(city), text(state), text(zip), text(birthdate), text(occupation), text(sponsor_name),
       text(company_name), text(company_address), text(company_city), text(company_state), text(company_zip),
       text(secondary_contact_name), text(secondary_contact_email), text(secondary_contact_phone)]
    );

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

            Email: ${normEmail}
            Full Name: ${full_name}
            Phone: ${normPhone || 'Not provided'}
            Date of Birth: ${birthdate || 'Not provided'}
            Occupation: ${occupation || 'Not provided'}
            Sponsor Name: ${sponsor_name || 'Not provided'}
            Address: ${address || 'Not provided'}
            City: ${city || 'Not provided'}
            State: ${state || 'Not provided'}
            Zip: ${zip || 'Not provided'}

            ${is_vendor ? `Account Type: Vendor (company)
            Company: ${company_name || 'Not provided'}
            Company Address: ${[company_address, company_city, company_state, company_zip].filter(Boolean).join(', ') || 'Not provided'}
            Secondary Contact: ${secondary_contact_name || 'Not provided'}${secondary_contact_email ? ' (' + secondary_contact_email + ')' : ''}
            ` : `Account Type: Member
            `}          `;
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

    // Optionally notify user that request received and pending approval
    try {
      const userEmailBody = `
        Thank you for your interest in joining Krewe Mystique.

        We have received your request and it is pending approval. An administrator will review your application and contact you via email.

        Please do not reply to this automated message.
      `;
      await smtpTransport.sendMail({
        from: SMTP_FROM,
        to: normEmail,
        subject: 'Krewe Join Request Received',
        text: userEmailBody.trim()
      });
    } catch (userEmailError) {
      console.error('Failed to send user confirmation email:', userEmailError);
    }

    res.json({ message: 'Join request submitted successfully', userId: user.id });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to process join request:', error);
    res.status(500).json({ error: 'Unable to submit join request' });
  } finally {
    client.release();
  }
}
async function get__api_pending_users(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });

  try {
    const result = await pool.query(
      `SELECT u.id, u.email, u.full_name, u.joined_at, u.roles, p.phone,
               p.company_name, p.company_address, p.company_city, p.company_state, p.company_zip,
               p.secondary_contact_name, p.secondary_contact_email, p.secondary_contact_phone
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
       WHERE u.role = $1
         -- Only show NEW registrations (join requests), not accounts that were
         -- disabled after being active. applyDisabledState() populates
         -- roles_before_disable only when an existing member is turned off, so
         -- pending registrations always have it NULL.
         AND u.roles_before_disable IS NULL
       ORDER BY u.joined_at DESC`,
      ['disabled']
    );
    res.json({ items: result.rows });
  } catch (error) {
    console.error('Failed to fetch pending users', error);
    res.status(500).json({ error: 'Unable to fetch pending users' });
  }
}

async function post__api_approve_user(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch user info
    const userResult = await client.query(
      `SELECT u.id, u.email, u.full_name, u.roles
       FROM users u
       WHERE u.id = $1`,
      [userId]
    );
    if (userResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }
    const user = userResult.rows[0];
    // Generate a strong temporary password. The old 4-byte (32-bit) hex value
    // was brute-forceable, and it was emailed in cleartext with no rotation.
    const tempPassword = crypto.randomBytes(24).toString('base64url');
    const hash = bcrypt.hashSync(tempPassword, 12);

    // Restore the role the registrant requested (e.g. member or vendor) instead
    // of always forcing 'member'. The role was stored at join-request time.
    const approvalRole = primaryRole(normalizeRoleSet(Array.isArray(user.roles) ? user.roles : (user.role ? [user.role] : []))) || 'member';
    const approvalRoles = normalizeRoleSet(Array.isArray(user.roles) ? user.roles : [approvalRole]);
    await client.query(
      `UPDATE users SET role = $1, roles = $4, roles_before_disable = NULL, password_hash = $2 WHERE id = $3`,
      [approvalRole, hash, userId, JSON.stringify(approvalRoles)]
    );

    // Optionally, we could also clear any pending registration flags, but not needed.

    await client.query('COMMIT');

    // Force the user to rotate the emailed temporary password, and revoke any
    // session issued before the account was approved. Additive columns — on a
    // database that has not run the migration yet, approval still succeeds.
    try {
      await pool.query(
        'UPDATE users SET must_change_password = TRUE, token_version = COALESCE(token_version, 0) + 1 WHERE id = $1',
        [userId]
      );
    } catch (flagErr) {
      if (!flagErr || flagErr.code !== '42703') console.error('Failed to flag temporary password for rotation', flagErr);
    }

    // Notify user of approval and temporary password (configurable template)
    try {
      const subject = (APPROVAL_EMAIL_SUBJECT && APPROVAL_EMAIL_SUBJECT.trim())
        ? APPROVAL_EMAIL_SUBJECT.trim()
        : DEFAULT_APPROVAL_SUBJECT;
      const bodyTemplate = (APPROVAL_EMAIL_BODY && APPROVAL_EMAIL_BODY.trim())
        ? APPROVAL_EMAIL_BODY
        : DEFAULT_APPROVAL_BODY;
      const emailBody = renderTemplate(bodyTemplate, {
        full_name: user.full_name || '',
        email: user.email,
        temp_password: tempPassword,
      });
      const approvalMail = {
        from: SMTP_FROM,
        to: user.email,
        subject,
        text: emailBody.trim()
      };
      // Cc the registrant as well so the notice is guaranteed to reach them even
      // if the mail infrastructure only honors Cc recipients. Registrars still
      // receive their copy via Cc.
      const ccRecipients = Array.from(new Set([user.email, ...joinRequestRecipients()])).filter(Boolean);
      if (ccRecipients.length) approvalMail.cc = ccRecipients;
      await smtpTransport.sendMail(approvalMail);
    } catch (emailError) {
      console.error('Failed to send approval email to user:', emailError);
      // Still consider approval successful
    }

    res.json({ message: 'User approved and notified.' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to approve user:', error);
    res.status(500).json({ error: 'Unable to approve user' });
  } finally {
    client.release();
  }
}

async function post__api_deny_user(req, res) {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Forbidden' });
  const userId = Number.parseInt(req.params.id, 10);
  if (!Number.isInteger(userId) || userId <= 0) {
    return res.status(400).json({ error: 'Invalid user ID' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Fetch user to get email for logging
    const userResult = await client.query(
      `SELECT u.email, u.full_name
       FROM users u
       WHERE u.id = $1`,
      [userId]
    );
    if (userResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'User not found' });
    }
    const user = userResult.rows[0];

    // Delete user and associated profile
    await client.query('DELETE FROM user_profiles WHERE user_id = $1', [userId]);
    await client.query('DELETE FROM users WHERE id = $1', [userId]);
    // Also remove the pending registration row (mirrors the approve flow) so the
    // email/phone can be re-used if the person later re-registers.
    await client.query('DELETE FROM pending_registrations WHERE email = $1', [user.email]);

    await client.query('COMMIT');

    // Notify the user that their registration was denied (configurable template)
    try {
      const subject = (DENIAL_EMAIL_SUBJECT && DENIAL_EMAIL_SUBJECT.trim())
        ? DENIAL_EMAIL_SUBJECT.trim()
        : DEFAULT_DENIAL_SUBJECT;
      const bodyTemplate = (DENIAL_EMAIL_BODY && DENIAL_EMAIL_BODY.trim())
        ? DENIAL_EMAIL_BODY
        : DEFAULT_DENIAL_BODY;
      const emailBody = renderTemplate(bodyTemplate, {
        full_name: user.full_name || '',
        email: user.email,
      });
      const denialMail = {
        from: SMTP_FROM,
        to: user.email,
        subject,
        text: emailBody.trim()
      };
      // Cc the registrant as well so the notice is guaranteed to reach them even
      // if the mail infrastructure only honors Cc recipients. Registrars still
      // receive their copy via Cc.
      const ccRecipients = Array.from(new Set([user.email, ...joinRequestRecipients()])).filter(Boolean);
      if (ccRecipients.length) denialMail.cc = ccRecipients;
      await smtpTransport.sendMail(denialMail);
    } catch (emailError) {
      console.error('Failed to send denial email to user:', emailError);
      // Account was already removed; email failure is non-fatal
    }

    res.json({ message: 'User denied and removed.' });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Failed to deny user:', error);
    res.status(500).json({ error: 'Unable to deny user' });
  } finally {
    client.release();
  }
}

async function post__api_parade_application(req, res) {
  const data = req.body || {};
  const contact_person = (data.contact_person || '').toString().trim();
  const email = (data.email || '').toString().trim();
  const agree = data.agree;

  if (!contact_person || !email) {
    return res.status(400).json({ error: 'Contact person and email are required' });
  }
  if (!isValidEmailAddress(email)) {
    return res.status(400).json({ error: 'Enter a valid email address' });
  }
  if (agree !== 'agree') {
    return res.status(400).json({ error: 'You must agree to the release to submit your application' });
  }

  const normEmail = normalizeEmailAddress(email);
  // Route the notification to the same addresses used for registration requests,
  // and CC the applicant a copy of the submitted details.
  const recipients = joinRequestRecipients();
  const toList = recipients.length ? recipients : [normEmail];
  const ccList = (normEmail && !toList.includes(normEmail)) ? [normEmail] : [];
  const EOL = String.fromCharCode(10);
  const lines = [];
  const add = (label, val) => {
    if (val === undefined || val === null || val === '') return;
    lines.push(label + ': ' + (Array.isArray(val) ? val.join(', ') : val));
  };
  add('Organization / Business', data.organization);
  add('Name of Parade Entry', data.entry_name);
  add('Contact Person', contact_person);
  add('Title', data.title);
  add('Phone', data.phone);
  add('Email', normEmail);
  add('Website', data.website);
  add('Facebook', data.facebook);
  add('Instagram', data.instagram);
  add('Address', [data.address, data.city, data.state, data.zip].filter(Boolean).join(', '));
  add('Organization Type', data.org_type);
  add('Est. Participants', data.est_participants);
  add('Est. Vehicles', data.est_vehicles);
  add('Est. Riders', data.est_riders);
  add('Est. Walkers', data.est_walkers);
  add('Bringing', data.bring);
  add('Entry Description', data.entry_description);
  add('Requirements', [data.req_vehicle, data.req_float, data.req_music, data.req_perform, data.req_distribute, data.req_promote, data.req_sell, data.req_special].filter(Boolean).join(', '));
  add('Special Requirements Notes', data.req_special_explain);
  add('Vehicle / Float Info', [data.vf_type, data.vf_units, data.vf_length, data.vf_width, data.vf_height, data.vf_riders, data.vf_spotters, data.vf_driver].filter(Boolean).join(' | '));
  add('Special Vehicle Requirements', data.vf_special);
  add('Sponsorship Interest', data.sponsor);
  add('Sponsorship Amount', data.sponsor_amount);
  add('In-kind Donation', data.inkind);
  add('In-kind Description', data.inkind_desc);
  add('Recognized in Marketing', data.recognized);
  add('Authorized Representative', [data.rep_org, data.rep_name, data.rep_title].filter(Boolean).join(' | '));
  add('Rep Signature', data.rep_signature);
  add('Rep Date', data.rep_date);
  add('Rep Phone', data.rep_phone);
  add('Rep Email', data.rep_email);

  const emailBody = 'New Krewe Mystique Parade Entry Application' + EOL + EOL + lines.join(EOL) + EOL;

  // Create or update the vendor account tied to this application. A logged-in
  // member (matched by email) is badged as a vendor (dual member+vendor); a
  // brand-new submitter gets a pending vendor login; an existing vendor is left
  // as-is. The submitted application is stored on the profile so the dashboard
  // can surface it under the Vendor tab.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT id, role, roles FROM users WHERE email = $1', [normEmail]);
    let userRoles;
    let targetUserId;
    if (existing.rowCount > 0) {
      const u = existing.rows[0];
      targetUserId = u.id;
      userRoles = normalizeRoleSet(Array.isArray(u.roles) && u.roles.length ? u.roles : u.role);
      if (!userRoles.includes('vendor')) userRoles = normalizeRoleSet([...userRoles, 'vendor']);
      await client.query(
        'UPDATE users SET roles = $1::jsonb, role = $2 WHERE id = $3',
        [JSON.stringify(userRoles), primaryRole(userRoles), u.id]
      );
      await client.query(
        `UPDATE user_profiles
            SET phone = COALESCE(NULLIF($1, ''), phone),
                address = COALESCE(NULLIF($2, ''), address),
                city = COALESCE(NULLIF($3, ''), city),
                state = COALESCE(NULLIF($4, ''), state),
                zip = COALESCE(NULLIF($5, ''), zip),
                company_name = COALESCE(NULLIF($6, ''), company_name)
          WHERE user_id = $7`,
        [data.phone || '', data.address || '', data.city || '', data.state || '', data.zip || '', data.organization || '', u.id]
      );
    } else {
      const tempPassword = crypto.randomBytes(4).toString('hex');
      const hash = bcrypt.hashSync(tempPassword, 10);
      const vRoles = normalizeRoleSet(['vendor']);
      const ins = await client.query(
        `INSERT INTO users (email, full_name, role, roles, password_hash)
         VALUES ($1, $2, 'disabled', $3::jsonb, $4) RETURNING id`,
        [normEmail, contact_person, JSON.stringify(vRoles), hash]
      );
      targetUserId = ins.rows[0].id;
      await client.query(
        `INSERT INTO user_profiles (user_id, phone, address, city, state, zip, company_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ins.rows[0].id, data.phone || null, data.address || null, data.city || null, data.state || null, data.zip || null, data.organization || null]
      );
    }
    await client.query(
      `INSERT INTO user_profiles (user_id, parade_application)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET parade_application = $2::jsonb`,
      [targetUserId, JSON.stringify(data)]
    );
    await client.query('COMMIT');
  } catch (dbErr) {
    await client.query('ROLLBACK');
    console.error('Failed to record parade vendor account:', dbErr);
    return res.status(500).json({ error: 'Unable to submit parade application' });
  } finally {
    client.release();
  }

  // Best-effort notification: route to the registration addresses and CC the
  // applicant. The vendor account + application were already saved above, so a
  // mail failure must not roll back a successful submission.
  try {
    await smtpTransport.sendMail({
      from: SMTP_FROM,
      to: toList.join(', '),
      cc: ccList.join(', '),
      replyTo: normEmail,
      subject: 'New Parade Entry Application' + (data.organization ? ' - ' + data.organization : ''),
      text: emailBody.trim()
    });
  } catch (emailErr) {
    console.error('Failed to send parade application email:', emailErr);
  }
  res.json({ message: 'Parade application submitted successfully' });
}

module.exports = { delete__api_admin_calendar_events,get__api_admin_images,get__api_calendar_events,post__api_admin_upload_image,put__api_admin_calendar_events,post__api_join_request,get__api_pending_users,post__api_approve_user,post__api_deny_user, post__api_parade_application };
