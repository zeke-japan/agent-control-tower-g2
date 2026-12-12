import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateOrigin, buildAppJson, buildWidgetManifest, buildWidgetLayout, WIDGET_KEY_STORAGE } from '../scripts/lib.mjs';
import { KEYS } from '../src/storage.js';
const ORIGINS = ['https://abc.execute-api.ap-northeast-1.amazonaws.com', 'http://127.0.0.1:47700'];
const bytes = (v) => new TextEncoder().encode(v).length;
test('origin の検証: https または http://127.0.0.1:port だけ。空はローカルモード', () => {
  assert.equal(validateOrigin(''), '');
  assert.equal(validateOrigin(undefined), '');
  assert.equal(validateOrigin('  '), '');
  for (const o of ORIGINS) assert.equal(validateOrigin(o), o);
  assert.equal(validateOrigin('https://example.com/'), 'https://example.com');
  for (const bad of [
    'http://example.com',
    'http://localhost:47700',
    'http://127.0.0.1',
    'http://127.0.0.2:1',
    'https://*.example.com',
    'https://example.com/v1',
    'https://example.com?x=1',
    'https://example.com#x',
    'https://user:pw@example.com',
    'https://example.com:443',
    'ftp://example.com',
    'example.com',
    'https://',
    'javascript:alert(1)',
  ]) assert.throws(() => validateOrigin(bad), Error, bad);
});
test('widget manifest: official format (layout, config, interval compat, GET data request, responseMap, defaultData, bindings, notify)', () => {
  for (const o of ORIGINS) {
    const m = buildWidgetManifest(o);
    assert.equal(m.layout, 'layout.json');
    assert.deepEqual(m.config.key, { type: 'string', source: { localStorage: 'act_widget_key' }, required: true });
    assert.equal(WIDGET_KEY_STORAGE, KEYS.widgetKey, 'the key the app writes is the key the Widget reads');
    assert.ok(Number.isInteger(m.data.interval) && m.data.interval >= 60);
    assert.equal(m.interval.seconds, m.data.interval, 'compatibility: interval.seconds == data.interval');
    assert.equal(m.data.endpoint, `${o}/v1/widget`);
    assert.equal(m.data.request.method, 'GET');
    assert.equal(m.data.request.url, m.data.endpoint, 'compatibility: request.url == endpoint');
    assert.deepEqual(m.data.request.query, { key: { from: 'config.key' } });
    assert.deepEqual(m.data.responseMap, { summary: '$.summary', detail: '$.detail' });
    assert.deepEqual(Object.keys(m.defaultData).sort(), ['config', 'response']);
    // every required config field has a non-empty sample that is not a real credential (CLI 0.3.1 validates this)
    for (const [k, def] of Object.entries(m.config)) if (def.required) {
      assert.equal(typeof m.defaultData.config[k], 'string');
      assert.ok(m.defaultData.config[k].length > 0 && !/^act(wk|g2|pc)_/.test(m.defaultData.config[k]), k);
    }
    for (const v of Object.values(m.defaultData.response)) assert.ok(Buffer.byteLength(v) <= 32, v);
    assert.deepEqual(m.bindings, { summary: { from: 'data.summary' }, detail: { from: 'data.detail' } });
    for (const [name, b] of Object.entries(m.bindings)) assert.ok(b.from.slice(5) in m.data.responseMap && b.from.slice(5) in m.defaultData.response, name);
    assert.equal(m.notify.endpoint, `${o}/v1/notify`);
    assert.ok(Number.isInteger(m.notify.interval) && m.notify.interval >= 60);
    assert.notEqual(m.notify.endpoint, m.data.endpoint, 'separate endpoints');
  }
});
test('widget layout: card 352x288 and expanded 576x288, containers inside the view, every binding has a container in both views where used', () => {
  const l = buildWidgetLayout();
  const m = buildWidgetManifest(ORIGINS[0]);
  for (const [view, W, H] of [['card', 352, 288], ['expanded', 576, 288]]) {
    const v = l[view];
    assert.ok(v.textObject.length >= 1 && v.textObject.length <= 8);
    assert.equal(v.containerTotalNum, v.textObject.length + v.imageObject.length);
    const names = new Set();
    const ids = new Set();
    for (const c of v.textObject) {
      assert.ok(c.xPosition >= 0 && c.yPosition >= 0 && c.xPosition + c.width <= W && c.yPosition + c.height <= H, `${view}:${c.containerName}`);
      assert.ok(Buffer.byteLength(c.content) <= 32);
      assert.ok(c.containerName in m.bindings, `${c.containerName} is bound`);
      names.add(c.containerName);
      ids.add(c.containerID);
    }
    assert.equal(names.size, v.textObject.length);
    assert.equal(ids.size, v.textObject.length);
  }
  assert.ok(l.expanded.textObject.some((c) => c.containerName === 'detail'));
});
test('クラウド app.json: 名前・package_id・SDK・権限（ネットワークの許可 origin は完全一致）', () => {
  for (const o of ORIGINS) {
    const a = buildAppJson(o);
    assert.equal(a.name, 'Agent Control Tower');
    assert.ok(a.name.length <= 20 && !/even/i.test(a.name));
    assert.equal(a.package_id, 'com.takahiro.agentcontroltower');
    assert.equal(a.min_sdk_version, '0.0.16');
    assert.equal(a.min_app_version, '2.5.0'); // Widgets and notifications need Even Realities App 2.5.0+
    assert.deepEqual(a.supported_languages, ['en']);
    assert.equal(a.entrypoint, 'index.html');
    assert.equal(a.permissions.length, 1);
    assert.equal(a.permissions[0].name, 'network');
    assert.deepEqual(a.permissions[0].whitelist, [o]);
    assert.match(a.permissions[0].desc, /^Sends approval requests between your PC and your glasses through the Agent Control Tower relay\.$/);
    assert.ok(!a.permissions[0].whitelist.some((w) => w.includes('*')));
  }
  assert.throws(() => buildAppJson(''), Error);
  assert.throws(() => buildWidgetManifest('http://example.com'), Error);
});
