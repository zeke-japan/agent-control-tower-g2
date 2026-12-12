// ビルド時の設定（Vite の define）。空 = ローカル中継モード（同一 origin の /g2-api/*）。
// 値は検証済みの origin（https または http://127.0.0.1:<port>）だけ。認証情報は含まない。
export const API_ORIGIN = typeof __ACT_API_ORIGIN__ === 'string' ? __ACT_API_ORIGIN__ : '';
export const CLOUD = API_ORIGIN !== '';
