// ビルド前に、クラウド用の Widget ファイルと app.cloud.json を生成する（vite build の前に実行する）。
//   ACT_API_ORIGIN が空: ローカル中継モード。public/widget を削除し、何も生成しない（--require-origin のときはエラー）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateOrigin, buildAppJson, buildWidgetManifest, buildWidgetLayout } from './lib.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const widgetDir = path.join(root, 'public', 'widget');
const cloudApp = path.join(root, 'app.cloud.json');
try {
  const origin = validateOrigin(process.env.ACT_API_ORIGIN);
  if (!origin) {
    if (process.argv.includes('--require-origin')) throw new Error('ACT_API_ORIGIN is required for build:cloud');
    fs.rmSync(widgetDir, { recursive: true, force: true });
    fs.rmSync(cloudApp, { force: true });
    console.log('manifest: local relay mode (no widget files)');
  } else {
    fs.mkdirSync(widgetDir, { recursive: true });
    const write = (file, obj) => fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
    write(path.join(widgetDir, 'manifest.json'), buildWidgetManifest(origin));
    write(path.join(widgetDir, 'layout.json'), buildWidgetLayout());
    write(cloudApp, buildAppJson(origin));
    console.log(`manifest: cloud mode, origin ${origin}`);
  }
} catch (e) {
  console.error(`manifest: ${e.message}`);
  process.exit(1);
}
