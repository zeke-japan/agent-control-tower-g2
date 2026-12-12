import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OsEventTypeList as T, evenHubEventFromJson } from '@evenrealities/even_hub_sdk';
import { classifyEvent, describeEvent } from '../src/input.js';
test('リストの押下: index / 項目名 / コンテナ名を、欠落は欠落のまま返す', () => {
  assert.deepEqual(classifyEvent({ listEvent: { eventType: T.CLICK_EVENT, currentSelectItemIndex: 1, currentSelectItemName: 'Deny', containerName: 'ch2' } }, T), { kind: 'select', source: 'list', index: 1, name: 'Deny', container: 'ch2' });
  assert.deepEqual(classifyEvent({ listEvent: { containerName: 'ch2' } }, T), { kind: 'select', source: 'list', index: undefined, name: undefined, container: 'ch2' }, 'eventType 欠落は CLICK、index 欠落は補わない');
  assert.deepEqual(classifyEvent({ listEvent: {} }, T), { kind: 'select', source: 'list', index: undefined, name: undefined, container: undefined });
});
test('実際の SDK のイベント変換を通しても同じ結果になる', () => {
  const ev = evenHubEventFromJson({ type: 'listEvent', jsonData: { containerName: 'ch3', currentSelectItemIndex: 1, currentSelectItemName: 'Back', eventType: 0 } });
  assert.deepEqual(classifyEvent(ev, T), { kind: 'select', source: 'list', index: 1, name: 'Back', container: 'ch3' });
  const first = evenHubEventFromJson({ type: 'listEvent', jsonData: { containerName: 'ch3', eventType: 0 } });
  assert.deepEqual(classifyEvent(first, T), { kind: 'select', source: 'list', index: undefined, name: undefined, container: 'ch3' }, '先頭項目（Allow 系）は index が省略される');
});
test('リストのクリックだけが source: list を持つ。ダブルタップ・sysEvent・その他は持たない（Allow 系の入力になれない）', () => {
  assert.equal(classifyEvent({ listEvent: { containerName: 'ch2' } }, T).source, 'list');
  for (const ev of [{ listEvent: { eventType: T.DOUBLE_CLICK_EVENT, containerName: 'ch2' } }, { sysEvent: { eventType: T.CLICK_EVENT } }, { sysEvent: { eventType: T.DOUBLE_CLICK_EVENT } }, { textEvent: { eventType: T.CLICK_EVENT } }, {}]) {
    const c = classifyEvent(ev, T);
    assert.notEqual(c.kind, 'select');
    assert.notEqual(c.source, 'list');
  }
});
test('ダブルタップ・終了・その他の分類', () => {
  assert.equal(classifyEvent({ sysEvent: { eventType: T.DOUBLE_CLICK_EVENT } }, T).kind, 'double');
  assert.equal(classifyEvent({ listEvent: { eventType: T.DOUBLE_CLICK_EVENT } }, T).kind, 'double');
  assert.equal(classifyEvent({ sysEvent: { eventType: T.SYSTEM_EXIT_EVENT } }, T).kind, 'stop');
  assert.equal(classifyEvent({ sysEvent: { eventType: T.ABNORMAL_EXIT_EVENT } }, T).kind, 'stop');
});
test('sysEvent の単純な押下・長押し・スクロール・不明なイベントは選択として扱わない', () => {
  for (const ev of [
    { sysEvent: {} },
    { sysEvent: { eventType: T.CLICK_EVENT } },
    { sysEvent: { eventType: T.LONG_PRESS_EVENT, eventSource: 2 } },
    { sysEvent: { eventType: T.LONG_PRESS_RELEASE_EVENT } },
    { listEvent: { eventType: T.SCROLL_TOP_EVENT, currentSelectItemIndex: 1 } },
    { listEvent: { eventType: T.LONG_PRESS_EVENT } },
    { textEvent: { eventType: T.CLICK_EVENT } },
    { menuItemClickEvent: { itemID: 1 } },
    { audioEvent: {} },
    {},
    null,
    undefined,
    'x',
    5,
  ]) {
    assert.equal(classifyEvent(ev, T).kind, 'other', JSON.stringify(ev));
  }
});
test('診断用の 1 行は入力の形式を示す（認証情報を含まない）', () => {
  const ev = { listEvent: { currentSelectItemIndex: 1, containerName: 'ch2' } };
  assert.match(describeEvent(ev, classifyEvent(ev, T)), /listEvent:type=omitted idx=1 c=ch2 -> select/);
  const sys = { sysEvent: { eventType: T.LONG_PRESS_EVENT, eventSource: 2 } };
  assert.match(describeEvent(sys, classifyEvent(sys, T)), /src=2/);
});
