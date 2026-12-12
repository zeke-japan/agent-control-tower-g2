'use strict';
// 使い方: node tools/permission-probe/set-mode.js <allow|deny|timeout|crash|invalid|passthrough|status>
// passthrough 以外は 1 回限り（Hook が対象操作に応答する前に消費される）。
const fs = require('node:fs');
const crypto = require('node:crypto');
const { MODES, getConfig } = require('./common');

const cfg = getConfig();
const arg = process.argv[2];

if (arg === 'status') {
  try {
    console.log(`armed mode: ${fs.readFileSync(cfg.modeFile, 'utf8').trim()}`);
  } catch {
    console.log('armed mode: none (passthrough)');
  }
  process.exit(0);
}

if (!MODES.includes(arg)) {
  console.error(`usage: set-mode.js <${MODES.join('|')}|status>`);
  process.exit(2);
}

if (arg === 'passthrough') {
  try {
    fs.unlinkSync(cfg.modeFile);
  } catch {
    /* already none */
  }
  console.log('armed mode: none (passthrough)');
  process.exit(0);
}

fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
const tmp = `${cfg.modeFile}.tmp.${process.pid}.${crypto.randomUUID()}`;
fs.writeFileSync(tmp, arg + '\n', { mode: 0o600 });
fs.renameSync(tmp, cfg.modeFile);
console.log(`armed mode: ${arg} (one-shot)`);
