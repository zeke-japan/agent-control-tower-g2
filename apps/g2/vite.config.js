// /g2/ 配下で、同一 origin の中継サーバーから配信する（ローカルモード）。ビルドは ACT_API_ORIGIN の有無で 2 種類。
//   ACT_API_ORIGIN なし: ローカル中継モード（従来どおり）。あり: クラウドモード（検証に通らなければビルド失敗）。
import fs from 'node:fs';
import path from 'node:path';
import { validateOrigin } from './scripts/lib.mjs';
const origin = validateOrigin(process.env.ACT_API_ORIGIN);
export default {
  base: origin ? './' : '/g2/', // クラウド版は Even アプリが相対パスで読み込む
  define: { __ACT_API_ORIGIN__: JSON.stringify(origin) },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', assetsDir: 'assets', sourcemap: false },
  plugins: [
    {
      // ローカルビルドに、以前のクラウドビルドの Widget ファイルが混ざらないようにする。
      name: 'act-no-widget-in-local',
      closeBundle() {
        if (!origin) fs.rmSync(path.resolve('dist', 'widget'), { recursive: true, force: true });
      },
    },
  ],
};
