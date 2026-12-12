// 状態機械の effect を、通信・画面・終了に結びつける（main.js から分離してテスト可能にする）。
// デモ状態（state.demo）の間は、通信は常にデモクライアントに向かう（fetch は呼ばれない）。
export const selectClient = (state, real, demo) => (state.demo && demo ? demo : real);
const status = (e) => (e && e.status) || 0;
// deps: { client, dispatch, exit(), startDemo(), clearSession() }
export function runEffect(fx, { client, dispatch, exit, startDemo, clearSession }) {
  switch (fx.type) {
    case 'intent':
      client
        .intent(fx.id, fx.fp)
        .then((r) => dispatch({ type: 'intent_ok', epoch: fx.epoch, id: fx.id, nonce: r.nonce, expiresInMs: r.expires_in_ms }))
        .catch((e) => dispatch({ type: 'intent_fail', epoch: fx.epoch, status: status(e) }));
      break;
    case 'decide':
      client
        .decide(fx.id, fx.fp, fx.decision, fx.nonce)
        .then(() => dispatch({ type: 'decide_ok', epoch: fx.epoch }))
        .catch((e) => dispatch({ type: 'decide_fail', epoch: fx.epoch, status: status(e), code: e && e.code }));
      break;
    case 'defer':
      client
        .defer(fx.id, fx.fp)
        .then(() => dispatch({ type: 'decide_ok', epoch: fx.epoch }))
        .catch((e) => dispatch({ type: 'decide_fail', epoch: fx.epoch, status: status(e), code: e && e.code }));
      break;
    case 'later':
      // 状態機械が求めた時間差のイベント（ダブルタップ保留の終了など）。古くなったイベントは状態機械が epoch・画面世代で捨てる。
      setTimeout(() => dispatch(fx.event), fx.ms);
      break;
    case 'cancel':
      client.cancel(fx.id).catch(() => {}); // ベストエフォート。サーバー側でも期限・置換で失効する
      break;
    case 'exit':
      exit();
      break;
    case 'demo_start':
      startDemo();
      break;
    case 'clear_session':
      clearSession();
      break;
    default:
      break;
  }
}
