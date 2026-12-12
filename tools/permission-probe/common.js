'use strict';
// 共有設定。外部ライブラリは使用しない。
const path = require('node:path');
const os = require('node:os');

const MODES = ['passthrough', 'allow', 'deny', 'timeout', 'crash', 'invalid'];

// KCT_PROBE_ROOT / KCT_PROBE_HOME は自動テスト専用の上書き。
// 本番（Kiro から起動される Hook）では設定されない前提。
function getConfig() {
  const root = process.env.KCT_PROBE_ROOT
    ? path.resolve(process.env.KCT_PROBE_ROOT)
    : path.resolve(__dirname, '..', '..');
  const home = process.env.KCT_PROBE_HOME
    ? path.resolve(process.env.KCT_PROBE_HOME)
    : os.homedir();
  const sandboxDir = path.join(home, 'kiro-control-tower-sandbox');
  return {
    root,
    stateDir: path.join(root, 'state'),
    modeFile: path.join(root, 'state', 'mode'),
    logDir: path.join(root, 'logs'),
    logFile: path.join(root, 'logs', 'permission-requests.jsonl'),
    sandboxDir,
    target: path.join(sandboxDir, 'probe-target.txt'),
  };
}

module.exports = { MODES, getConfig };
