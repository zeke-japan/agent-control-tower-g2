'use strict';
// 専用の無害なテストファイルを作成する。既存ファイルは上書きしない。
const fs = require('node:fs');
const { getConfig } = require('./common');

const cfg = getConfig();
fs.mkdirSync(cfg.sandboxDir, { recursive: true, mode: 0o700 });
try {
  fs.writeFileSync(cfg.target, 'kiro-control-tower probe file. Harmless test data.\n', {
    flag: 'wx',
    mode: 0o600,
  });
  console.log(`created: ${cfg.target}`);
} catch (e) {
  if (e.code === 'EEXIST') console.log(`already exists: ${cfg.target}`);
  else throw e;
}
