// テスト用ヘルパー（時計は引数で渡す。実時間・通信・SDK には依存しない）。
import { initialState, reduce, hasList, listName } from '../src/state.js';
import { CONFIG } from '../src/config.js';
export const A = { id: 'a'.repeat(32), fp: 'aaaa1111', tool_name: 'read_file', target: '~/kiro-control-tower-sandbox/probe-target.txt' };
export const B = { id: 'b'.repeat(32), fp: 'bbbb2222', tool_name: 'read_file', target: '~/kiro-control-tower-sandbox/probe-target.txt' };
export const view = (cur, over = {}) => ({
  now: 0,
  pending_count: cur ? 1 : 0,
  current: cur ? { id: cur.id, fp: cur.fp, tool_name: cur.tool_name, target: cur.target, waited_ms: 3000, remaining_ms: 117000, test: cur.test === true } : null,
  last: null,
  session_remaining_ms: 3600000,
  ...over,
});
// autoRender: リスト画面に入ったら、同じ時刻に描画成功（rendered）を返す（実機の正常系）。
// false にすると描画成功を返さない（描画の遅延・失敗の検証用。rendered は render() で明示的に送る）。
export class Sim {
  // autoGuard: G2 の Allow 系（Allow / Confirm Allow）はダブルタップ保留（'later' effect）を経由する。true なら、保留を
  //   doubleGuardMs 後に自動で完了させる（guard_done）。保留そのものを検証するテストでは false にする。
  // autoArm: 要求画面に入ったら requestArmMs だけ時間を進め、要求画面の Allow を受け付ける状態にする。
  constructor(t = 100000, { autoRender = true, tag, cloud = false, autoGuard = true, autoArm = true } = {}) {
    this.cloud = cloud;
    this.autoGuard = autoGuard;
    this.autoArm = autoArm;
    this.s = initialState(tag, { cloud });
    this.t = t;
    this.fx = [];
    this.traces = [];
    this.autoRender = autoRender;
  }
  send(ev, dt = 0) {
    this.t += dt;
    const before = this.s.screenSeq;
    const r = reduce(this.s, ev, this.t);
    this.s = r.state;
    this.fx.push(...r.effects);
    this.lastTrace = r.trace;
    if (ev.type === 'input') this.traces.push(r.trace);
    if (this.autoRender && hasList(this.s) && this.s.renderedList !== listName(this.s)) {
      this.s = reduce(this.s, { type: 'rendered', name: listName(this.s) }, this.t).state;
      if (this.autoArm && this.s.phase === 'request' && this.s.screenSeq !== before) this.t += CONFIG.requestArmMs;
    }
    const later = r.effects.find((f) => f.type === 'later');
    if (later && this.autoGuard) {
      const out = r.effects.filter((f) => f.type !== 'later');
      return [...out, ...this.send(later.event, later.ms)];
    }
    return r.effects;
  }
  // G2 の入力の生の形（実機と同じ: リストのクリック。先頭項目の index は省略される）。
  tap(index, dt = 400, container = this.list()) {
    return this.send({ type: 'input', input: { kind: 'select', source: 'list', index: index === 0 ? undefined : index, container } }, dt);
  }
  phone(action, dt = 800, seq = this.s.screenSeq) {
    return this.send({ type: 'input', input: { kind: 'phone', action, seq } }, dt);
  }
  render(name = listName(this.s), dt = 0) {
    return this.send({ type: 'rendered', name }, dt);
  }
  get phase() {
    return this.s.phase;
  }
  fxOf(type) {
    return this.fx.filter((f) => f.type === type);
  }
  // 要求 A が表示された状態にする
  toRequest(cur = A) {
    this.send({ type: 'pair_ok' });
    this.send({ type: 'poll_ok', view: view(cur) });
    return this;
  }
  list() {
    return listName(this.s);
  }
  // container を省略したときだけ現在の名前を使う（undefined を明示した場合は「コンテナ名なし」として送る）。
  select(index, name, dt = 400, ...rest) {
    const container = rest.length ? rest[0] : this.list();
    return this.send({ type: 'input', input: { kind: 'select', source: 'list', index, name, container } }, dt);
  }
  // Allow → intent_ok まで進める。確認画面の入力受付（armed）まで時間を進める。
  toConfirm(cur = A, nonce = 'n'.repeat(64)) {
    this.toRequest(cur);
    const [fx] = this.select(0, 'Allow');
    this.send({ type: 'intent_ok', epoch: fx.epoch, id: cur.id, nonce, expiresInMs: 15000 }, 50);
    this.t += 800;
    return this;
  }
}
