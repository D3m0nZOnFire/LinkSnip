# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

LinkSnip is a self-hosted URL shortener built with Node.js (22), Express 5 and SQLite (better-sqlite3). Besides short
links it shares text (pastes), files and link bundles, has bio pages, analytics with read-only share links, QR codes,
tags, bulk import/export, role-based permissions and limits, report-driven moderation, and an admin panel with audit
logs. It ships as a Docker image; all state lives in one `DATA_DIR`.

## Development Commands

```bash
npm run dev            # nodemon, http://localhost:8081
npm start              # production-style start
npm test               # jest (in-memory DB, temporary DATA_DIR per test file)
npm run admin          # CLI: create admin / promote user / reset password
npm run docs:config    # regenerate docs/CONFIGURATION.md from config/schema.js
npm run seed:demo      # demo instance in ./demo-data (scripts/demoData.js; --reset), then DATA_DIR=./demo-data npm run dev
docker compose up -d   # run the image (see docs/DEPLOYMENT.md)
```

- **Tests first**: write the tests, watch them fail for the right reason, then implement.
- All database migrations run automatically on startup. No manual migration steps.
- `createApp.js` builds the app (middleware order, routers, 404/error handlers) and nothing else; `app.js` checks the
  secrets, loads config, opens the database, calls `createApp()` with the SQLite session store, listens and starts the
  scheduled tasks. Tests never load `app.js` (`appSyntax.test.js` compiles it). `tests/integration/app.test.js` runs
  the real app with supertest: test middleware order and cross-cutting behavior there, not by reading source.

## Configuration: three layers

| Layer | Where | Holds |
|---|---|---|
| Environment | `.env` / container env | Infrastructure only: `SESSION_SECRET`, `IP_HASH_SECRET` (both required), `DATA_DIR`, `PORT` (8081), `NODE_ENV`, `TRUST_PROXY` (1); optional mail: `SMTP_HOST`, `SMTP_PORT` (465), `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, `MAIL_REPLY_TO`, `PUBLIC_URL`, `MAIL_TRANSPORT` (`console` in development) |
| Settings | `DATA_DIR/settings.json` | Instance behavior: `access.loginRequired`, `registration.open`, `geo.enabled`, `features.*`, `moderation.reportThreshold`, `notifications.*`, `anonymous.*ExpirationDays`, `pastes.maxSizeKB`, `files.globalMaxFileSizeMB`, `retention.*` |
| Roles | `DATA_DIR/roles.json` | Permissions and limits per role |

- **`config/schema.js` is the single source of truth** for every setting, permission and limit, and its
  description. It drives validation, Admin → Settings help text, and `docs/CONFIGURATION.md` (a test fails if that
  file is stale). Add new keys there first.
- **`services/configService.js`** (singleton) merges built-in defaults with the files, validates every key (errors
  name file/key/problem; an invalid file keeps the last good config), writes atomically (temp + rename), and polls both
  files with `fs.watchFile` (~2s) for hot reload. On first start (`load({ seed: true })` in `app.js`) it creates both
  files with every key, carrying over legacy env vars (`ANONYMOUS_URL_EXPIRATION_DAYS`, `MAX_PASTE_SIZE_KB`, …) once.
  Read settings live: `configService.get('pastes.maxSizeKB')`, never cache at module load.
- **`config/paths.js`**: every data path (`DB_PATH`, `UPLOADS_DIR`, `BACKUPS_DIR`, `SETTINGS_PATH`, `ROLES_PATH`)
  derives from `DATA_DIR` (default: project root). `ensureDataDir()` fails with a `chown` hint if it's not writable.
- **`config/env.js`**: `requireSessionSecret()` (the app refuses to start without it or with a public placeholder),
  `requireIpHashSecret()` (also at least 32 characters and different from `SESSION_SECRET`; the admin CLI checks it too),
  `parseTrustProxy()` and `readMailConfig()` (null = mail off; a partial setup throws, naming what's missing).

## Roles and permissions

- Built-in roles: `anonymous` (visitors), `user` (default),
  `trusted`, `unlimited`. Defaults in `config/roles.default.json`; `DATA_DIR/roles.json` is deep-merged over them.
  Custom roles start from `user`. `defaultRole` (roles.json) is what NULL/unknown `users.role` resolves to; new
  accounts are stored with `role = NULL`.
- `isAdmin` is a separate flag: admins have every permission and every limit is `null` (unlimited).
- Limits: whole number, `null` = unlimited, `0` = none allowed.
- **`services/roleService.js`**: `getRole(user)`, `can(user, perm)`, `limit(user, name)`, `listRoles()`,
  `isAssignable(name)`. Pass `req.user || null` (null = anonymous).
- **`middleware/requirePermission.js`**: `requirePermission('uploadFiles')`. Denied: pages redirect (`/login` or `/`),
  `/api/` requests always get JSON 401/403 `{ error: 'permission_denied', permission }` (fetch sends `Accept: */*`).
- **`services/permissionGate.js`**: rule for optional features in create/update handlers (password, scheduling,
  custom slugs, tags). Setting a feature the role lacks → 403. Empty values are fine, removing a password is always allowed, and on
  update a value equal to the stored one doesn't count (`tagsChanged()` compares tag sets).
- **Feature switches** (`features.*` in settings.json) sit above roles: `middleware/requireFeature.js` provides
  `featureRoutes(feature, router)` (wraps a whole router in `createApp.js`) and `requireFeature(feature)` (single routes;
  falls through with `next('route')`). A switched-off feature 404s for everyone, admins included. A switch may need
  another (schema `requires`: `analyticsShareLinks` needs `analytics`); `isEnabled(feature)` / `enabledFeatures()`
  in `requireFeature.js` resolve that, and views' `features` come from `enabledFeatures()`.
- Views get `can.<permission>` (false when its feature is off), `features.<name>`, `canUploadFiles`,
  `registrationOpen` and `limits` (`urlsPerHour`, `pastesPerHour`, `bundlesPerHour`, `uploadsPerHour`; null = none) from
  `middleware/viewLocals.js`. Use `locals.can` in partials that may render without it.
- Users table: `role` (NULL = default). The legacy `tier` column is left in old databases but never read.

## Request flow

1. `middleware/securityHeaders.js` (every response): CSP `script-src 'self'` (no inline scripts or handlers anywhere,
   data as JSON), `frame-ancestors 'none'`, no `form-action` (an unlock posts, then redirects off-site), plus
   `X-Frame-Options`, `Referrer-Policy`, `nosniff`; `allowBioIcons` on the two bio routes adds unpkg Ionicons and
   Dashboard Icons. A route may replace the CSP with `res.set` (file downloads: `sandbox`). HSTS lives in
   `docker/Caddyfile`. A new external script, image or fetch needs its source added in `securityHeaders.js`, or it is blocked.
   Then `express.static`, then `GET /healthz` (`SELECT 1`, before sessions)
2. `middleware/sameOrigin.js` (CSRF): POST/PUT/PATCH/DELETE need `Sec-Fetch-Site: same-origin|none`, or without it an
   `Origin` whose host is the `Host` header; no header at all (curl) passes. Refused: 403 (`cross_site_request` JSON
   on `/api/`, else the error page). No CSRF tokens anywhere: forms and `fetch` need nothing extra.
3. Sessions (`config/session.js`: SQLite store, 7 days, cookie `sameSite: 'lax'`, `secure: 'auto'`)
4. `requireSetupComplete`: while no admin exists every page redirects to `/setup` (API: 503 `setup_required`)
5. `attachUser` (sets `req.user`, updates `lastActive`), then `middleware/requireLogin.js` (`access.loginRequired`:
   visitors reach only `/login`, `/register`, `/setup`, `/logout`, the legal pages and mail links (`/verify-email/…`,
   `/forgot-password`, `/reset-password/…`); pages → `/login?next=…`, `/` and forms → `/login`,
   `/api/` → 401 `login_required`; no exception for `/stats`), then `middleware/viewLocals.js` (`can`, `features`,
   `registrationOpen`, `writableTeams`; `appLocals()` sets `appVersion` and `reportReasons` on `app.locals`)
6. Routers (feature routers wrapped in `featureRoutes`), then the home routes, bare slugs (`/:slug`), 404 and error
   handlers

## Accounts

- **`services/passwordPolicy.js`**: `MIN_PASSWORD_LENGTH` (8) and `passwordProblem(password)` for every new password
  (register, change password, setup, Admin → Users create/edit, the CLI). Forms use `minPasswordLength`
  (app.locals). Existing shorter passwords keep working.
- **`services/accountDeletion.js`** `deleteAccount(userId)` (Settings → Delete account, Admin → Users → Delete):
  deletes the personal links, bundles, pastes and files (uploads too) and the user; tags and the bio page cascade,
  the items' analytics/share links/reports/tags go through the delete triggers. Team items stay, creator NULL.
  It first appends `{ id, createdAt, deletedAt }` to `DATA_DIR/deleted-accounts.jsonl` (`paths.DELETED_ACCOUNTS_PATH`;
  can't write it → nothing deleted). `reapplyDeletions()` (called in `app.js` right after the database opens) deletes
  again the listed accounts a restored backup brought back, matching ID **and** `createdAt` (a reused ID is left alone).

- **Mail** (`services/mailService.js`, optional): `app.js` calls `configure(readMailConfig())`; `isEnabled()`,
  `link(path)` (always `PUBLIC_URL` + path, never the `Host` header), `send()` (awaits, rejects), `deliver()`
  (background, never rejects: use it in requests), `summary()` (Admin → Settings → General → Mail, no password).
  nodemailer pool, 4 mails a minute. Templates in `services/mailTemplates.js` (`{ subject, text, html }`, values
  escaped, no images; footer: "Automatic message, please don't reply. Questions: <MAIL_REPLY_TO>"). Colors follow
  Admin → Appearance: `accountEmail.mailContext()` passes the light palette as inline styles and the dark one as a
  `prefers-color-scheme` block (`mailTheme(mode)`, tokens from `paletteService`). Views get `mailEnabled`. Tests pass a fake `{ sendMail: jest.fn() }` as `transport`.
- **Account email** (`services/accountEmail.js`, `controllers/accountEmailController.js`,
  `routes/accountEmailRoutes.js`): `PUT /api/user/email` (current password; stored unconfirmed, a confirmation link is
  mailed, the old confirmed address gets a notice), `POST /api/user/email/resend` (3 an hour), `/verify-email/:token`
  (`views/verify-email.ejs`: GET only asks, POST confirms, so mail scanners don't use links up; open on a private
  instance through `requireLogin` `OPEN_PREFIXES`), `POST /api/admin/mail/test`. Only a confirmed address
  (`users.emailVerifiedAt`) will get reset mails; one account per confirmed address (ignoring case). Admin → Users
  changing an address makes it unconfirmed. Tokens: `models/UserToken.js` (`create` returns the token once and cancels
  the user's older ones of that purpose, `find`, atomic `consume`, `cancel`, `countRecent`, `deleteExpired`).
- **Sign-up with mail on**: email required, `users.pendingConfirmation = 1`, no login until confirmed (login and
  `POST /register` render `views/check-inbox.ejs`; `POST /register/resend` answers the same for every username,
  `signupResendLimiter`); `accountEmail.isWaitingForConfirmation(user)` (false once mail is off); never-confirmed
  accounts are deleted after 7 days (5:00). An address another account confirmed is refused at sign-up. Confirming
  the sign-up (the POST) logs the account in (`signedUp` in `confirmVerification`); confirming a changed address doesn't.
- **Forgot password** (`services/passwordReset.js`, `controllers/passwordResetController.js`,
  `routes/passwordResetRoutes.js`; 404 while mail is off): `/forgot-password` (username or confirmed address; same
  page for any input, `forgotPasswordLimiter` 5/15 min per IP + 3 mails/hour per account), `/reset-password/:token`
  (`views/reset-password.ejs`; GET shows the form, POST checks the password before using the link, 30 minutes, then
  logs in). Every new password (reset, Settings, Admin → Users, CLI) goes through `afterPasswordChange(userId, keepReq)`:
  raises `users.sessionVersion`, ends reset links, mails "password changed".
- Login, registration and setup log in through `services/loginSession.js` `startSession(req, user)`: a new session
  ID (`session.regenerate`), so an ID known before logging in never becomes a logged-in session. It stores the
  account's `sessionVersion`; `attachUser` logs out sessions with an older one (`isOutdated`; none stored = 0). Controller tests use
  `mockSession()` from `tests/setup/testHelpers.js` (`createMockRequest` has one by default).
- Logout is `POST /logout` (the user menu's form), so another site or a prefetched link can't log anyone out;
  `GET /logout` shows `views/logout.ejs` ("Log out?") for old bookmarks.
- Login keeps `?next=` (a hidden field) and returns there; `safeNext()` in `controllers/authController.js` allows
  only paths on this site. Login, register and setup share `public/css/auth.css` (`.auth-card`).

## First admin and the admin CLI

- **`services/setupService.js`**: while no admin exists, `start()` (called after `listen`) logs a one-time code
  (Crockford base32, `XXXX-XXXX-XXXX`). `/setup` (`routes/setupRoutes.js`, `views/setup.ejs`) takes the code, a
  username and a password (min 8) and creates the admin in a transaction that re-checks for an existing admin. After
  that `/setup` is a 404 for good; a restored backup with an admin never shows it.
- **`npm run admin`** (`scripts/admin.js`; in Docker `node scripts/admin.js`, the image has no npm; logic in `services/adminCommands.js`): `create`, `promote`, `reset`,
  interactive or with arguments, works with piped input (`docker compose exec`). Audit-logged with `via: 'cli'`.

## Database

- `config/database.js` opens `DB_PATH`, applies `config/dbSetup.js` (WAL, `busy_timeout = 5000`, foreign keys), and
  runs all migrations. Migrations that need tests live in `config/migrations.js` (`migrateUserRoles`,
  `migrateAnalyticsShareLinks`, `migrateQuarantine`, `migrateDropNotifications`, `migrateReports`,
  `migrateAnalytics`, `migrateTags`, `migrateIpHashes`, `migrateTeams`, `migrateFileOwners`, `migrateSlugCase`,
  `migrateItemPrivacy`, `migrateAccountEmail`, `migrateNotifications`); they're idempotent
  and also build the matching tables in `tests/setup/testDatabase.js`. Everything else is mirrored by hand there
  (bio pages included). `tests/unit/config/freshDatabase.test.js` opens a brand-new database in its own process.
- **Synchronous API**: `db.prepare(sql).get/all/run()`; only bcrypt is async.
- Migration pattern: `CREATE TABLE IF NOT EXISTS`, check `PRAGMA table_info` before `ALTER TABLE`,
  `CREATE INDEX IF NOT EXISTS`.
- Backups: `ScheduledTasks.backupDatabase()` uses `db.backup()` (consistent online copy) into `BACKUPS_DIR`, 30-day
  retention. It's async; callers await it or `.catch()` it.

### Key tables

- **users**: `isAdmin`, `isBanned`, `role`, `email`, `emailVerifiedAt` (NULL = unconfirmed; unique NOCASE index over
  confirmed addresses), `sessionVersion` (raised by a new password), `pendingConfirmation`, `lastActive`
- **user_tokens**: one-time mail links: `userId` (CASCADE), `purpose` (`verify_email` / `reset_password`), `tokenHash`
  (SHA-256, unique), `email` (the address a verification confirms), `expiresAt`, `createdAt`, `usedAt` (also set when
  cancelled)
- **urls**: `slug`, `longUrl`, `creatorId` (→ users, SET NULL), `clicks`, `maxUses`, `expiresAt`, `activateAt`,
  `deactivateAt` (datetime-local + `:00.000Z`, no timezone conversion), `password` (bcrypt), `isBlocked`, `isQuarantined`,
  `isPrivate`
- **pastes**, **files**, **bundles** (+ `bundle_items`): same access fields as urls, `isQuarantined` included. Every
  owner column is nullable with ON DELETE SET NULL (`files.userId` since `migrateFileOwners`, a table rebuild).
  Pastes use `userId`/`views`/`maxViews`, files `userId`/`downloads`/`maxDownloads`/`size`
- **analytics_events** (every type): one row per visit, `targetType` + `targetId`, `subTargetId` (a bundle item click;
  NULL for everything else), `timestamp`, `ipHash` (keyed hash, never raw IPs), `referrer`, `userAgent`, `browser`, `os`,
  `device`, `country`. Delete triggers remove an item's events (and a bundle item's clicks). (Replaced `analytics`,
  `bundle_analytics`, `bundle_item_analytics`, `paste_analytics` in `migrateAnalytics`.)
- **tags** (lowercase, `UNIQUE(userId, name)`) and **taggables** (every type): `tagId` + `targetType` + `targetId`.
  Deleting a tag removes it everywhere (foreign key); `trg_taggables_delete_*` triggers remove an item's tags. (Replaced
  `url_tags`, `paste_tags`, `file_tags` in `migrateTags`, which also dropped the old table-wide `UNIQUE(name)`.)
- **reports** (every type): `targetType` + `targetId`, `reporterIpHash`, `reason`, `description`, `status` (`pending` /
  `reviewed` / `blocked` / `dismissed`), `reviewedBy`. A unique index allows one report per IP per item; triggers
  delete an item's reports when the item is deleted (no foreign key can point at four tables). Only **pending**
  reports are counted. (Replaced `url_reports` / `bundle_reports` in `migrateReports`.)
- **analytics_shares**: share links for any type: `targetType` + `targetId`, `createdBy`, `tokenHash` (SHA-256,
  unique), `label`, `expiresAt`, `viewCount`, `lastViewedAt`
- **notifications**: one row per event for a user, both the in-app list and the mail queue: `event`, `targetType` +
  `targetId` (no foreign key), `payload` (JSON, what the text needs), `inApp`, `mailState` (`none` / `pending` / `sent`
  / `skipped`), `mailAfter`, `dedupeKey` (unique), `readAt`, `mailedAt`. **notification_preferences**: only what a
  user changed (`userId`, `event`, `inApp`, `mail`). `users.notificationKey`: the key in unsubscribe links.
- **audit_logs**: append-only; `action`, `category` (`AUTH`, `ADMIN_ACTION`, `ACCOUNT_CHANGE`, `SECURITY`), target,
  IP, user agent, JSON `details`

## Features

### Access checks (every content type)
- Look content types up with `contentType()` / `isTypeEnabled()`, never `CONTENT_TYPES[type]` with a type from the
  request: they check own keys, so `constructor` or `__proto__` is unknown, not `Object.prototype`.
- `services/contentTypes.js`: registry of the types sharing the short-link machinery (`url`, `bundle`, `paste`,
  `file`): table, owner/used/limit columns, feature switch, quarantine/alwaysRemember flags, public/info
  paths. Shared services take a type name and look the rest up here.
- `services/accessService.js` is the one access check. Statuses in order: `login_required` / `not_found` (private
  items) → `blocked` → `scheduled` → `expired` → `limit_reached` → `quarantined` → `password_required` → `active`.
  - Public routes: `checkAccess(req, type, record)` (reads the user, session unlocks and `?confirmed=1`), then
    `sendAccessDenied(req, res, type, record, result)`: blocked 403, scheduled 404 (`views/scheduled.ejs`),
    expired/limit_reached 410, quarantined → `views/quarantine.ejs`, password → `/unlock/:type/:slug`,
    login_required → `/login?next=…`, not_found → `sendNotFound`. Unlock pages call `sendIfUnavailable()` first.
  - An unknown slug on a public route answers `sendNotFound(req, res)` (`middleware/notFound.js`, also the app's 404
    handler), never its own message: a private item and a missing one must look the same.
  - `recordStatus(type, record)` is the record-only part (blocked … quarantined); info pages and the bio page use it with
    `isLive(status)`. `statusSql(type)` computes the same in SQL for list filters; a test keeps the two identical.
  - List pages attach `accessStatus` with `withAccessStatus(type, rows)`; templates show it via
    `partials/status-badge.ejs`. Never recompute a status in a template.
  - Dates without a timezone are UTC (as SQLite reads them); SQL compares with `julianday()`.

### Private items (every content type)
- `isPrivate` (0/1) on urls, bundles, pastes and files (`migrateItemPrivacy`, which also turned the files' old
  `sharingMode: 'restricted'` into private and dropped `sharingMode` / `allowedUsers`). Private = only people
  `canView()` allows (owner, the item's team, site admins), when logged in. No role permission; anonymous items can't
  be private (`readSettings` refuses, 400).
- `accessService.privateStatus(type, record, user)`: null, `login_required` (no user) or `not_found`. Checked first in
  `evaluate()`. Routes without `checkAccess` use `sendIfPrivate(req, res, type, record)` (info pages) or
  `privateStatus` directly (QR codes and `POST /api/reports` answer like an unknown item, for visitors too). The bio
  page leaves private links out; `itemShare` gives them no preview.
- Set through `services/itemSettings.js` (`isPrivate`: `'1'`/`'on'`/`true`, else 0; on update only when sent). UI:
  the create page's Public / Private chip (`[data-private-toggle]`, logged-in users only), `partials/private-field.ejs`
  in every edit form (dashboard modals, paste editor, Admin → Items), `partials/private-fact.ejs` on public pages,
  `partials/private-badge.ejs` on list rows, `@private` / status `private` in `itemList`.
- Bulk import reads `isPrivate` (6th CSV/text column, JSON field; yes/no words or a boolean, anything else refuses
  the file: `ImportExportService.readPrivate`); exports write it (CSV `Private` Yes/No, JSON `isPrivate`).

### Item settings (every content type)
- `services/itemSettings.js` `readSettings(type, body, { user, existing })` reads expiry, schedule, usage limit,
  password and private from every create and update handler. Create: all settings (null when not sent), plus the anonymous expiry
  cap from the registry (`anonymousExpirySetting`). Update (`existing`): only what is sent; empty removes, a new value
  replaces, the stored value sent back is unchanged (the paste/file forms show the expiry as a date only).
- Accepted names: `expirationDays` (days) or `expiresAt` (date); `activateDateTime`/`activateAt`,
  `deactivateDateTime`/`deactivateAt`; the type's limit (`maxUses`, `maxViews`, `maxDownloads`). Dates are stored as ISO
  UTC (zone-less input is UTC). Unreadable values throw `SettingsError` (400).
- Password: `''` or absent keeps it, `null` or `removePassword` removes it, stored trimmed. Unlock also accepts the
  password as typed (links stored it untrimmed before).
- Slug (`slug` or `customSlug`): on create the chosen one or a random one, always in `values.slug`; on update only a
  different one (a new case is enough). Read last, so nothing is awaited between its check and the insert.
- It also returns `uses` (password / scheduling / custom slug newly set) for `permissionGate.deniedPermission`.

### Slugs (every content type)
- `services/slugService.js`: `problem(slug)` (1–20 of `[A-Za-z0-9_-]`), `isTaken(type, slug, { exceptId })`,
  `find(type, slug)`, `generate(type)` (5 random characters), `resolve(type, requested)` (throws `SlugError`, 400),
  `logChange(req, type, item, slug)` (`CHANGE_SLUG`; an admin action when a site admin changes someone else's item).
- Unique **per type** (`/s/thing` and `/b/thing` can both exist) and **ignoring case**: every lookup by slug uses
  `COLLATE NOCASE` (models' `findBySlug`, `slugService.find` for unlock and QR codes), backed by a unique NOCASE index
  per table (`migrateSlugCase`; slugs that already differ only in case are named in a warning and that table goes
  without the index). The case as typed is kept.
- Choosing one needs the `customSlugs` role permission (off for `anonymous` by default); bulk import too. Renaming
  breaks the old address (no redirects).
- UI: `partials/slug-field.ejs` (the create page's "Short link" field per mode, host + prefix) and
  `partials/slug-edit-field.ejs` (edit forms: dashboard modals, paste editor, Admin → Items; read-only without the
  permission, so the stored slug is sent back unchanged).

### Password unlock (every content type)
- One page and route: `GET/POST /unlock/:type/:slug` (`controllers/unlockController.js`, `routes/unlockRoutes.js`,
  `views/unlock.ejs`). The old `/unlock/:slug`, `/unlock-bundle|paste|file/:slug` answer 308 to the new address.
- Session (`services/unlockService.js`): `session.unlocked[type]` (remembered IDs) and `session.unlockOnce`
  (`{ type, id }`, used up by the next visit; for a file that is the download: `/f/:slug` checks with
  `checkAccess(…, { keepOnce: true })`). "Remember" is a checkbox, except bundles (`alwaysRemember`): their
  item links (`/bt/:itemId`) need the unlock to last.
- A wrong password answers **401**: the limiter counts only failed attempts (10 per visitor and item, 30 per visitor,
  15 min), separate from the login limiter. A lockout shows the unlock page (429) and logs one `UNLOCK_LOCKOUT`.

### Short links
- `POST /create` (form), `GET /s/:slug` redirect with analytics, `/info/:slug` public preview.
- Admin → Items filter (`?status=`, `@status:`): active, blocked, expired, scheduled, max-uses (= `limit_reached`),
  quarantined, plus anonymous, password-protected and private; for every type.
- Anonymous links always expire within `anonymous.urlExpirationDays`; expired anonymous content is deleted nightly
  (4:00), registered users' after `retention.expiredGraceDays` (the "Deletes in Nd" badge on links and pastes:
  `services/retentionService.js` `deletesInDays`, shown by `partials/deletion-badge.ejs`).
- URL prefill (`middleware/prefill.js`, before the routes): `/https://example.com/a?b=1`, `/example.com/a` (first
  segment a host name, not a file name like `xmlrpc.php` or `index.html`) or an encoded link opens the create page (`/`) with it in the Link tab; a merged `https:/` is
  repaired. Only http(s), at most 2048 characters; LinkSnip's own paths never match.
- Bare slugs (`routes/bareSlugRoutes.js`, mounted last, right before the 404): `/:slug` answers 302 to the item's
  public address, trying the enabled types in registry order (link first). Items `privateStatus` refuses are skipped,
  so they 404 like an unknown slug; the target route checks everything else. Any route above it wins.
- Create page (`views/index.ejs`, `public/css/create.css`, `public/js/create.js`): logged-in users get a plain
  "Create" page, visitors the hero. Modes Link / Text / Bundle / File are `[data-section]`s; a chip `[data-chip]` opens
  the `[data-panel]` of the same name in its section (`data-format` says how its value reads on the chip). Chips the
  role lacks are disabled. Links post the form; pastes, bundles and files go to their APIs. Schedules are typed in
  local time and sent as UTC. The limit line comes from `limits`.
  The success box has Copy and Open (new tab): a link opens its info page (`success.openUrl`), the other types the
  address they copy (`showSuccess(label, url, openUrl = url)`).

### Pastes
- `/p/:slug`, `/p/:slug/raw`, `/p-info/:slug`, editor `/pastes/:id/edit` (app page of section cards with a save bar,
  `public/js/paste-edit.js`; Back goes to the team dashboard for a team paste), API `/api/pastes`. Model `models/Paste.js`,
  controller `controllers/pasteController.js`.
- EJS-escaped plain text (`<%= %>`, never `<%-`), `language` is only a label. Line-number gutters via
  `public/js/lineNumbers.js` on textareas with `data-line-numbers`.
- Size limit `pastes.maxSizeKB`; anonymous expiry `anonymous.pasteExpirationDays`.

### Files
- Upload `POST /api/files/upload` (permission `uploadFiles`, `uploadLimiter`), preview `/f/:slug`, download
  `/f/:slug/download`. `GET /api/files/:id` (who may edit it) gives the dashboard's edit form the settings
  (`isPrivate` included), tags and `hasPassword` (never the hash).
- `middleware/fileUpload.js` builds multer per request: byte limit = min(role `maxFileSizeMB` capped by
  `files.globalMaxFileSizeMB`, remaining `storageQuotaMB`). Oversized uploads are cut off while streaming (413);
  `unlimited`/admins bypass both.
- All `/f/*` responses send `X-Content-Type-Options: nosniff`; downloads also `Content-Security-Policy: sandbox`
  and are always attachments. Any file type is allowed.
- Admin → Items (type Files) can block/unblock (blocked → 403) and delete (the upload too).

### Bundles and bio pages
- Bundles: `/b/:slug` launcher, `/bt/:itemId` per-item tracking redirect (checks the bundle's access).
  `Bundle.replaceItems` updates items in place: an item whose URL stays keeps its ID and click history.
- Bio pages: `/bio/:username` public, `/bio/settings`. Hidden (404) when the owner's role lacks `bioPage`. A link on
  the page shows its label (`bio_page_urls.label`, `PUT /api/bio/urls/:urlId/label`, `BioPage.setUrlLabel`), else the
  destination's domain. Social icon names are `[a-z0-9-]` only (they become part of an image address). In the
  settings, profile and social links are saved with the save bar (it sticks to the window while something is
  unsaved); the link checkboxes save right away (`POST /api/bio/urls/:id/toggle`).

### Tags (every content type)
- `models/Tag.js`: `forItem(type, id)` and `setForItem(type, id, names)` (replaces; an empty list removes all). Tags
  always belong to the item's **owner** (looked up through the registry), also when an admin edits it; an item
  without an owner gets none. Models attach `tags` to every row they return (`Bundle` included).
- Handlers: create sets tags when sent; update changes them when `tags` is sent (`''` removes them all). Gated by the
  `tags` permission through `permissionGate.tagsChanged`.
- `/tags` and `/tags/:id/analytics` count every type whose feature is on (`enabledTypes()` in `contentTypes.js`):
  `Tag.getAllWithStats`, `Tag.itemsFor`, `Tag.dailyVisits`. Visits are analytics events (bundle item clicks left out).
- Dashboard: a tag filter next to the search (several tags: `?tag=a&tag=b`, `&match=all` for items with every one;
  `itemList.list({ tags, tagMatch })`, `Tag.withItemCounts` for the counts); every row shows `partials/tag-chips.ejs`. Import/export stays
  link-only.

### Dashboard
- `/dashboard` (`controllers/dashboardController.js`, `views/dashboard.ejs`, `views/partials/dashboard-results.ejs`,
  `public/css/dashboard.css`, `public/js/dashboard.js`): links, bundles, pastes and files in one server-side list,
  `services/itemList.js` `list({ scope, types, type, search, tags, sort, limit, page })` (the same query as Admin →
  Items; `counts` per type for the pills). Files only for roles with `uploadFiles` (personal) or on a team dashboard.
- One toolbar: live search (debounced), tag, sort; type pills; 25/50/100 per page. The results are fetched from
  `/dashboard?…&partial=1` (renders only `partials/dashboard-results`) and swapped in; the address bar follows.
- Dense rows (the `items.css` rows of Admin → Items; two lines below 768px): copy short link, analytics, and a ⋯ menu
  (info page, QR, move to/out of a team, edit, delete). Edit: links, bundles and files in modals (`GET /api/urls/:id`,
  `/api/bundles/:id`, `/api/files/:id`, all with tags), pastes on their editor page. Select mode deletes any mix of
  types (bulk endpoints for links, bundles, pastes; files one by one).

### Analytics and share links
- `features.analytics` (default on) off: `AnalyticsService.record` returns early (no event, no country lookup, no
  geo download), the analytics routes, tag analytics and share links 404, their buttons, the Admin sidebar entry and
  the Overview visits tile are hidden. Recorded events are kept; item counters keep counting. `docs/PRIVACY.md`
  (what is stored, how long; `tests/unit/docs/privacy.test.js` checks the settings it names exist).
- Chart.js is served by LinkSnip (`routes/vendorRoutes.js`: `/vendor/chart.umd.js` from the `chart.js` dependency);
  no page loads it from a CDN (a test checks). `public/js/analytics.js` draws the charts from `#analyticsData` (JSON).
- One page for every type: `/analytics/:type/:id` (owner/admin, permission `analytics`, the type's feature on), JSON
  at `/api/analytics/:type/:id`. `views/analytics.ejs` draws `partials/analytics-summary.ejs`; `pageData()` in
  `controllers/analyticsController.js` is shared with `/stats/:token`. Old per-type addresses redirect.
- Recording: `AnalyticsService.record(req, type, id, subId)` on link redirects, bundle launches, bundle item clicks
  (`subId` = the item), paste views and file downloads. `models/AnalyticsEvent.js` reads: `getSummary(type, id)`
  (same fields for every type: `total`, `uniqueVisitors`, `byDate`, breakdowns), `getItemClicks(bundleId)`,
  `getTopUrls`, `deleteOlderThan(days)` (nightly when `retention.analyticsDays` is set; item counters such as `clicks`
  are not affected). Summaries count only events without `subTargetId`.
- Share links (`controllers/analyticsShareController.js`): `POST/GET /api/share-links/:type/:id`,
  `DELETE /api/share-links/:id`, public `GET /stats/:token` (read-only `analytics.ejs` with `readOnly: true`,
  `noindex`). The token is shown once; only its hash is stored. Limited by `shareLinksPerUrl` (per item).
  Admin → Analytics Shares.
- Countries: `services/geoService.js` `lookupCountry(ip)` reads the local DB-IP Lite file (`paths.GEO_DB_PATH`,
  `DATA_DIR/geo`, via `mmdb-lib`; IPv4-mapped IPv6 is looked up as IPv4). No visitor IP leaves the server.
  `update()` downloads the monthly file (at startup and daily at 5:45; only a valid country database replaces the
  file). `geo.enabled` false: no lookups, no downloads. The analytics country table credits DB-IP (CC BY 4.0).
  Tests build small `.mmdb` files with `tests/setup/mmdbWriter.js`.
- The visitor IP is `req.ip` (resolved through `TRUST_PROXY`), never a raw `X-Forwarded-For` header.
- Link preview bots (`services/linkPreviewBots.js` `isPreviewBot(req)`, by user agent: WhatsApp, Telegram, Slack, …)
  are not visits: public routes count no click/view/download for them, `AnalyticsService.record` skips them, they get
  no paste content (`/f/:slug/download` redirects them to `/f/:slug`), and `res.locals.previewBot` (`brandingLocals`)
  makes pages leave out the favicon, logo and other `<img>`s, so a chat preview has no picture to borrow.
- Chat previews: shared pages pass `share` (`services/sharePreview.js`: `itemShare(type, record, { baseUrl, path,
  facts })`, null for a locked or not-active item; `share()` for the bio page) to `partials/head`, which writes
  og:description / og:url from it (else the site tagline). Metadata only, never content; never an `og:image`.

### QR codes (every content type)
- `GET /qrcode/:type/:slug` (PNG, `?format=svg`, `?theme=dark`), `/qrcode/:type/:slug/download` (attachment
  `qrcode-<type>-<slug>`), `/api/qrcode/:type/:slug/dataurl` (`{ dataURL, target }`), in
  `controllers/qrcodeController.js`, behind `features.qrCodes` and the type's own switch. Links encode their info
  page (a safety preview), the other types their public page.
- Always by slug, never by ID: the old `/qrcode/:id` and `/qrcode/bundle/:id` let anyone read every slug by counting
  IDs, so they were removed (not redirected: a redirect would reveal the slug too).

### Appearance (branding and palettes)
- Admin → Appearance (`/admin/appearance`, `controllers/brandingController.js`, `views/admin-appearance.ejs`,
  `public/js/appearance.js`): `branding.name`, `branding.tagline`, `branding.darkPalette`, `branding.lightPalette`
  (settings.json; schema `editor: 'appearance'` keeps them out of the Settings form) via `PUT /api/admin/appearance`
  (checks the palette exists and has the right mode; logs `UPDATE_SETTINGS`), logo and favicon via
  `POST|DELETE /api/admin/branding/:asset` (`UPDATE_BRANDING`).
- `services/paletteService.js`: palettes in Omarchy's `colors.toml` format (`mode`, `accent`, `background`,
  `foreground`, `red`, `yellow`, optional `name`). Built in: `config/palettes.js` (LinkSnip Dark/Light and palettes
  inspired by Omarchy's themes; credited in the README). A test requires every built-in palette to need no
  adjusting. `tokens(palette)` maps one to the theme
  colors: surfaces are mixed from background and foreground, text colors are nudged (same hue) to 4.5:1 (7:1 for
  foreground), a red/yellow that isn't red/warm is taken from the palette's other Omarchy colors (`extras`: orange,
  bright_red, …) or else LinkSnip's; `report()` explains each change in the editor. Badge text on a status tint gets
  its own tokens (`--status-active-text`, `--status-warning-text`, `--status-error-text`: a shade of the signal
  color where the tint would drop it below 4.5:1; `statusContrast.test.js` checks every built-in palette). Text on a
  `--status-*-bg` uses them, never `--primary` / `--destructive` / `--warning` directly. `themeCss()` serves both as `/theme.css`
  (`:root` = dark, `html[data-theme="light"]`), linked as `/theme.css?v=<hash>` (cached for good). An unknown or
  wrong-mode palette id in settings.json falls back to the default with a warning; `services/color.js` does the math.
- `services/brandingService.js`: logo/favicon in `DATA_DIR/branding/` (`paths.BRANDING_DIR`; PNG/JPG/WebP/SVG, ICO
  for the favicon, 1 MB, sniffed by content; SVG without scripts, served with a sandbox CSP), `locals()` →
  `res.locals.branding` `{ name, tagline, logoUrl, faviconUrl, themeUrl }` from `brandingLocals`
  (`middleware/viewLocals.js`, mounted with `routes/brandingRoutes.js` right after `express.static`, so setup and error
  pages have it). Show the name with `partials/brand.ejs`; "Powered by LinkSnip" in the footer stays.
- Custom palettes: `DATA_DIR/palettes/<id>.toml` (`paths.PALETTES_DIR`, same format; file name = id, can't reuse a
  built-in id). Re-read at most every 2 s (`reload()` right after a write); a broken file is skipped, warned once and
  listed by `problems()` on the Appearance page. `createPalette` (id from the name: `company-blue`, `-2`, …),
  `updatePalette`, `deletePalette` (built-in 403, unknown 404, in use as dark/light palette 409 for delete or a mode
  switch), `report()` (what `tokens()` adjusted, for the editor). API: `POST /api/admin/palettes`,
  `PUT|DELETE /api/admin/palettes/:id`, `POST /api/admin/palettes/preview` (tokens + adjustments, saves nothing);
  audit `CREATE_PALETTE`, `UPDATE_PALETTE`, `DELETE_PALETTE`. Editor: `public/js/paletteEditor.js`.
- The off-site backup copies `data/branding/` and `data/palettes/` too.

### Teams
- Tables (`migrateTeams`): `teams`, `team_members` (`owner` / `admin` / `member` / `viewer`), `team_invites` (one pending
  per person and team); `teamId` (NULL = personal, ON DELETE CASCADE) on urls, bundles, pastes, files and tags. A
  trigger promotes the longest-standing admin (else member, else viewer) when a team loses its last owner.
- `services/teamService.js` holds the rules (throws `TeamError` with an HTTP status): owners manage anyone and give any
  role; admins manage members and viewers, up to admin; the last owner can't be demoted, removed or leave; site admins
  act as owners; outsiders get 404. Creating a team needs `createTeams` (role permission); `features.teams` switches
  it all off. Deleting a team needs its exact name and removes its items and uploads.
- `models/Team.js` (SQL), `controllers/teamController.js` + `routes/teamRoutes.js`: `/teams`, `/teams/:id`,
  `/admin/teams`, `/api/teams…`, `/api/team-invites/:id/accept|decline` (DELETE = revoke). Audit: `CREATE_TEAM`,
  `RENAME_TEAM`, `DELETE_TEAM`, `INVITE_TEAM_MEMBER`, `REVOKE_TEAM_INVITE`, `ACCEPT_TEAM_INVITE`,
  `DECLINE_TEAM_INVITE`, `CHANGE_TEAM_ROLE`, `REMOVE_TEAM_MEMBER`, `LEAVE_TEAM` (a site admin outside the team:
  `ADMIN_ACTION`, else `ACCOUNT_CHANGE`).
- Invites show on the dashboard (`partials/team-invites.ejs`).
- Team items: `itemPermissions` decides by team role (viewer: view; member: view + edit what they created; admin,
  owner: edit all; a creator who left loses access). `canMoveToTeam` (own personal item, member or above) /
  `canMoveFromTeam` (owners and admins; back to the creator): `POST /api/items/:type/:id/team { teamId | null }`
  (`MOVE_ITEM_TO_TEAM` / `MOVE_ITEM_FROM_TEAM`), tags follow (`Team.moveItem`).
- Creating: every create handler reads `teamId` through `teamService.teamForNewItem` (member or above; 400 while
  `features.teams` is off). The create page's "Create in" select (`res.locals.writableTeams`, `?team=` preselects).
- Lists take a scope (`services/itemScope.js`): a user ID / `{ userId }` = personal items only (`teamId IS NULL`),
  `{ teamId }` = the team's (`scopeCondition(type, scope, { alias })`). `/dashboard?team=:id` shows a team (rows carry
  `canEdit`, `canMoveIn`, `canMoveOut`).
  Team items count toward their creator's limits and storage quota. Tags of team items are the team's
  (`tags.teamId`, `Tag.forTeam`). Bio pages, import/export and `/tags` stay personal.

### Reports and quarantine
- Every type is reportable: `POST /api/reports` `{ type, id, reason, description }` (`controllers/reportController.js`,
  model `models/Report.js`). Only live items (`isLive`), the type's feature must be on, one report per IP. Owners may
  report their own items. Pages add a `[data-report-button]` (text in `[data-report-label]`) and
  `partials/report-modal.ejs` (`{ type, id, noun }`, loads `public/js/report.js`; the reasons come from
  `app.locals.reportReasons`).
- `services/moderationService.js`: after a report, `afterReport(type, id, req)` quarantines the item once
  its pending reports reach `moderation.reportThreshold` (0 = off). Owners who are admins or whose role has
  `skipAutoModeration` are exempt. `setBlockedFromReport` and `banOwnerFromReport` back the per-report admin
  actions; banning blocks everything the owner has (links, bundles, pastes, files).
- Quarantined items show visitors `views/quarantine.ejs` first (the `quarantined` access status); "Continue anyway"
  (`?confirmed=1`) is remembered in `req.session.quarantineAck`. The warning comes before the password prompt.
- Admin → Reports (`?type=all|url|bundle|paste|file&status=…`) lists quarantined items on top.
  `POST /api/admin/moderation/:type/:id/block` (hard block, reports → `blocked`) or `/clear` (reports → `dismissed`,
  warning lifted). Per report: `PUT /api/admin/reports/:id` (`{ action: 'block'|'unblock' }` or `{ status }`),
  `DELETE /api/admin/reports/:id`, `POST /api/admin/reports/:id/ban-user`.

### Notifications
- `services/notificationEvents.js`: the events (`report_received`, `quarantined`, `quarantine_cleared`, `blocked`,
  `unblocked`, `account_banned`, `expires_soon`, `expired`, `limit_reached`, `deleted_by_cleanup`, `team_invited`,
  `team_role_changed`, `team_removed`, `team_deleted`): group, label, defaults (in-app on for all, mail for what needs
  action), `toggleable` (the ban isn't), `immediate`, `text(payload)` / `path(payload)` (`describe()`).
- `services/notificationService.js`: `notify(userId, event, { type, id, payload, actorId, dedupeKey })` (never throws;
  nothing for the actor themselves, banned users get only the ban, nothing while `features.notifications` is off),
  `notifyItemOwner(type, item, event, …)` (owner from the registry; payload `item` from `itemPayload`),
  `afterUse(type, id)` (after every click/view/download counter: `limit_reached` once per limit),
  `dropReportNotices` (a quarantine replaces unsent `report_received`), preferences, unsubscribe links
  (`/notifications/unsubscribe/:key/:event`, `all` for every mail), `sendDue()` (every minute: one mail per user once
  a row is due after `notifications.mailDelayMinutes`; rows already read on `/notifications` are `skipped`; a failed
  mail stays pending), `cleanup()` (rows read 30+ days ago). Model `models/Notification.js`.
- Hooks: report controller, `moderationService`, `adminItemController` (block/unblock), Admin → Users ban,
  `teamService` (invite, role, remove, delete), `ScheduledTasks.notifyLifecycle()` (hourly: `expires_soon`,
  `expired`), `cleanupInactiveUrls` / `cleanupExpiredFiles` (`deleted_by_cleanup`). A new event: add it to the
  registry, call `notify`/`notifyItemOwner` where it happens.
- UI: `/notifications` (`controllers/notificationController.js`, `views/notifications.ejs`; opening it marks the shown
  rows read, which cancels their mail), sidebar entry with `notificationsUnread` (viewLocals; a dot on the top bar's
  menu button), Settings → Notifications (`#notifications`, `public/js/notificationSettings.js`,
  `PUT /api/user/notification-preferences`), `views/notifications-unsubscribe.ejs` (GET asks, POST unsubscribes; also
  RFC 8058 one-click; open on private instances). Mails: `mailTemplates.notifications`, with `List-Unsubscribe`.

### Rate limiting (`middleware/rateLimiter.js`)
- Creation limits come from the role and are read per request: `createRoleLimiter(limitName, { prefix, noun })` →
  `createUrlLimiter` (urlsPerHour), `createPasteLimiter`, `createBundleLimiter`, `bulkImportLimiter` (importsPerHour),
  `uploadLimiter`. Keyed per user ID, or per IP for visitors. `null` skips the limiter.
- `createGlobalLimiter()` (1000 per 5 min per IP) is mounted in `createApp.js` after the health check and static files:
  every dynamic route is under it. The account routes that check the current password use `authLimiter` too.
- Fixed infrastructure limiters: `redirectLimiter` (1000/15 min per IP), `authLimiter` (10/15 min, failed attempts
  only; also used for `/setup`), `apiLimiter` (200/15 min, admins skip), `createUnlockLimiter()` (see Password unlock).

### Admin
- `/admin` is the Overview (`controllers/adminOverviewController.js`, `services/adminOverview.js` `summary()`: counts
  per enabled type with live / new this week, users, teams, storage, visits this week vs the week before, pending
  reports and quarantined items, the 8 newest audit entries, version and the newest nightly backup).
- `/admin/items` (Admin → Items, `controllers/adminItemsController.js`, `views/admin-items.ejs`,
  `public/js/adminItems.js`): links, bundles, pastes and files in one list (`services/itemList.js` `list()`, shared with
  the dashboard: one
  query per enabled type from the registry, `UNION ALL` for "all", status from `statusSql`, pending report counts,
  tags, `deletesInDays`). Type pills, search syntax (`parseSearch`: `@user:a,b`, `@user:!a`, `@anon`, `@status:`,
  `@protected`, `@private`, `@uses:>N` / `<N` / `N` (strict; `@clicks:` too), `|` for OR), status, reports, sort, date range,
  25/50/100 per page. Row actions: info, analytics, QR, edit (links: modal on `/api/urls/:id`; pastes: their
  editor), block/unblock, delete; select mode for bulk block/unblock/delete. `/admin/links`, `/admin/files`,
  `/admin/pastes` redirect to it (filters kept).
- `/admin/users` (role filter/select, **Create user** → `POST /api/admin/users`), `/admin/reports`, `/admin/analytics`, `/admin/analytics-shares`, `/admin/audit-logs` (also manual
  backup/cleanup), `/admin/settings[/:tab]` (tabs General, Features, Content, Moderation, Retention, Roles & limits: `TABS` in
  `controllers/adminSettingsController.js` maps settings.json sections to tabs, a test keeps every section on one; form
  from the schema; `PUT /api/admin/settings` validates, writes and logs `UPDATE_SETTINGS` with the diff), plus the
  roles editor on the Roles tab (`public/js/rolesEditor.js`: a column per role, one card per
  role on phones). `PUT /api/admin/roles` (edit/create), `POST /api/admin/roles/:name/reset` (built-in only),
  `DELETE /api/admin/roles/:name` with `moveTo` (a role, or `null` = clear `users.role`; users and file in one
  transaction). Each request carries `configService.rolesVersion()` (hash of roles.json): a hand edit in between
  → 409. `updateRoles` rejects unknown keys and new names outside `[a-z0-9-]`, writes the full file. Audit:
  `UPDATE_ROLES`, `CREATE_ROLE`, `DELETE_ROLE`, `RESET_ROLE`.
- Block, unblock and delete for every type (`routes/adminItemRoutes.js`, `controllers/adminItemController.js`):
  `POST /api/admin/:type/:id/block` | `/unblock`, `DELETE /api/admin/:type/:id`, `POST /api/admin/:type/bulk-block` |
  `/bulk-unblock` | `/bulk-delete` (`{ ids }`, at most 200; each item audit-logged like a single action). `:type` is `url`/`bundle`/`paste`/`file`; an unknown type or a switched-off
  feature falls through (404). Audit names stay per type (`BLOCK_URL`, `ADMIN_DELETE_FILE`, …); deleting a file also
  removes the upload. (Replaced `/api/admin/urls|bundles|pastes|files/…`.)
- A type's feature switch in shared code: `isTypeEnabled(type)` / `enabledTypes()` from `services/contentTypes.js`.

### Audit logging (`services/auditService.js`)
- `logAuth`, `logAdminAction`, `logAccountChange`, `logSecurity`. Add new action names to `ACTIONS`. `logAuth(action,
  req, username, details, userId)`: pass the user ID while logging in or registering (`req.user` isn't set yet).
- Recent ones: `PASSWORD_RESET_REQUEST`, `PASSWORD_RESET`, `PASSWORD_RESET_FAILED`, `VERIFY_EMAIL`, `SEND_TEST_EMAIL` (`EMAIL_CHANGE` for a new address), `CHANGE_SLUG`, `CREATE_USER`, `SETUP_ADMIN`, `UPDATE_SETTINGS`, `CREATE_SHARE_LINK`, `REVOKE_SHARE_LINK`, `BLOCK_FILE`,
  `UNBLOCK_FILE`, `QUARANTINE_URL` / `_BUNDLE` / `_PASTE` / `_FILE`, `CLEAR_QUARANTINE`, `UNLOCK_LOCKOUT`,
  `MIGRATE_REPORTS` (old → new bundle report IDs).

### Privacy and terms pages
- `/privacy` and `/terms` (`controllers/legalController.js`, `routes/legalRoutes.js`, `views/privacy.ejs`,
  `views/terms.ejs`, `public/css/legal.css`) are for users and visitors, built from the live settings (analytics,
  geo, retention, anonymous expiry, bio pages, reports), so they never promise what the instance doesn't do. Open on a
  private instance too (`requireLogin` `OPEN_PATHS`); linked from the footer and the register page.
- `legal.contact` (string setting, the first text field in Admin → Settings): `contactLink()` makes an e-mail a
  mailto link and an `https://` address a link; anything else is plain text. `partials/legal-contact.ejs` prints it.
- A setting or feature that changes what is stored or loaded from elsewhere must update `views/privacy.ejs` too
  (and `docs/PRIVACY.md`, the operator's version).

### Scheduled tasks (`services/scheduledTasks.js`, node-cron)
2:00 audit log cleanup (`retention.auditLogDays`) · 2:15 analytics cleanup (`retention.analyticsDays`, null = keep
forever) · 3:00 backup · 4:00 inactive content cleanup · 5:00 expired
share links and old mail links (`UserToken.deleteExpired`) · 5:30 expired files · 5:45 country database check ·
2:05 old read notifications · hourly at :10 expiry notifications · every minute notification mails.

## Docker

- `Dockerfile`: multi-stage `node:22-bookworm-slim`, build tools only in the build stage, runs as `node` (uid 1000),
  `DATA_DIR=/data`, `HEALTHCHECK` on `/healthz`. Code is root-owned; only `/data` is writable.
- `docker-compose.yml`: image `ghcr.io/d3m0nzonfire/linksnip:${LINKSNIP_VERSION:-1}` (+ `build: .`), `./data:/data`, `127.0.0.1:8081`, `restart: unless-stopped`; optional `caddy` profile with
  `docker/Caddyfile` and `DOMAIN`.
- Releases: `CHANGELOG.md` (Keep a Changelog; a section with `### Upgrading` per version; `changelog.test.js` requires
  one for package.json's version, newest first) is the source of the GitHub release notes. `docker-publish.yml` tags
  `:X.Y.Z`, `:X.Y`, `:X` and `:latest` (`tests/unit/ci/dockerImage.test.js`).
- Deploys (maintainer): a `vX.Y.Z` tag → `docker-publish.yml` → `deploy.yml` → forced-command SSH key →
  `docker/deploy/linksnip-deploy` on the server (installed by hand in `/usr/local/bin`): snapshot of DB + settings,
  build, 60 s health wait, and on failure the snapshot and the previous code are restored. Snapshots: 10 at most, 30
  days at most (`linksnip-deploy prune`, nightly cron too; `tests/unit/ops/linksnipDeploy.test.js`).
- Off-site backups: `docker/backup/linksnip-backup` (rclone; daily/monthly copies of the nightly DB backup, settings,
  roles, `deleted-accounts.jsonl`, `.env`, mirrored uploads; `restore` into an empty folder, joining the deleted-accounts
  lists of the copy restored, the newest copy and the live install). Tests: `tests/unit/ops/linksnipBackup.test.js`
  (need `rclone` + `sqlite3`; skipped locally without them, CI installs them).
- CI (`.github/workflows/ci.yml`): tests + image smoke test. `pr-status.yml` + `.github/scripts/prStatus.js` label PRs
  (`work-in-progress` / `ready-to-test` / `needs-fixes`). `docker-publish.yml` pushes to GHCR on `vX.Y.Z` tags.

## UI patterns

- **Page skeleton** (every view): `<head>` starts with `<%- include('partials/head', { title, styles: ['tables', …],
  noindex }) %>` (charset, viewport, `<title>` "title · <site name>", favicon, Geist preload, `tokens.css`,
  `/theme.css`, `main.css`, `shell.css`, the listed stylesheets, `theme.js`); page-only `<style>`/scripts follow it.
  Always pass `title` (also `null`): includes inherit the page's locals.
  After `</head>`: `<%- include('partials/layout-start', { shell, currentPage }) %>` … page content (modals and
  scripts included) … `<%- include('partials/layout-end', { shell }) %>` then `</html>` (no `<body>` tag in pages; a
  test checks this). `shell`:
  - `'app'` (logged-in work: dashboard, create, tags, teams, settings): `body.app` grid with `partials/sidebar`
    (+ Create, Dashboard, Tags, Teams, Bio page, Import/export by permission/feature, Admin for admins,
    `partials/user-menu` at the bottom) and `.app-main` (`partials/topbar` on small screens, `.page`, footer).
  - `'admin'` (every `admin-*` page, "admin mode"): the same frame with `partials/admin-sidebar`: Back to app,
    Overview, then Content / People / Insights / System groups (feature pages hidden when switched off).
  - `'public'` (item pages: info, paste, file, bundle, unlock, `/stats`; the home page of a visitor):
    `partials/header` (brand, theme button, Log in/Register or Dashboard + user menu), `.page`, footer.
  - `'standalone'` (login, register, setup, error, scheduled, quarantine, bio page): `.page` and footer; centered ones
    pass `pageClass: 'page-center'`; `bodyClass`/`bodyStyle` set `<body>` attributes (bio themes).
  `index` and `analytics` pick the shell from `user` / `readOnly`. The footer sits at the bottom of short pages
  (`.page` grows in its column). `renderPages.test.js` checks each page's frame.
- **Design tokens** live only in `public/css/tokens.css` (Geist fonts, dark `:root` + `html[data-theme="light"]`
  colors, type/spacing/radius scales). Use the variables; accent tints are `color-mix()` of `var(--primary)`
  (`--status-active-bg`, `--focus-ring`, …). Never write the accent as a hex/rgba elsewhere, and canvas code (Chart.js)
  reads the variables with `getComputedStyle`. `tests/unit/views/tokens.test.js` enforces this.
- Front-end code (`public/js`) is tested with `/** @jest-environment jsdom */` files in `tests/unit/frontend/`
  (scripts export themselves with `module.exports` when it exists, like `tagSelector.js`). Build DOM from user data
  with `textContent` / DOM nodes, never `innerHTML` with a template.
- `tests/unit/views/renderPages.test.js` renders every view for real (controller data from a seeded DB + view
  locals) and checks the skeleton; a new view needs a case there.
- Below 1024px the sidebar is a drawer opened from the top bar (`public/js/shell.js`, also the user menu; both close
  on Escape and outside clicks). Theme buttons are `[data-theme-toggle]` (with `[data-theme-icon]` /
  `[data-theme-label]` slots), wired by `public/js/theme.js`. Icons: `partials/icon` (`{ icon: 'tag' }`).
  Pages must not scroll sideways at 320px.
- `currentPage` values (marks the sidebar entry): 'home', 'dashboard', 'tags', 'settings', 'admin' (Overview), 'admin-items', 'admin-users', 'admin-analytics',
  'admin-reports', 'admin-audit-logs', 'admin-analytics-shares', 'admin-settings',
  'teams', 'admin-teams', 'admin-appearance', 'bio-settings', 'import',
  'analytics', 'info', 'notifications'.
- `views/error.ejs` takes `{ title, message, code }` (it also tolerates `statusCode` / `error.status`).
- Public item and status pages (`public/css/public-pages.css`): `.public-page` column with an `.item-card` (the short
  link as `h1.short-link` with a `[data-copy]` button, `.destination`, `.item-facts`, `.item-actions`, `.item-footer`)
  and `.status-card` for error, scheduled, quarantine and unlock. `public/js/public-item.js` handles `[data-copy]` /
  `[data-copy-from]`. Never put template values into inline handlers (`onclick="f('<%= … %>')"` was a stored XSS
  on /info): use data attributes and a script file.
- App pages made of sections (settings, bio settings, a team, import/export, tags): `public/css/sections.css`
  (`.page-narrow` / `.page-medium` column, `.section-card` with `h3` + `.section-help`, `.section-card.danger`,
  `.inline-form`, `.section-table` in a `.table-scroll`, `.save-bar`), plus a small stylesheet per page. No `<style>`,
  `style=` (CSS variables aside), inline handlers or emoji in their templates; a test checks this.
- No view or partial has `<style>`, `style=` (CSS variables aside; `layout-start`'s bio `bodyStyle` excepted),
  inline handlers, inline script code or emoji: `renderPages.test.js` checks every file. Data for scripts goes in
  data attributes or `<script type="application/json">` (escape `<`), never into script code.
- Admin pages around a table (users, reports, audit logs, analytics, analytics shares, teams):
  `public/css/admin-pages.css` (`.filter-bar.card` with `.filter-field`s, `.mini-stats`, `.attention-panel`, dense
  `.table-container` rows with `.cell-sub` second lines, `.row-actions`, `.table-footer` + `.pager`), a script per page
  (`public/js/admin-*.js`, Users: `admin.js`). Admin → Settings: `admin-settings.css` / `admin-settings.js`.
- `confirmAction(message, title, destructive, confirmLabel)` returns a Promise: always `await` it (an unawaited one is
  always truthy). Its dialog is `partials/confirm-modal.ejs`, included once by `layout-end` on every app and admin page
  (never add another). No `confirm()`, `alert()` or `prompt()` in `public/js` (`noNativeDialogs.test.js`): ask with
  `confirmAction`, report with `showToast`, and a typed confirmation (a team's name) gets its own modal. Buttons with
  `data-open-modal="id"` / `data-close-modal="id"` work on every page that loads `main.js`.
- **Dropdowns**: every `<select>` has `data-select` (a test checks views and scripts): `public/js/customSelect.js` (loaded by
  `partials/head.ejs`, with `public/css/select.css`) shows a button and a styled list and keeps the hidden native select
  in sync (picking fires its `change`; `select.value = …` and rebuilt options update the button). Options may carry
  `data-color` (hex dot) and `data-hint`; the select `multiple`, `data-placeholder`, `data-select-search`,
  `data-select-match="<hidden input id>"` (Any | All). Selects added later (swapped results, modals) are enhanced too.
- Modals: `public/css/modals.css` (loaded by `partials/head` on every page), `openModal(id)` / `closeModal(id)` in
  `public/js/main.js`; `showToast`, `apiRequest`, `setButtonLoading` there too. Structure: `.modal` > `.modal-header`,
  `.modal-body` (often the `<form>`), `.modal-footer` as siblings; the submit button sits in the footer with
  `form="<form id>"`. The `.modal` has no padding of its own, the body scrolls between header and footer.
- Password inputs with `data-toggle-password` get an eye toggle. Theme variables in `public/css/tokens.css`
  (`--primary: #34d399` dark, `#047857` light). Dark buttons need light text (`var(--foreground)`), light buttons dark text
  (`var(--primary-foreground)`).
- Permission handling redirects rather than showing error pages (non-admin on admin routes → `/`).

## Common gotchas

1. better-sqlite3 is synchronous; don't `await` queries.
2. Specific routes before parameterized ones (e.g. `/api/analytics/top` before `/api/analytics/:id`,
   `/p/:slug/raw` before `/p/:slug`).
3. Routers are mounted at `/`: a `router.use()` without a path runs for every request passing through.
   Use `router.use('/f', …)` or per-route middleware.
4. Never read settings or roles at module load; call `configService` / `RoleService` per request.
5. `req.user` can be null (anonymous). Pass `req.user || null` to `RoleService`.
6. Only pending reports count toward quarantine and the report badges. Reports have no foreign key to their item;
   the `trg_reports_delete_*` triggers clean them up. A new reportable table needs its own trigger.
7. Analytics privacy: only IP hashes, never raw IPs (audit logs are the exception, for security auditing). Hash with
   `services/ipHash.js` `hashIp()`: HMAC(`IP_HASH_SECRET`, SHA-256(ip)), so the database alone can't be reversed.
   `migrateIpHashes` rewrapped the old plain SHA-256 hashes into the same values once (`app_meta.ipHashScheme`), and
   warns at startup when the secret's fingerprint (`app_meta.ipHashKeyFingerprint`) changed.
8. CSV import uses `;` between tags, since `,` separates columns.
9. Controller tests stub `res.render`; `renderPages.test.js` renders every page once, but only with its seeded data.
   Smoke-test pages you change in a browser.
10. Use Node 22: better-sqlite3 is a native module and may not build on newer Node versions.
11. Don't check blocked/expiry/limits by hand, in JS, SQL or a template: use `accessService` (`checkAccess`,
    `recordStatus`, `statusSql`, `withAccessStatus`). Owners and admins get no bypass on public routes.
12. Don't check ownership by hand (`item.creatorId === user.id`): use `services/itemPermissions.js` `canView` /
    `canEdit(user, type, item)` (`actor(req)` when only the session is at hand). Teams extend those rules.
13. `overrides` in package.json pins minimatch and glob (pulled in by jest and nodemon, development only) to fixed
    versions. Drop an entry once jest/nodemon depend on a fixed version themselves (`npm ls minimatch glob`).

- Always kill what you are running. I want to run the service on my own
