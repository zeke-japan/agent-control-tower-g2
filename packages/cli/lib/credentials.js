'use strict';
// PC credentials: { api, pc_token, session_key, label, account_id }. File mode 0600 in a 0700 directory, outside
// every workspace. Reading refuses symlinks, files owned by someone else and files readable by group/others.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validOrigin } = require('./api');

function readCredentials(file) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    return { ok: false, error: e && e.code === 'ENOENT' ? 'credentials_missing' : 'credentials_unreadable' };
  }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, error: 'credentials_not_regular_file' };
  if (process.getuid && st.uid !== process.getuid()) return { ok: false, error: 'credentials_not_owned_by_user' };
  if ((st.mode & 0o077) !== 0) return { ok: false, error: 'credentials_permissions_too_open' };
  if (st.size > 8192) return { ok: false, error: 'credentials_too_large' };
  let c;
  try {
    c = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, error: 'credentials_bad_json' };
  }
  if (!c || typeof c !== 'object') return { ok: false, error: 'credentials_bad_json' };
  if (!validOrigin(c.api)) return { ok: false, error: 'credentials_bad_api' };
  if (typeof c.pc_token !== 'string' || !/^actpc_[A-Za-z0-9_-]{43}$/.test(c.pc_token)) return { ok: false, error: 'credentials_bad_token' };
  if (typeof c.session_key !== 'string' || !/^[0-9a-f]{64}$/.test(c.session_key)) return { ok: false, error: 'credentials_bad_session_key' };
  return { ok: true, creds: c };
}
function writeCredentials(file, creds) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(file), 0o700);
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}
// Session tag: groups notices by Kiro session without sending the session id (keyed hash, first 8 hex).
function sessionTag(sessionKey, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  return crypto.createHmac('sha256', Buffer.from(sessionKey, 'hex')).update(sessionId).digest('hex').slice(0, 8);
}
module.exports = { readCredentials, writeCredentials, sessionTag };
