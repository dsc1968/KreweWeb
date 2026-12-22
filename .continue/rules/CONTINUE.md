# CONTINUE.md — Krewe Mystique de la Capitale Web Platform

> Project guide generated from repository inspection. Sections marked
> **[Needs verification]** are reasonable assumptions or documentation drift;
> please confirm them with the team before relying on them.

---

## 1. Project Overview

### Purpose

The public web platform for **Krewe Mystique de la Capitale**, a Baton Rouge
parading Mardi Gras krewe (repo: `https://github.com/dsc1968/KreweWeb.git`).
It combines a marketing/member site with a full membership-management
application: registration and approval, JWT auth with email/SMS MFA, a visual
in-browser page editor, photo albums, events calendar, float assignments,
dues/payments, a shop (simulated/PayPal/Stripe/Zelle), configurable theming,
automated backups, and a season reset.

### Key technologies

| Layer | Technology |
|-------|------------|
| Runtime | Node.js **20.x LTS**, CommonJS (`require`), npm |
| HTTP/API | Express 4 (`express-async-errors`, `helmet`, `cors`, `express-rate-limit`) |
| Database | PostgreSQL 15/16 via `pg` connection pool |
| Auth | `jsonwebtoken` (HS256, 7-day tokens), `bcryptjs`, `qrcode` + `utils/totp.js` (TOTP) |
| Uploads/mail | `multer` (5 MB raster images), `nodemailer`, Plivo REST API via native `fetch` for SMS |
| Backups | `archiver` / `unzipper`, `@aws-sdk/client-s3`, rclone CLI |
| Front-end | Plain HTML / CSS / vanilla JS — **no build step, no bundler, no framework** |
| Tests | Jest 29 + Supertest (`devDependencies`) |
| Prod edge | Nginx Proxy Manager (Docker), Let's Encrypt; systemd (Linux) / NSSM (Windows) |

Declared but not directly required by shipped backend code: `plivo` and
`@zapier/zapier-sdk` (kept for optional integrations).

### High-level architecture

```
Browser (frontend/*.html + script.js + auth.js + styles.css)
        │  HTTP :8000 (or HTTPS via Nginx Proxy Manager)
        ▼
backend/app.js ── middleware (helmet/CSP report-only, CORS, JSON,
        │          no-cache for js/css/html, static blocklist, rate limits)
        ├── express.static(frontend/)   ← plain files, no compile step
        ├── backend/routes/*.js       ← thin routers, /api/* endpoints
        │        └── backend/controllers/*.js ← business logic + SQL
        │                └── backend/config/db.js → pg Pool → PostgreSQL
        └── terminal error handler (sanitized JSON errors)
        ▲
backend/server.js — ensureContentTable() → app.listen(PORT || 8000)
                    + daily UTC season-reset schedule
                    + in-process scheduled-backup ticker
```

There is **one Node process** serving both the static site and the REST API.
Admin-configurable content (text, styling, albums, theme) lives in PostgreSQL
and overlays the static HTML at render time; the browser-side admin editor
writes through `/api/admin/*` endpoints.

---

## 2. Getting Started

### Prerequisites

- 64-bit Linux (Ubuntu 22.04+ / Debian 12+) or Windows 10 v1903+ / Server 2019+
- Node.js 20.x LTS and npm 10.x
- PostgreSQL 15 or 16 **plus client tools** (`psql`, `pg_dump`) on `PATH`
- `bash`, `openssl`, `xxd` (the DB initializer generates `JWT_SECRET`); on
  Windows use Git Bash or WSL — `npm start` and `npm run init-db` invoke Bash
  scripts. **[Needs verification]** `INSTALL_WINDOWS.md` shows `npm start` in
  plain PowerShell; confirm `bash` is on `PATH` there.
- `sudo` / admin rights for system-level install steps
- Optional: Docker + Docker Compose (Nginx Proxy Manager), rclone (cloud backups)
- Domain name for public HTTPS

### Installation (run everything from the repository **root**)

```bash
git clone https://github.com/dsc1968/KreweWeb.git Krewe
cd Krewe
npm install          # ONLY here — backend resolves modules from root node_modules
npm run init-db      # creates role/db, applies db-init.sql, writes .env, bootstrap admin
npm start            # http://localhost:8000
```

`npm run init-db` prompts for a DB password (or `npm run init-db -- <pass>`).
Defaults: DB `krewe_db`, role `krewe_db_user`, port `8000`, admin
`admin@krewe.local` / `admin123` (change immediately; bootstrap admin is MFA
exempt). Override with `DB_NAME`, `DB_USER`, `PORT`, `CREATE_DEFAULT_ADMIN`,
`DEFAULT_ADMIN_EMAIL`, `DEFAULT_ADMIN_NAME`, `DEFAULT_ADMIN_PASSWORD`.

> **Never commit `.env`** — `.env`, `.env.bak`, `.env.backup` are gitignored.
> The init script backs up an existing `.env` to `.env.bak` and regenerates
> `JWT_SECRET`; keep a copy of your real secrets before re-running it.

### Basic usage

```bash
curl http://localhost:8000/api/status     # health/status JSON
npm run seed                             # demo@krewe.local/demo123 + admin (dev only)
```

- Public site: `http://localhost:8000/` (`index.html`), `history.html`,
  `royal-court.html`, `photos.html`, `events.html`, `shop.html`, `contact.html`
- Accounts: `register.html`, `login.html`; admin console: `dashboard.html`
- JWT is sent as `Authorization: Bearer <token>` or the `krewe_token` cookie
- Admin UI pages: `user-management.html`, `configuration.html`,
  `backup-restore.html`, `shop-admin.html`, `float-admin.html`,
  `finance-admin.html`, `pending-registrations.html`
- Most settings (SMTP, payments, backups, MFA policy, theme, season end) are
  editable in the admin UI and persisted to the root `.env` via
  `backend/utils/envConfig.js`.

### Running tests

```bash
npm test                        # jest, roots=[backend], testMatch **/__tests__/**/*.js
npx jest backend/__tests__/roleAuthorization.test.js   # single suite
```

The four shipped suites need **no live PostgreSQL**: unit tests for role logic
and backup helpers, plus Supertest HTTP tests that `jest.mock('../config/db')`.
Back-end code changes require a server restart; front-end file changes are
served immediately (`.js/.css/.html` get `Cache-Control: no-cache`).

---

## 3. Project Structure

```
.
├── backend/
│   ├── server.js              # entry point: DB ensure, schedulers, app.listen()
│   ├── app.js                 # Express app (no listen): middleware, static, routers, errors
│   ├── config/db.js           # pg Pool, env constants, ensureContentTable() migrations
│   ├── routes/                # 10 thin routers: auth, users, content, albums, shop,
│   │                          #   backup, config, contact, health, misc
│   ├── controllers/          # business logic (~6.4k lines total, e.g. usersController,
│   │                          #   authController, shopController, backupController)
│   ├── middlewares/           # auth.js (JWT), guards.js (pre-parser), rateLimit.js
│   ├── utils/                 # backup.js, email.js, envConfig.js, files.js,
│   │                          #   floatsLock.js, season.js, totp.js, validation.js
│   ├── __tests__/             # Jest suites (4 files)
│   ├── scripts/reproduce-float-lock.mjs, mfa_test.js   # ad-hoc repro scripts
│   └── _file_backups/         # generated page-editor snapshots (gitignored)
├── frontend/                  # served verbatim by express.static
│   ├── *.html                 # public + admin pages (index, dashboard, shop-admin, …)
│   ├── script.js              # ~8.3k lines: site behavior + visual page editor
│   ├── auth.js                # ~5.6k lines: login/registration/MFA/profile flows
│   ├── styles.css, assets/images/  # theme + uploaded images
│   └── report-*.js, *-report.js   # admin report clients
├── scripts/
│   ├── init_db.sh             # DB role/schema/.env/admin bootstrap (npm run init-db)
│   ├── start.sh               # clean restart helper (npm start)
│   ├── restore.js             # offline disaster-recovery CLI (npm run restore)
│   ├── snapshot_schema.sh     # pg_dump --schema-only → db-schema.sql
│   ├── sync_schema.sh        # idempotent, additive schema sync for deployments
│   └── migrate_*.sql          # one-off idempotent migrations (MFA, parade, shop, vendor, Zelle)
├── db-init.sql                # base schema applied by init_db.sh
├── db-schema.sql              # committed data-free schema snapshot (fallback for restore)
├── seed.js                    # demo users (npm run seed)
├── package.json / package-lock.json
├── .env                       # secrets — generated, gitignored (NOT committed)
├── .env.example               # template (do not read/modify as a secret file)
├── README.md, INSTALL_LINUX.md, INSTALL_WINDOWS.md, RESTORE.md
├── .continue/rules/           # this guide + sms-mfa-login-must-honor-user-choice.md
├── apply_changes.js           # strict `-8<---` patch applier (dev tooling)
├── cdp_*.js                   # headless-Chrome UI/layout debug scripts
├── _file_backups/, _backups/  # generated snapshots / backup artifacts (gitignored)
└── tmp/                       # scratch files (gitignored)
```

### Important configuration files

| File | Role |
|------|------|
| `.env` (root) | `DATABASE_URL`, `JWT_SECRET`, `PORT` + all optional SMTP/Plivo/payment/backup/season settings; edited by admin UI |
| `backend/utils/envConfig.js` | `ENV_CONFIG_ALLOWLIST` of admin-writable keys + `SENSITIVE_CONFIG_KEYS` never returned to the browser; read/write parser for root `.env` |
| `backend/config/db.js` | DB SSL behavior (`DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED`), JWT strength check in production, env constants, idempotent `ensureContentTable()` DDL |
| `backend/app.js` | `TRUST_PROXY`, `ENFORCE_HTTPS`, `CORS_ORIGIN`, `CSP_LOG_REPORTS`, static-path blocklist, rate-limiter wiring |
| `package.json` | npm scripts + inline Jest config |
| `.gitignore` | ignores `.env*`, `_backups/`, `_file_backups/`, `tmp/`, `*.bak`; **tracks `node_modules/` on purpose** |
| `scripts/init_db.sh` | All bootstrap defaults; run after pulling to repair DB object ownership |

> **[Needs verification]** `frontend/` contains stale mirror copies of
> `README.md`, `package.json`, `package-lock.json`, `db-init.sql`, `seed.js`,
> `scripts/` and `.gitignore`. That `frontend/README.md` describes an older
> `app/` folder + root `server.js` layout. Treat those as legacy artifacts;
> the root files are authoritative, and `app.js` returns 403 for
> `seed.js`, `README.md`, `db-init.sql`, `db-schema.sql`, `package*.json`,
> `scripts/*` and `assets/.env` so they are never served.
>
> **[Needs verification]** `README.md` states "There are no `devDependencies`",
> but `package.json` declares `jest` and `supertest`. The `package.json` is
> authoritative; update the README when convenient.

### API surface (registered in `backend/routes/*.js`)

`auth` (`/api/auth/login|register|mfa/*|logout`, `/api/profile*`,
`/api/mfa-policy`, `/api/members`), `users` (`/api/admin/users*`,
`/api/admin/floats*`, `/api/admin/payments`, `/api/floats`,
`/api/current-season`), `content` (`/api/content`, `/api/page-sections`,
`/api/element-overrides`, `/api/admin/content*`, `/api/admin/page-sections*`),
`albums` (`/api/albums*`, `/api/admin/albums*`), `shop` (`/api/shop/*`,
`/api/admin/shop/*`), `backup` (`/api/admin/backups*`,
`/api/admin/backup-schedule`, `/api/admin/backup-location`), `config`
(`/api/admin/config`, `/api/admin/file-source`, `/api/admin/theme-config`,
`/api/admin/mfa-config`, `/api/admin/season-reset`, public `/api/theme`),
`misc` (`/api/admin/images`, `/api/admin/upload-image`,
`/api/calendar-events`, `/api/join-request`, `/api/parade-application`,
`/api/admin/pending-users|approve-user|deny-user`), `contact`
(`/api/contact`), `health` (`/api/status`).

---

## 4. Development Workflow

### Coding standards / conventions (inferred from code — **[Needs verification]**)

- CommonJS `require`/`module.exports`, 2-space indentation, single quotes,
  semicolons; no linter/formatter or CI config is checked in.
- Controllers use generated-looking handler names mirroring the route, e.g.
  `get__api_content`, `put__api_admin_users__userId_role`; keep this naming when
  adding endpoints.
- Layered structure: **route → controller → `config/db.js` pool**. Routers stay
  thin; SQL and authorization live in controllers/helpers.
- Always use parameterized queries (`$1`, `$2`); never interpolate user input.
- All `/api/admin/*` routes use `authenticateToken` and **server-side** role
  checks from `backend/utils/validation.js`; UI hiding is never sufficient.
- For multipart uploads, put authorization **before** `upload.single(...)`
  (`requirePictureCatalog` in `middlewares/guards.js`) because multer writes
  the file to disk before the handler runs.
- `express-async-errors` is loaded before routers; rely on the single terminal
  error handler and never leak stack traces/SQL to clients.
- Path-scoped rate limiters only (no global limiter — the admin UI issues many
  background requests).
- Keep `.env` out of git; store admin-configurable keys in `ENV_CONFIG_ALLOWLIST`
  if the configuration page must edit them.
- Existing rule to obey: `.continue/rules/sms-mfa-login-must-honor-user-choice.md`
  — the SMS MFA option must remain available and the user's saved
  `mfa_method` must be honored at login/enrollment.

### Testing approach

- `npm test` → Jest (node environment, `roots: [backend]`,
  `testMatch: ['**/__tests__/**/*.js']`).
- Add tests to `backend/__tests__/`: pure units for helpers
  (`utils/validation.js`, `utils/backup.js`) and Supertest HTTP tests with
  `jest.mock('../config/db', ...)` for routers/middleware.
- Regression suites cover editor-role authorization, role normalization, and
  backup/restore defects (restore root, JSONB encoding, path traversal).
- Run `npm test` before opening a PR and after a restore (per `RESTORE.md`).

### Build and deployment

- **No build step.** Deployment = git pull + `npm install` from root + schema
  sync + process restart.
- Boot startup runs `ensureContentTable()`, which applies idempotent
  `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` migrations — but
  for a fresh install run `npm run init-db` first.
- Schema workflow: change `db-init.sql` **and** `config/db.js`; regenerate
  `db-schema.sql` with `./scripts/snapshot_schema.sh`; run
  `./scripts/sync_schema.sh` on deployed sites (additive, no drops, also applies
  `scripts/migrate_*.sql`). Changes needing a column type change, drop or
  rename require a new idempotent `scripts/migrate_<name>.sql`.
- Production process: `systemd` unit (`krewe.service`, `ExecStart=node
  backend/server.js`, `Environment=NODE_ENV=production`) or NSSM on Windows;
  logs via `journalctl -u krewe.service -f`.
- Nginx Proxy Manager proxies port 8000, terminates TLS; set `TRUST_PROXY` to
  the proxy hop count so rate limiting and `req.ip` see real clients.
- Backups run **in-process** (scheduler tick in `server.js`) — no cron job;
  storage is local `_backups/`, S3-compatible, or rclone remote.

### Contribution guidelines

No `CONTRIBUTING.md`, CODEOWNERS, root lint config or `.github/` CI workflow was
found. **[Needs verification]** Branch naming, PR review requirements and the
release process are not documented — confirm with the team. Reasonable default
workflow: clone → `npm install` → `npm run init-db` → edit → `npm test` →
`npm start` → manual verification → commit → PR against
`https://github.com/dsc1968/KreweWeb`.

Git gotcha: `node_modules/` is deliberately **tracked** so installs survive a
GitHub sync; one plivo test file is excluded. Avoid committing unrelated
`node_modules` churn. Generated `_file_backups/`, `_backups/`, `tmp/` and
`*.bak` files stay ignored.

---

## 5. Key Concepts

### Domain terminology

| Term | Meaning |
|------|---------|
| **Krewe / Royal Court** | Mardi Gras organization and its honored members (`royal-court.html`) |
| **Float / Float Captain / Riders** | Parade vehicle, its assigned leader, and members/spouses/guests/riders; assignments can be **locked** (`utils/floatsLock.js`, `float_admin_lock` setting) |
| **Dues / fees** | `dues_paid`, `guest_fee_paid`, `beads_paid`, `costume_paid`, `vendor_fee_paid` on `user_profiles`, tracked per **season** via `*_paid_season` columns |
| **Season** | Configured by `SEASON_END_DATE` (`fixed:7:15`, `relative:-1:5:8`, default Ash Wednesday). On the exact date, a daily UTC-midnight job clears per-season fee flags — **no catch-up** if the server was offline |
| **Vendor / Join-the-Parade** | Parade vendor accounts (`vendor` base role) with `parade_application` JSONB payload and company/secondary-contact fields |
| **Pending registration** | Email/phone-verified signup awaiting admin approval (`pending_registrations`, `/api/admin/approve-user/:id`) |
| **Picture catalog** | Photo albums + shared image library — the only editor slice `picture_admin` may touch |
| **Elevated role** | Any admin/capability role; subject to the configured MFA policy |

### Core abstractions

- **Multi-role model** (`backend/utils/validation.js`): base statuses
  `member | guest | admin | disabled | vendor` plus additive capabilities
  `store_admin | float_admin | finance_admin | picture_admin | website_admin`.
  `users.roles` (JSONB) is authoritative; legacy `users.role` holds the
  derived `primaryRole()` for compatibility. `admin` implies every capability;
  capabilities stack (e.g. `website_admin + store_admin`). Key predicates:
  `isAdmin`, `reqHasRole`, `canEditPageContent` (admin/website_admin),
  `canManagePictureCatalogs` (+picture_admin), `isElevatedRoleName`.
- **Auth/session** (`middlewares/auth.js`): HS256-only JWT from bearer header or
  `krewe_token` cookie; rejects MFA/challenge/password-change token types;
  checks `iss`/`aud` when present; re-reads roles and `token_version` from the
  DB **on every request** so role changes/logouts take effect without re-login.
- **MFA** (`controllers/authController.js`, `utils/email.js`, `utils/totp.js`):
  `mfa_challenges` table, 6-digit OTP codes (constant-time compare), email via
  SMTP or SMS via Plivo Messaging/Verify REST, per-challenge attempt cap,
  configurable site-wide MFA policy, per-user `mfa_method`
  (`none/email/sms/authenticator`), `mfa_enrolled`, and TOTP authenticator-app
  enrollment (an `otpauth://` URI plus an optional QR PNG from `qrcode`). The
  `users_mfa_method_check` / `mfa_challenges_method_check` constraints are
  widened by `scripts/migrate_mfa_authenticator.sql` (auto-applied by
  `sync_schema.sh`), because `config/db.js` still creates the older narrow
  checks on a fresh install.
- **Visual page editor**: `content_blocks` (text/image by `page_path` +
  `content_key`), `element_overrides` (hidden/deleted + CSS styling/positioning),
  `page_sections`, `calendar_events`, `photo_albums`/`album_images`,
  `site_settings` (theme/config/float lock). `ADMIN_EDIT_EXCLUDED_PAGES`
  protects admin pages from editing; `/api/admin/file-source` exposes HTML/CSS
  source editing; `_file_backups/` snapshots enable "revert to original".
- **Uploads** (`utils/files.js`): writes to **root** `frontend/assets/images/`
  with `Date.now()_sanitizedName`; raster extensions + MIME must match; SVG
  excluded; `resolveEditableFilePath()` confines source editing to `.html/.css`
  inside `frontend/`.
- **Backup/restore** (`utils/backup.js`, `scripts/restore.js`, `RESTORE.md`):
  ZIP contains `files/app/**`, `files/.env`, `database.json`, `schema.sql`,
  `security.json`, `manifest.json`; `appDir` is the **project root** (not
  `frontend/`); scopes `full | files | database | schema | security`; offline
  CLI works without a running server or admin account.

### Design patterns used

- Thin routers / fat controllers; centralized `pg` Pool and idempotent
  boot-time migrations.
- Middleware chain for cross-cutting concerns (auth, guards, rate limiting,
  error sanitization, CSP reporting, no-cache headers).
- Database-backed content overlay on a static site (CMS-style).
- Additive capability-based authorization (RBAC + pre-route guards).
- Scheduled work inside the app process (aligned tickers, no cron).
- Atomic, FK-safe transactional restore with verification.
- Secrets in `.env` with an explicit allowlist for admin UI writes.

---

## 6. Common Tasks

### Start / restart the app cleanly

```bash
npm start                 # scripts/start.sh: kills prior backend/server.js,
                          # frees PORT (fuser/lsof), waits 1s, execs node
curl localhost:8000/api/status
```

Backend edits need `npm start` again (or `node backend/server.js` for a quick
dev run). Frontend edits need only a browser refresh.

### Add a new API endpoint

1. Add the controller function in `backend/controllers/<domain>Controller.js`
   (use `pool.query` with parameters; reuse `utils/validation.js` predicates).
2. Register it in `backend/routes/<domain>.js` with `authenticateToken` and the
   appropriate role guard; for uploads put the guard **before** multer.
3. If it needs a config key, add it to `ENV_CONFIG_ALLOWLIST`
   (`SENSITIVE_CONFIG_KEYS` for secrets).
4. Add a Jest test under `backend/__tests__/` (mock `config/db` for HTTP tests).
5. `npm test`, then `npm start` and exercise the endpoint with `curl` +
   `Authorization: Bearer <token>`.

### Add or change a page

1. Edit `frontend/<page>.html`, `frontend/styles.css`, `frontend/script.js` or
   `frontend/auth.js`.
2. If it is an internal/admin page, add `/<page>.html` to
   `ADMIN_EDIT_EXCLUDED_PAGES` in `backend/utils/validation.js`.
3. Remember that editor content in `content_blocks` / `element_overrides` may
   override your HTML at render time — check the DB if changes don't appear.
4. The static blocklist in `app.js` prevents accidental exposure of
   `README.md`, SQL, seed, package and `scripts/` paths.

### Add a database column/table

1. `db-init.sql` — add `CREATE TABLE IF NOT EXISTS` / column definition.
2. `backend/config/db.js` `ensureContentTable()` — add
   `ALTER TABLE ... ADD COLUMN IF NOT EXISTS ...` (idempotent boot migration)
   and backfill logic if needed.
3. Regenerate the snapshot: `./scripts/snapshot_schema.sh` → commit
   `db-schema.sql`.
4. For type/constraint changes, add a guarded `scripts/migrate_<name>.sql`.
5. On each deployment run `./scripts/sync_schema.sh` (also applies migrations);
   verify with `psql "$DATABASE_URL" -c "\dt"`.

### Add a capability role

1. Extend `CAPABILITY_ROLES`, `ALL_ROLES`, `ROLE_PRIORITY`, `ELEVATED_ROLES`
   and the relevant predicates in `backend/utils/validation.js`.
2. Enforce in controllers/routes (never in the UI alone); add
   `require*` guard if a multipart parser is involved.
3. Update the admin capability picker (User Management) and dashboard nav in
   `frontend/`.
4. Extend `backend/__tests__/roleAuthorization.test.js` and the HTTP tests.

### Change site configuration / theme / payments

- Preferred: **Admin → Configuration** (writes allowlisted keys to root `.env`
  via `/api/admin/config`); theme via `/api/admin/theme-config`, public
  `/api/theme`.
- Manual: edit root `.env`, then restart the server (some values are read from
  the `.env` file on each use, e.g. `SEASON_END_DATE`; many are read once at
  startup — restart to be safe). Full variable reference in
  `INSTALL_LINUX.md` → "Environment variables reference".
- Extra hardening flags observed in code: `TRUST_PROXY`, `ENFORCE_HTTPS`,
  `CORS_ORIGIN`, `CSP_LOG_REPORTS`, `DB_SSL`,
  `DB_SSL_REJECT_UNAUTHORIZED`, `ALLOW_DEV_OTP_LOG`.

### Back up / restore

```bash
# Inspect an archive without changing anything
npm run restore -- --zip /path/backup.zip --list
npm run restore -- --zip /path/backup.zip --dry-run

# Full disaster recovery on a fresh install (no server/admin login needed)
npm run restore -- --zip /path/backup.zip --scope full --with-config --with-security
npm start

# One file, data-only, or permissions-only
npm run restore -- --id backup_2026-... --file frontend/board.html --no-config
npm run restore -- --id backup_2026-... --scope database
npm run restore -- --id backup_2026-... --scope security --with-security
```

Use the admin **Backup & Restore** page for routine backups/schedules
(daily/weekly/monthly, `full/files/database`, retention pruning). After any
restore, verify with `npm run restore -- --zip ... --list`, `psql` row counts,
and `npm test`.

### Deploy an update

```bash
git pull
npm install                     # root only
./scripts/sync_schema.sh       # additive schema sync + migrate_*.sql
npm start                       # or: sudo systemctl restart krewe.service
sudo journalctl -u krewe.service -f
```

### Ad-hoc developer tools

- `node apply_changes.js <datafile>` applies `-8<---`-delimited `old`/`new`
  patch blocks; fails safe unless each OLD snippet matches exactly once.
- `cdp_*.js` drive headless Chrome via the DevTools Protocol for screenshots,
  mobile layout, overflow and contrast checks. **[Needs verification]** They
  hard-code `/usr/bin/google-chrome` and `/home/doug/kreweweb/Krewe/...` paths
  and `require('ws')` (not declared in `package.json`, and not currently
  installed) — adjust the paths and `npm install ws --no-save` before using
  them.

---

## 7. Troubleshooting

| Symptom | Likely cause / fix |
|---------|-------------------|
| `must be owner of table element_overrides` (or other tables) | DB objects owned by `postgres`. Re-run `npm run init-db` (it repairs ownership/grants), or `sudo -u postgres psql -d krewe_db -c "ALTER TABLE public.element_overrides OWNER TO krewe_db_user;"` for the affected tables, then `npm start`. See `INSTALL_LINUX.md` troubleshooting |
| `EADDRINUSE :::8000` | Port busy. `npm start` already kills matching processes; otherwise `sudo lsof -i :8000` + `kill -9 <PID>` (Windows: `netstat -ano | findstr :8000`) |
| `Failed to initialize database tables` on boot | PostgreSQL not running or wrong `DATABASE_URL`/DB ownership. Check `pg_isready`, `.env`, PostgreSQL service |
| `JWT_SECRET must be a strong random value (32+ characters) in production` | `config/db.js` refuses weak/default secrets with `NODE_ENV=production`. Generate `openssl rand -hex 32`, put it in `.env`, restart. Random per-process dev keys invalidate sessions on every restart |
| `401 Invalid token type` / `Session expired` | Using an MFA/password-change challenge token as a session token, or `users.token_version` changed (logout/password reset). Log in again |
| Login loops, no email/SMS code | Configure `SMTP_*` / `PLIVO_*`. In development, unconfigured delivery logs OTPs (disable with `ALLOW_DEV_OTP_LOG=false`); in production missing config returns 503. Do **not** force email-only MFA — honor `user.mfa_method` (see the `.continue` rule) |
| Authenticator (TOTP) MFA fails with a check-constraint error | Boot DDL in `config/db.js` only allows `none/email/sms`. Run `./scripts/sync_schema.sh` or `psql "$DATABASE_URL" -f scripts/migrate_mfa_authenticator.sql` to widen `users_mfa_method_check` and `mfa_challenges_method_check` (idempotent, no data changes) |
| `429 Too many ...` behind Nginx Proxy Manager | Set `TRUST_PROXY=<hop count>` so `req.ip` is the client; confirm the limiter path is one of the intentionally throttled endpoints in `middlewares/rateLimit.js` |
| HTTPS redirect loop | Only set `ENFORCE_HTTPS=true` with working TLS; configure `TRUST_PROXY` and forwarded proto headers on the proxy |
| `502 Bad Gateway` from NPM | App down, wrong forward host (`172.17.0.1` on Linux, `host.docker.internal` on Windows) or port 8000 blocked. Test `curl http://localhost:8000/api/status` on the host |
| Let's Encrypt certificate fails | DNS A record must point at the public IP; port 80 reachable; check NPM logs `docker compose logs app` |
| Editor changes don't show | Static `.js/.css/.html` are sent `no-cache`; hard-refresh, then check DB `content_blocks`/`element_overrides` overrides and that the page isn't in `ADMIN_EDIT_EXCLUDED_PAGES` |
| Uploaded images 404 / alt text shown | Confirm files land in the **root** `frontend/assets/images/` (`utils/files.js` `appDir`); check the file is a real `.jpg/.png/.gif/.webp` under 5 MB |
| `403 Forbidden` on an admin endpoint | Roles are re-read from the DB on every request. Check `users.roles` JSONB and the predicate in `utils/validation.js`; capability roles don't grant the full admin console |
| Restore writes to `frontend/frontend/…` or reports "Backup not found" | Older bug — current code resolves `appDir` from `utils/backup.js` (project root) and scans all local backup folders. Use `npm run restore` for a fresh-install recovery; see `RESTORE.md` |
| Season reset didn't run | Only fires on the **exact** configured season-end date at UTC midnight; no catch-up after downtime. `POST /api/admin/season-reset` exists for manual use. Check `site_settings.last_season_reset_date` |
| Scheduled backup didn't run | The scheduler lives in the app process — keep it running; verify `BACKUP_SCHEDULE_*` settings and provider (`local`/`s3`/`rclone`), and that rclone config is visible to the service account (`RCLONE_CONFIG`) |
| `npm test` fails | Run `npm install` from the root (jest/supertest are `devDependencies`), use Node 20. Shipped tests mock/config DB and need no PostgreSQL |
| `psql: command not found` | Install PostgreSQL client tools and add `bin` to `PATH`; `init_db.sh`, `snapshot_schema.sh`, `sync_schema.sh` and `restore.js` all need them |

### Debugging tips

- `curl -i http://localhost:8000/api/status` is the fastest health check.
- The terminal error handler logs full errors as `[Request error] …` in the
  server console but returns sanitized JSON — read the server log, not the
  HTTP body, for stack traces.
- `npm start` prints `Server running on port … (NODE_ENV=…)`; systemd logs via
  `journalctl -u krewe.service -f`.
- Inspect DB state directly: `psql "$DATABASE_URL" -c "\dt"`,
  `select id,email,role,roles,token_version from users;`.
- For auth/role issues, reproduce in `backend/__tests__/editorRoleHttp.test.js`
  style: sign a JWT with the mocked secret and assert status codes.
- CSP is **report-only** by design (the editor uses inline scripts); reports go
  to `/api/csp-report` and are logged only when `CSP_LOG_REPORTS=true`.

---

## 8. References

**In-repo documentation**

- `README.md` — project overview, feature list, technology/role tables, quick start
- `INSTALL_LINUX.md` — full Ubuntu/Debian install, env-variable reference,
  systemd service, Nginx Proxy Manager/SSL, backups, troubleshooting
- `INSTALL_WINDOWS.md` — Windows install (Git Bash / WSL), NSSM service
- `RESTORE.md` — complete disaster-recovery guide and known backup fixes
- `frontend/README.md` — older combined install guide **[Needs verification:
  outdated layout references to `app/` and root `server.js`]**
- `.continue/rules/sms-mfa-login-must-honor-user-choice.md` — binding rule:
  honor the user's saved MFA method, keep the SMS option and enrollment flow
- Scripts as documentation: `scripts/init_db.sh`, `scripts/start.sh`,
  `scripts/restore.js`, `scripts/snapshot_schema.sh`, `scripts/sync_schema.sh`,
  `scripts/migrate_*.sql`

**External**

- Repository: <https://github.com/dsc1968/KreweWeb>
- Express: <https://expressjs.com/> · node-postgres: <https://node-postgres.com/>
- Jest: <https://jestjs.io/> · Supertest: <https://github.com/ladjs/supertest>
- PostgreSQL: <https://www.postgresql.org/docs/>
- Nginx Proxy Manager: <https://nginxproxymanager.com/> · Let's Encrypt: <https://letsencrypt.org/>
- rclone: <https://rclone.org/> · Plivo Messaging/Verify API: <https://www.plivo.com/docs/>

---

*Reminder for Continue users: this file lives in `.continue/rules/` and is
loaded automatically when working in this project. Add more `rules.md` files in
subdirectories (e.g. `backend/rules.md`, `frontend/rules.md`) for
component-specific guidance.*
