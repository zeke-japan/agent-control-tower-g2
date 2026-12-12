// 電話ページのペアリング入力（純粋関数）。
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]{8}$/;
// 入力を正規化して 'XXXX-XXXX' にする。大小文字・空白・ハイフンを許し、O→0、I/L→1 に読み替える。不正なら null。
export function normalizeCode(input) {
  if (typeof input !== 'string' || input.length > 64) return null;
  const c = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return CROCKFORD.test(c) ? `${c.slice(0, 4)}-${c.slice(4)}` : null;
}
export const NEW_CODE_HINT = 'Get a new code: run `npx agent-control-tower-g2 pair` on your PC.';
export const BAD_FORMAT_MSG = 'That code does not look right. It has 8 letters and digits, like K7Q4-9MZD.';
export function pairErrorMessage(err) {
  const status = (err && err.status) || 0;
  if (err && err.name === 'StorageError') return 'Could not save the connection on this phone. Try again, or restart the app.';
  if (status === 0) return 'No network. Check your connection and try again.';
  if (status === 429) return 'Too many attempts. Wait a minute, then try again.';
  if ([400, 401, 403, 404, 410, 422].includes(status)) return `Invalid or expired code. ${NEW_CODE_HINT}`;
  return `Could not connect (error ${status}). Try again in a moment.`;
}
