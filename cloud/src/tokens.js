'use strict';
// Tokens, pairing codes, labels and IDs. Only SHA-256 hashes of tokens and codes are stored.
const crypto = require('node:crypto');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const newId = () => crypto.randomBytes(16).toString('hex'); // 128-bit, 32 hex
const SCOPES = { pc: 'actpc_', g2: 'actg2_', wk: 'actwk_' };
const TOKEN_RE = /^act(pc|g2|wk)_[A-Za-z0-9_-]{43}$/;
function newToken(scope) {
  return SCOPES[scope] + crypto.randomBytes(32).toString('base64url');
}
function tokenScope(t) {
  const m = typeof t === 'string' ? TOKEN_RE.exec(t) : null;
  return m ? m[1] : null;
}
// Crockford base32 without I, L, O, U. 8 chars = 40 bits. Shown as XXXX-XXXX.
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function newPairingCode() {
  const b = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHA[b[i] & 31];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}
// Normalize what a person typed: case, spaces, dashes, and the common look-alikes O→0, I/L→1.
function normalizeCode(input) {
  if (typeof input !== 'string' || input.length > 32) return null;
  const s = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(s) ? s : null;
}
const ADJ = ['amber', 'blue', 'brisk', 'calm', 'clever', 'coral', 'crisp', 'eager', 'fair', 'gentle', 'golden', 'green', 'happy', 'jolly', 'kind', 'lively', 'lucky', 'mellow', 'misty', 'noble', 'proud', 'quick', 'quiet', 'rapid', 'silver', 'snowy', 'sunny', 'swift', 'tidy', 'violet', 'warm', 'witty'];
const ANIMAL = ['otter', 'falcon', 'panda', 'tiger', 'heron', 'koala', 'lynx', 'marten', 'newt', 'orca', 'owl', 'puffin', 'quail', 'raven', 'seal', 'swan', 'tapir', 'wren', 'yak', 'zebra', 'badger', 'beaver', 'bison', 'crane', 'dolphin', 'eagle', 'ferret', 'gecko', 'hare', 'ibis', 'jaguar', 'lemur'];
function labelFor(accountId) {
  const h = crypto.createHash('sha256').update(`label:${accountId}`).digest();
  return `${ADJ[h[0] % ADJ.length]}-${ANIMAL[h[1] % ANIMAL.length]}`;
}
module.exports = { sha256, newId, newToken, tokenScope, newPairingCode, normalizeCode, labelFor, TOKEN_RE };
