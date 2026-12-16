# Backup & Restore — Recovery Guide

Two ways to restore:

| | Admin UI | Offline CLI (`npm run restore -- …`) |
|---|---|---|
| Needs running server | yes | **no** |
| Needs an admin login | yes | **no** |
| Works after a fresh install with an empty DB | only if an admin exists | **yes** |
| Complete site restore | yes | yes |
| Individual files | yes | yes |
| Data / schema / permissions | yes (with options) | yes |

The offline CLI is the **disaster-recovery path**: the REST API lives behind
`isAdmin(req)`, which cannot be satisfied on an empty database.

---

## What a backup contains

Every `database` / `full` backup produced after this fix contains:

| Archive entry | Purpose |
|---|---|
| `files/app/**` | Complete website code and config, relative to the project root |
| `files/.env` | Site configuration (DB credentials, JWT secret, SMTP, backup provider) |
| `database.json` | Every public application table (users, roles, MFA, shop, gallery, settings …) |
| `schema.sql` | DDL to recreate all tables/keys/indexes on a fresh database |
| `security.json` | DB roles, table grants, object owners and RLS policy inventory |
| `manifest.json` | Id, type, date, contents and `capabilities` summary |

`backup_records` (the backup index itself) is deliberately excluded from the
data dump, so restoring never resurrects stale backup listings.

`schema.sql` comes from `pg_dump --schema-only`; when `pg_dump` is unavailable
the checked-in `db-schema.sql` is stored instead. Installing the PostgreSQL
client tools on the server is recommended.

---

## 1. Complete recovery after a fresh install

On the new host (see `INSTALL_LINUX.md` / `INSTALL_WINDOWS.md`):

```bash
git clone https://github.com/dsc1968/KreweWeb.git Krewe
cd Krewe
npm install                  # node_modules, including pg / unzipper
npm run init-db              # creates DB role, database, .env (empty schema is OK)
```

Copy or mount a backup zip (e.g. from OneDrive) onto the new host, then:

```bash
npm run restore -- --zip /path/to/backup_2026-....zip --scope full --with-config --with-security
npm start
```

Useful variants:

```bash
# Inspect an archive without changing anything
npm run restore -- --zip /path/backup.zip --list
npm run restore -- --zip /path/backup.zip --dry-run

# Database lives somewhere else / different credentials
npm run restore -- --zip /path/backup.zip --scope full --db-url postgres://user:pass@host:5432/krewe_db

# Restore into a different site root
npm run restore -- --id backup_2026-... --scope full --target /srv/krewe
```

`--id` searches every local backup folder the admin UI lists (configured
`BACKUP_LOCAL_PATH`, `_backup`, `_backups`, `backend/_backups`). For S3/rclone,
download the zip first and pass `--zip`.

What the full restore does, in order:

1. Writes every `files/app/**` entry to the **project root** and verifies each
   file exists afterwards.
2. Restores `.env` (secrets) unless `--no-config` is given.
3. Creates the schema from `schema.sql` **only when the database has no
   tables** — never destructively over an existing schema.
4. Restores all table data in foreign-key-safe order inside one transaction
   (atomic: a failure rolls everything back), then realigns id sequences.
5. Re-applies grants/owners and creates missing DB roles with
   `--with-security`.
6. Prints a verification of every restored table's row count.

---

## 2. Restore individual files

**Admin UI:** Backup & Restore → *Restore* on a backup → choose *Pages & config
only* or *Full restore* → click **None** in the file list → tick just the
page(s) you want → **Restore**. The `.env` checkbox switches off automatically
for a partial selection, so restoring one page never overwrites live secrets.
The response reports how many files were written; an unreadable file list now
disables the Restore button instead of failing later.

**Offline CLI:**

```bash
npm run restore -- --id backup_2026-... --file frontend/board.html --no-config
npm run restore -- --zip /path/backup.zip --file frontend/index.html --file frontend/history.html
```

`--file` implies file-only scope, is repeatable, and fails with a clear error
if none of the requested paths exist in the archive. Paths are project-relative
(`frontend/…`, `backend/…`); traversal is rejected.

---

## 3. Database data, schema and security

| Goal | Command / option |
|---|---|
| Replace current data only | `--scope database` (or UI: *Database only*) |
| Create tables on an empty DB only | `--scope schema` |
| Re-apply DB permissions only | `--scope security --with-security` |
| Data + schema + security in one go | `--scope full --with-security` |

Through the admin UI, database scopes expose two extra checkboxes:
**Restore database schema** (only applies to an empty database) and
**Restore database permissions & owners** (security settings). User accounts,
password hashes, MFA secrets and role assignments are always restored with the
data — they are ordinary table rows.

Security notes:

- `security.json` records roles, grants and owners. The web API re-applies
  grants/owners but never creates roles; the offline tool can create missing
  roles (`--with-security`, run as a DB admin).
- PostgreSQL login passwords are **not** stored (no `--role-passwords`); set
  them with `scripts/init_db.sh` or `ALTER ROLE` on the new host.
- Row-level-security policies are inventoried but not replayed automatically —
  review the reported count manually.
- Because `.env` holds the JWT secret and DB credentials, `--no-config` is
  recommended when restoring files onto a machine that is already configured.

---

## Verifying a restore

```bash
# Archive inventory
npm run restore -- --zip /path/backup.zip --list

# Website code at the right paths (no frontend/frontend duplication)
test -f frontend/board.html && test -f backend/app.js && echo OK

# Database contents
psql "$DATABASE_URL" -c "select count(*) from users; select email, roles from users where role='admin';"
psql "$DATABASE_URL" -c "\dt"

# Automated regression suite
npm test
```

---

## Fixes included in this release

1. **Wrong restore root.** The controller imported `appDir` from the page
   editor module (which points at `frontend/`) while backups store paths
   relative to the project root. Restores wrote to
   `frontend/frontend/…` / `frontend/backend/…` yet returned "ok". Individual
   file and full restores now write to the project root and report the real
   number of files written.
2. **"Backup not found" for listed backups.** The list scans several local
   folders while restore/delete only looked in `BACKUP_LOCAL_PATH`. All three
   now share one artifact resolver.
3. **Database restore aborted on JSON data.** `users.roles` and other `jsonb`
   columns were sent as PostgreSQL array literals, producing
   `invalid input syntax for type json`; they are now encoded as JSON text.
4. **No schema/security in backups.** `schema.sql` and `security.json` are now
   captured, optional restore paths were added, and the offline CLI handles a
   fresh install without a running server or admin login.
5. **Hardening.** FK-safe TRUNCATE closure, no silent `ON CONFLICT DO NOTHING`,
   schema-drift-safe column filtering, per-request temp directories, explicit
   errors when a selected file is missing, and path-traversal rejection.
6. **Legacy compatibility.** Old backups still restore. When an archive has
   no `schema.sql`, the checked-in `db-schema.sql` (used by `init_db.sh`) is
   used as a fallback for an empty database; missing `security.json` is skipped
   with a note. Older `database`-only archives contain just `database.json`
   and `manifest.json` — restore them with `--scope database` (or *Database
   only* in the UI), for example:

   ```bash
   npm run restore -- --zip /path/to/old-db-backup.zip --scope database
   ```
