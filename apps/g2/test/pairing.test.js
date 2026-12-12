import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCode, pairErrorMessage, NEW_CODE_HINT } from '../src/pairing.js';
import { StorageError } from '../src/storage.js';
test('コードの正規化: ハイフン・小文字・空白を許し、XXXX-XXXX にする', () => {
  for (const v of ['K7Q4-9MZD', 'k7q4-9mzd', ' k7q4 9mzd ', 'K7Q49MZD', 'k7q4\t-\t9mzd']) assert.equal(normalizeCode(v), 'K7Q4-9MZD', v);
});
test('コードの正規化: O→0、I/L→1 に読み替える', () => {
  assert.equal(normalizeCode('OOOO-IIII'), '0000-1111');
  assert.equal(normalizeCode('ol1i-0O1l'), '0111-0011');
});
test('コードの正規化: 不正な入力は null（長さ・U・記号・型）', () => {
  for (const v of ['', 'K7Q4-9MZ', 'K7Q4-9MZDX', 'K7Q4-9MZU', 'K7Q4-9MZ!', 'K7Q4_9MZD', null, undefined, 12345678, 'x'.repeat(100)]) assert.equal(normalizeCode(v), null, String(v));
});
test('エラー文: 不正・期限切れは新しいコードの取得方法を示す。回数超過・通信失敗・保存失敗は別の文', () => {
  for (const status of [400, 401, 404, 410]) {
    const m = pairErrorMessage({ status });
    assert.match(m, /Invalid or expired code/);
    assert.ok(m.includes('`npx agent-control-tower-g2 pair`') && m.includes(NEW_CODE_HINT));
  }
  assert.match(pairErrorMessage({ status: 429 }), /Too many attempts/);
  assert.match(pairErrorMessage({ status: 0 }), /No network/);
  assert.match(pairErrorMessage(new StorageError('write')), /Could not save/);
  assert.match(pairErrorMessage({ status: 500 }), /error 500/);
});
