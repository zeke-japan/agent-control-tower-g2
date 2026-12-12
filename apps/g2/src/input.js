// SDK のイベントを、状態機械が扱う入力に分類する（純粋関数。OsEventTypeList は呼び出し側から渡す）。
//  select: リスト容器の押下。index / name / container を返す（欠落は undefined のまま。0 に補わない）。
//  double: ダブルタップ。 stop: OS 終了。 other: それ以外（スクロール境界、sysEvent の単純な押下、長押しなど）。
// sysEvent の単純な押下は「どの項目が選ばれたか分からない」ため other とし、決して選択として扱わない。
export function classifyEvent(event, T) {
  if (!event || typeof event !== 'object') return { kind: 'other' };
  const le = event.listEvent;
  if (le && typeof le === 'object') {
    const type = le.eventType ?? T.CLICK_EVENT;
    if (type === T.CLICK_EVENT) {
      return { kind: 'select', source: 'list', index: le.currentSelectItemIndex ?? undefined, name: le.currentSelectItemName ?? undefined, container: le.containerName ?? undefined };
    }
    if (type === T.DOUBLE_CLICK_EVENT) return { kind: 'double', container: le.containerName ?? undefined };
    return { kind: 'other' };
  }
  const se = event.sysEvent;
  if (se && typeof se === 'object') {
    const type = se.eventType ?? T.CLICK_EVENT;
    if (type === T.DOUBLE_CLICK_EVENT) return { kind: 'double', source: se.eventSource };
    if (type === T.SYSTEM_EXIT_EVENT || type === T.ABNORMAL_EXIT_EVENT) return { kind: 'stop' };
    return { kind: 'other', source: se.eventSource };
  }
  return { kind: 'other' };
}
// 診断用の 1 行（認証情報を含まない）。実機での入力形式の確認に使う。
export function describeEvent(event, input) {
  const parts = [];
  for (const k of ['listEvent', 'textEvent', 'sysEvent']) {
    const e = event && event[k];
    if (e) parts.push(`${k}:type=${e.eventType ?? 'omitted'}${e.currentSelectItemIndex !== undefined ? ` idx=${e.currentSelectItemIndex}` : ''}${e.currentSelectItemName !== undefined ? ` name=${e.currentSelectItemName}` : ''}${e.containerName ? ` c=${e.containerName}` : ''}${e.eventSource !== undefined ? ` src=${e.eventSource}` : ''}`);
  }
  return `${parts.join(' ') || 'no-known-event'} -> ${input.kind}`;
}
