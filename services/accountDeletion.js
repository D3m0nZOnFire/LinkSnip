const fs = require('fs');
const path = require('path');
const db = require('../config/database');
const { UPLOADS_DIR, DELETED_ACCOUNTS_PATH } = require('../config/paths');
const { CONTENT_TYPES } = require('./contentTypes');
const { scopeCondition } = require('./itemScope');

/**
 * Deletes an account and everything personal in it: links, bundles, pastes and files (their uploads too). The
 * database takes the rest along: tags and the bio page (ON DELETE CASCADE), the deleted items' analytics, share
 * links, reports and tag assignments (delete triggers). Items in teams stay with the team; their creator becomes
 * NULL (ON DELETE SET NULL). Used by "Delete account" in Settings and by Admin → Users → Delete.
 *
 * The deletion is first appended to DATA_DIR/deleted-accounts.jsonl (account ID and sign-up date, nothing else), so
 * that reapplyDeletions() can delete the account again if a restored backup brings it back. If that line can't be
 * written, nothing is deleted.
 * @returns {{ items: { url: number, bundle: number, paste: number, file: number } }} What was deleted, per type
 */
function deleteAccount(userId) {
  const user = db.prepare('SELECT id, createdAt FROM users WHERE id = ?').get(userId);
  if (!user) throw new Error('User not found');
  const entry = { id: user.id, createdAt: user.createdAt, deletedAt: new Date().toISOString() };
  fs.appendFileSync(DELETED_ACCOUNTS_PATH, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  return removeAccount(user.id);
}

function removeAccount(userId) {
  const items = {};
  let uploads = [];
  db.transaction(() => {
    for (const [type, { table }] of Object.entries(CONTENT_TYPES)) {
      const personal = scopeCondition(type, userId);
      if (type === 'file') {
        uploads = db.prepare(`SELECT storedName FROM ${table} WHERE ${personal.sql}`).all(...personal.params).map(r => r.storedName);
      }
      items[type] = db.prepare(`DELETE FROM ${table} WHERE ${personal.sql}`).run(...personal.params).changes;
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  })();

  // Only after the rows are gone: a failed transaction keeps the uploads
  for (const storedName of uploads) {
    try {
      fs.rmSync(path.join(UPLOADS_DIR, path.basename(storedName)), { force: true });
    } catch (_) { /* a missing upload is fine */ }
  }
  return { items };
}

/**
 * Deletes again the listed accounts that exist (a restored backup brought them back). An account matches only with
 * the same ID and sign-up date, so a newer account that got a reused ID is left alone. Called at startup.
 * @returns {number[]} The IDs deleted again
 */
function reapplyDeletions() {
  let text;
  try {
    text = fs.readFileSync(DELETED_ACCOUNTS_PATH, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const find = db.prepare('SELECT id FROM users WHERE id = ? AND createdAt IS ?');
  const deleted = [];
  for (const line of text.split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch (_) { continue; }
    if (!entry || !Number.isInteger(entry.id) || deleted.includes(entry.id)) continue;
    if (find.get(entry.id, entry.createdAt ?? null)) {
      removeAccount(entry.id);
      deleted.push(entry.id);
    }
  }
  return deleted;
}

module.exports = { deleteAccount, reapplyDeletions };
