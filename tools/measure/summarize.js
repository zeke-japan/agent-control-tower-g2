'use strict';
// 実測ログ（logs/permission-measure.jsonl）の集計。値は含まれないログだけを読む。
// 使い方: node tools/measure/summarize.js [ログファイル]
//
// 出力:
//   - 入力の形ごとの件数（tool × capability × tool_input のキー × permission のキー）
//   - 分類（影）の割合: 遠隔承認できる割合（A）と、承認待ちを認識できる割合（A + B + C の通知）を別々に示す
//   - 理由コード、シェルの性質、パス・URL の性質の内訳
const fs = require('node:fs');
const path = require('node:path');

function summarize(lines) {
  const recs = [];
  let errors = 0;
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const j = JSON.parse(l);
      if (j.error) errors++;
      else recs.push(j);
    } catch {
      errors++;
    }
  }
  const count = (arr, keyFn) => {
    const m = new Map();
    for (const r of arr) {
      const k = keyFn(r);
      if (k === null || k === undefined) continue;
      m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  const keysOf = (o) => (o && !o._type ? Object.keys(o).map((k) => `${k}:${o[k].type}`).join(',') : o ? `<${o._type}>` : '-');
  const n = recs.length;
  const tiers = { A: 0, B: 0, C: 0 };
  for (const r of recs) if (r.policy && r.policy.tier in tiers) tiers[r.policy.tier]++;
  const pct = (x) => (n ? Math.round((x / n) * 1000) / 10 : 0);
  return {
    total: n,
    errors,
    shapes: count(recs, (r) => `${r.tool} | ${r.capability} | in{${keysOf(r.tool_input)}} | perm{${keysOf(r.permission)}}`),
    relations: count(recs, (r) => (Object.keys(r.rel || {}).length ? `${r.tool}: ${JSON.stringify(r.rel)}` : null)),
    tiers,
    // 遠隔承認できる割合（A）と、承認待ちを認識できる割合（A + B + C。C は値を含まない通知）は別の指標
    remote_allow_pct: pct(tiers.A),
    remote_deny_pct: pct(tiers.A + tiers.B),
    recognizable_pct: pct(tiers.A + tiers.B + tiers.C),
    reasons: count(recs, (r) => (r.policy ? `${r.policy.tier} ${r.policy.kind}: ${r.policy.reasons.join('+')}` : null)),
    shell_heads: count(recs.filter((r) => r.shell), (r) => `${r.shell.head} ${r.shell.sub ?? ''}`.trim()),
    shell_ops: count(recs.filter((r) => r.shell), (r) => Object.entries(r.shell.ops).filter(([, v]) => v).map(([k]) => k).join('+') || '(none)'),
    shell_len: count(recs.filter((r) => r.shell), (r) => (r.shell.len <= 50 ? '<=50' : r.shell.len <= 100 ? '51-100' : r.shell.len <= 300 ? '101-300' : '>300')),
    paths: count(recs.filter((r) => r.path), (r) => `${r.tool}: abs=${r.path.absolute} norm=${r.path.normalized} in_cwd=${r.path.inside_cwd} kind=${r.path.kind ?? '-'} canonical=${r.path.canonical ?? '-'} secret=${r.path.secret_name} protected=${r.path.protected}`),
    urls: count(recs.filter((r) => r.url), (r) => `${r.tool}: ${r.url.scheme} query=${r.url.has_query} host=${r.url.host_kind} secret=${r.url.secret_like}`),
  };
}
function print(s) {
  const out = [];
  out.push(`records: ${s.total}  (errors: ${s.errors})`);
  out.push(`tiers (shadow): A=${s.tiers.A} B=${s.tiers.B} C=${s.tiers.C}`);
  out.push(`  remote Allow possible (A):        ${s.remote_allow_pct}%`);
  out.push(`  remote Deny possible (A+B):       ${s.remote_deny_pct}%`);
  out.push(`  pending recognizable (A+B+C):     ${s.recognizable_pct}%`);
  for (const [title, rows] of [
    ['input shapes', s.shapes], ['permission relations', s.relations], ['reasons', s.reasons], ['shell heads', s.shell_heads],
    ['shell operators', s.shell_ops], ['shell length', s.shell_len], ['path features', s.paths], ['url features', s.urls],
  ]) {
    out.push('', `## ${title}`);
    for (const [k, v] of rows) out.push(`${String(v).padStart(5)}  ${k}`);
  }
  return out.join('\n');
}
module.exports = { summarize, print };
if (require.main === module) {
  const file = process.argv[2] || path.resolve(__dirname, '..', '..', 'logs', 'permission-measure.jsonl');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    console.error(`no log: ${file}`);
    process.exit(1);
  }
  console.log(print(summarize(text.split('\n'))));
}
