// G2 アプリの定数。認証情報・URL・ホスト名は含めない（同一 origin から配信されるため不要）。
export const CONFIG = {
  pollMs: 2000, // 状態の取得間隔
  failuresToDisconnect: 2, // 連続失敗がこの回数に達したら「通信切断」とみなす
  requestTimeoutMs: 4000, // HTTP 1 回の timeout
  intentTimeoutMs: 5000, // allow-intent の応答待ち上限
  confirmWindowMs: 30000, // サーバーが返すナンス期限として受け入れる上限（サーバー設定と同じ 30 秒）
  // 確認期限の安全余裕。アプリの確認期限 = intent の送信時刻 + サーバーのナンス期限 − この値。
  // 送信時刻はサーバーの発行時刻より必ず前なので、アプリの期限はサーバーより遅くならない。
  // さらにこの余裕で、確定の通信遅延（端末 → 中継）と時計の進み方の差を吸収する。
  confirmMarginMs: 3000,
  confirmMinUsableMs: 3000, // 確認に使える時間がこれ未満なら、確認画面に入らない
  confirmArmMs: 700, // 確認画面の描画（スマートフォンは表示）から、確定の入力を受け付けるまでの猶予（連続入力・重複イベント対策）
  requestArmMs: 600, // 要求画面の描画（スマートフォンは表示）から、Allow を受け付けるまでの猶予（新しい要求の表示直後の押下対策）
  quietMs: 600, // G2 の Allow / Confirm Allow は、直前の入力からこの時間が空いた単独のタップだけを受け付ける（連打で確定しない）
  exitSuppressMs: 1500, // 決定の直後この間は、ダブルタップで終了確認を出さない（連打の続きで終了しない）
  doubleGuardMs: 350, // G2 の Allow 系を保留する時間。この間にダブルタップが届いたら取り消す（単押しが先に届く端末への対策）
  inputDedupeMs: 300, // この間隔内の入力は無視する
  resultHoldMs: 6000, // 結果画面の表示時間（最終状態を確認したら短縮）
  resultFinalHoldMs: 2500,
  noticeMs: 3000, // 通知画面の表示時間
  textCols: 36, // 1 行の幅（全角は 2）。G2 の実測値（別の G2 アプリでの計測）。
  timeStepSec: 5, // 時間表示の刻み（BLE への更新回数を抑える）
  feedbackUrl: 'https://github.com/zeke-japan/agent-control-tower-g2/issues', // 不具合報告・要望の窓口（GitHub Issues）。空なら表示しない
};
