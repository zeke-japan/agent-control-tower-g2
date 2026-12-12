// ビルド時の設定とマニフェストの生成（純粋関数。ファイルの読み書きは manifest.mjs が行う）。
export const APP_NAME = 'Agent Control Tower'; // 20 文字以内、"Even" を含めない
export const WIDGET_KEY_STORAGE = 'act_widget_key'; // src/storage.js の KEYS.widgetKey と同じ
export const WIDGET_INTERVAL_SEC = 60;
// ACT_API_ORIGIN の検証。空文字 = ローカル中継モード。https の origin、または http://127.0.0.1:<port> だけを受け付ける。
export function validateOrigin(raw) {
  const value = String(raw ?? '').trim();
  if (value === '') return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`ACT_API_ORIGIN is not a valid URL: ${JSON.stringify(value)}`);
  }
  const bare = value.replace(/\/$/, '');
  if (url.username || url.password || url.search || url.hash || bare !== url.origin) {
    throw new Error('ACT_API_ORIGIN must be a bare origin (scheme://host[:port]) with no path, query, credentials or wildcard');
  }
  if (url.protocol === 'https:') {
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(url.hostname)) throw new Error('ACT_API_ORIGIN host is not acceptable');
    return url.origin;
  }
  if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port !== '') return url.origin;
  throw new Error('ACT_API_ORIGIN must be https://<host> or http://127.0.0.1:<port>');
}
// クラウド用 app.json。package_id は確定値（公開後は変更しない）。
export function buildAppJson(origin) {
  const o = validateOrigin(origin);
  if (!o) throw new Error('an API origin is required for the cloud app.json');
  return {
    package_id: 'com.takahiro.agentcontroltower',
    edition: '202601',
    name: APP_NAME,
    version: '0.2.1',
    // Widgets and notifications need Even Realities App 2.5.0+ (official docs); the SDK-derived floor (2.2.10) is lower.
    min_app_version: '2.5.0',
    min_sdk_version: '0.0.16',
    entrypoint: 'index.html',
    permissions: [
      {
        name: 'network',
        desc: 'Sends approval requests between your PC and your glasses through the Agent Control Tower relay.',
        whitelist: [o],
      },
    ],
    supported_languages: ['en'],
  };
}
// Widget manifest in the official Even Hub format (hub.evenrealities.com/docs/build/widgets):
//   layout, config (source.localStorage), interval.seconds == data.interval (compatibility field),
//   data { interval, endpoint, request { method GET, url == endpoint, query }, responseMap }, defaultData, bindings (object),
//   notify { interval, endpoint } at the top level.
// GET is used because the docs recommend the GET example with compatibility fields for Portal upload. The widget key travels
// in the query string; the relay's access logs record only route, status and latency (no query strings).
export function buildWidgetManifest(origin) {
  const o = validateOrigin(origin);
  if (!o) throw new Error('an API origin is required for the widget manifest');
  const endpoint = `${o}/v1/widget`;
  return {
    layout: 'layout.json',
    config: { key: { type: 'string', source: { localStorage: WIDGET_KEY_STORAGE }, required: true } },
    interval: { seconds: WIDGET_INTERVAL_SEC },
    data: {
      interval: WIDGET_INTERVAL_SEC,
      endpoint,
      request: { method: 'GET', url: endpoint, query: { key: { from: 'config.key' } } },
      responseMap: { summary: '$.summary', detail: '$.detail' },
    },
    // Sample config for previews only (never sent as a credential). It must satisfy the config constraints
    // (required string): CLI 0.3.1 rejects an empty value ("defaultData.config.key: violates config constraints").
    defaultData: { config: { key: 'sample' }, response: { summary: 'All clear', detail: 'No requests yet' } },
    bindings: { summary: { from: 'data.summary' }, detail: { from: 'data.detail' } },
    notify: { interval: WIDGET_INTERVAL_SEC, endpoint: `${o}/v1/notify` },
  };
}
// Widget のレイアウト。card (352x288) と expanded (576x288) の両方が必須。テキスト容器は 1 画面 8 個まで。
export function buildWidgetLayout() {
  // Same container shape as glasses pages. Text: font 20, line height 28 px, top-left aligned, clipped at the boundary.
  const text = (id, name, x, y, width, height) => ({ containerID: id, containerName: name, xPosition: x, yPosition: y, width, height, content: '' });
  return {
    card: { containerTotalNum: 1, textObject: [text(1, 'summary', 16, 16, 320, 112)], imageObject: [] },
    expanded: { containerTotalNum: 2, textObject: [text(1, 'summary', 24, 16, 528, 56), text(2, 'detail', 24, 84, 528, 188)], imageObject: [] },
  };
}
