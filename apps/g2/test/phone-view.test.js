import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phoneView } from '../src/phone-view.js';
import { CONFIG } from '../src/config.js';
import { Sim, A } from './helpers.js';

test('phone view: request = Allow (disabled until armed) / Deny / Use PC, with the current screen generation', () => {
  const s = new Sim(100000, { cloud: true, autoArm: false }).toRequest(A);
  const v0 = phoneView(s.s, s.t);
  assert.deepEqual(v0.buttons.map((b) => [b.action, b.label, b.enabled]), [['allow', 'Allow', false], ['deny', 'Deny', true], ['defer', 'Use PC', true]]);
  assert.ok(v0.buttons.every((b) => b.seq === s.s.screenSeq));
  assert.equal(v0.rearmInMs, CONFIG.requestArmMs);
  assert.match(v0.text, /Approval request/);
  const v1 = phoneView(s.s, s.t + CONFIG.requestArmMs);
  assert.equal(v1.buttons[0].enabled, true);
  assert.equal(v1.rearmInMs, null);
});
test('phone view: confirm = Confirm Allow (disabled until armed) / Back; no Cancel', () => {
  const s = new Sim(100000, { cloud: true }).toRequest(A);
  s.phone('allow');
  const [i] = s.fxOf('intent');
  s.send({ type: 'intent_ok', epoch: i.epoch, id: A.id, nonce: 'n'.repeat(64), expiresInMs: 30000 }, 50);
  const v = phoneView(s.s, s.t);
  assert.deepEqual(v.buttons.map((b) => [b.action, b.enabled]), [['confirm', false], ['back', true]]);
  assert.equal(phoneView(s.s, s.t + CONFIG.confirmArmMs).buttons[0].enabled, true);
  assert.match(v.text, /Confirm ALLOW\?/);
});
test('phone view: no buttons while sending or on results; local mode shows nothing; texts never claim Kiro ran the tool', () => {
  const s = new Sim(100000, { cloud: true }).toRequest(A);
  s.phone('deny');
  assert.equal(s.phase, 'sending');
  assert.deepEqual(phoneView(s.s, s.t).buttons, []);
  const [d] = s.fxOf('decide');
  s.send({ type: 'decide_ok', epoch: d.epoch });
  const v = phoneView(s.s, s.t);
  assert.deepEqual(v.buttons, []);
  assert.doesNotMatch(v.text, /ran|executed|succeeded|completed/i);
  const l = new Sim(100000).toRequest(A);
  assert.equal(phoneView(l.s, l.t).visible, false);
});
