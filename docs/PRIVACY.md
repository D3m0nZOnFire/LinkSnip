# Privacy

What a LinkSnip instance stores about the people who use it and visit it, why, for how long, and which settings
keep less. It's written for the people who run an instance. It can help with a privacy or GDPR review, but it isn't
legal advice: what you have to tell your users depends on where you are and what you use LinkSnip for.

Your users get their own version at `/privacy` (and the rules at `/terms`), linked from every page's footer. Both are
built from your live settings, so they follow what you switch on or off. Set `legal.contact` (Admin → Settings →
General) to the e-mail address or page where abuse reports and privacy requests should go. If your situation needs more
(a named controller, a legal basis, a jurisdiction), these pages are a starting point, not a replacement.

Everything lives in one place, `DATA_DIR` (the database, uploads, settings, backups). LinkSnip sends nothing about your
users or visitors anywhere: there is no telemetry, no analytics service and no update check.

## What is stored

| Data | What | Why | How long |
|---|---|---|---|
| **Accounts** | Username, e-mail address (optional) and when it was confirmed, password (bcrypt hash), role, sign-up date, last activity | Logging in, permissions and limits; with mail set up, confirming the address, password reset and notices about the account | Until the account is deleted |
| **Notifications** | Per event for a user (one of their items reported, quarantined, blocked, about to expire, expired, at its usage limit or deleted; team invites and changes): the event, the item's type and address or the team's name, when it happened, was seen and was mailed; the user's choices of what they are told; a random key for the unsubscribe links in mails | Telling owners what happened, in the app and (if they want, with mail set up) by mail | 30 days after being seen; unseen ones until the account is deleted. `features.notifications` off: nothing new is recorded |
| **Mail links** | For address confirmation and password reset links: the SHA-256 hash of the link's token, the address it confirms, when it was made, used and expires | One-time links sent by mail | A day after they expire or are used (nightly cleanup) |
| **Content** | Links, pastes, uploaded files (with their original file names), bundles, bio pages, tags, teams | What users share | Until it's deleted, or it expires (see below) |
| **Sessions** | A session ID in a cookie (`connect.sid`, HttpOnly, SameSite=Lax); in the database: who is logged in, which password-protected items were unlocked | Staying logged in | 7 days after the last visit |
| **Visits (analytics)** | Per visit of a link, bundle, paste or file (not the fetch a chat app makes to build a link preview): time, a keyed hash of the IP address, referrer, user agent (browser, OS and device read from it), country | Analytics for the item's owner | Forever, unless `retention.analyticsDays` is set; deleted with the item |
| **Reports** | Reason, the reporter's description, a keyed hash of the reporter's IP (one report per IP and item) | Moderation | Until an admin deletes it, or the item is deleted |
| **Audit log** | Security and admin events (logins, failed logins, admin actions, setting changes) with the **IP address in plain text** and the user agent | Finding out who did what after an incident | `retention.auditLogDays` (90 days by default) |
| **Rate limits** | Request counts per IP address or user | Stopping abuse and password guessing | In memory only, 15 minutes to 1 hour; gone on restart |
| **Backups** | A full copy of the database every night (`DATA_DIR/backups`) | Recovery | 30 days |
| **Deleted accounts** | Per deleted account: its ID, sign-up date and when it was deleted (`DATA_DIR/deleted-accounts.jsonl`) | Deleting the account again at startup if a restored backup brings it back | Kept, so any older backup can be restored safely |

**IP addresses.** Outside the audit log, IPs are never stored. Visits and reports keep
HMAC(`IP_HASH_SECRET`, SHA-256(IP)): enough to count unique visitors and allow one report per person, but a copy of
the database can't be turned back into addresses without the secret, which lives in `.env`, not in the database or
the backups. The audit log keeps real addresses on purpose, to investigate break-ins.

**Countries** are looked up on the server in a local copy of the DB-IP Lite database. The visitor's IP isn't sent
anywhere; only the monthly download of that file contacts db-ip.com, and it carries no visitor data.

**Mail** is off unless you set it up (`SMTP_HOST`, `MAIL_FROM`, `PUBLIC_URL`; see [DEPLOYMENT.md](DEPLOYMENT.md)).
Then LinkSnip sends account mails (confirm an address, reset a password, a changed address or password) and the
notification mails each user chose (every one with a one-click unsubscribe link) through the SMTP server you configure;
that server sees the recipient's address and the mail. No newsletters, no images, no
tracking links.

## What visitors' browsers load from elsewhere

Every page, font and script comes from your instance, except on **bio pages** (`/bio/…` and its settings page): their
icons come from unpkg.com (Ionicons) and cdn.jsdelivr.net (dashboard icons), and the settings page also asks
api.github.com for the list of icons. Those servers see the visitor's IP address and the page they came from. Turn bio pages off
(`features.bioPages`) if that matters to you.

## Keeping less

| Setting (Admin → Settings) | Effect |
|---|---|
| `features.analytics` off | No visits are recorded and no country database is downloaded. Analytics pages, share links and tag analytics disappear. Visits already recorded stay (and come back if you switch it on again) until `retention.analyticsDays` deletes them. Clicks, views and downloads still count, for usage limits. |
| `geo.enabled` off | Visits are recorded without a country. |
| `retention.analyticsDays` | Deletes visits older than this, every night. |
| `retention.auditLogDays` | Deletes audit entries older than this, every night. |
| `retention.expiredGraceDays` | How long an expired link or paste of a registered user is kept before it's deleted. |
| `anonymous.urlExpirationDays`, `anonymous.pasteExpirationDays` | Content made without an account always expires and is deleted. |
| `features.reports` off | Nobody can report anything, so no reporter hashes are stored. |

Off-site copies of the backups (for example `docker/backup/linksnip-backup`) are yours to configure, and their
retention is yours too. If they keep monthly copies, set `retention.offsiteBackupMonths` so `/privacy` says how long.
`docker/backup/linksnip-backup` copies `deleted-accounts.jsonl` and, on restore, joins it with the newest copy's and
the live one's.

## Deleting data

- **A user** deletes their account in Settings → Delete account. That removes their personal links, bundles, pastes,
  files (the uploads too), tags and bio page, and with the items their visits, share links and reports. Items in a
  team stay with the team, without a creator.
- **An admin** can delete any account (Admin → Users) or item (Admin → Items).
- **Not deleted with the account:** audit log entries (they expire with `retention.auditLogDays`) and the nightly
  backups (30 days, plus your off-site copies). Backups aren't edited; the account disappears from them when they
  expire. Each deletion is listed in `deleted-accounts.jsonl` (ID and sign-up date), and LinkSnip deletes those
  accounts again at startup, so restoring an older backup never brings a deleted account back.
- **Pre-deploy snapshots** (`docker/deploy/linksnip-deploy`) are kept 10 at most and 30 days at most
  (`linksnip-deploy prune`, nightly from cron).
