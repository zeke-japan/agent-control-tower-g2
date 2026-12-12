#!/usr/bin/env node
// Builds the public repository as a fresh, single-commit Git repository from an allowlist of tracked files.
// The development repository and its history are not changed. Nothing is pushed.
//
//   ACT_PUBLIC_AUTHOR_NAME="Takahiro Fujita" ACT_PUBLIC_AUTHOR_EMAIL="<id>+zeke-japan@users.noreply.github.com" \
//     node scripts/make-public-snapshot.mjs ../act-public
//
// Forbidden strings (for example the AWS account ID, local user paths, other services' names) are read from the
// untracked file .public-forbidden (one per line) so that they are never written into the public files themselves.
// The run stops, and removes the output, if any published file contains a forbidden string or a credential pattern.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
const fail = (m) => {
  console.error(`snapshot: ${m}`);
  process.exit(1);
};
const out = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!out) fail('usage: node scripts/make-public-snapshot.mjs <output-dir>');
if (out === root || out.startsWith(root + path.sep)) fail('the output directory must be outside the development repository');
if (fs.existsSync(out)) fail(`${out} already exists; remove it or choose another directory`);
const name = process.env.ACT_PUBLIC_AUTHOR_NAME;
const email = process.env.ACT_PUBLIC_AUTHOR_EMAIL;
if (!name || !email || !/@users\.noreply\.github\.com$/.test(email)) fail('set ACT_PUBLIC_AUTHOR_NAME and ACT_PUBLIC_AUTHOR_EMAIL (a GitHub noreply address)');
if (git('status', '--porcelain').trim()) fail('the working tree has uncommitted changes; commit first so the snapshot matches a commit');

const allow = fs.readFileSync(path.join(root, 'scripts', 'public-allowlist.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
const files = tracked.filter((f) => allow.some((a) => (a.endsWith('/') ? f.startsWith(a) : f === a)));
for (const a of allow) if (!files.some((f) => (a.endsWith('/') ? f.startsWith(a) : f === a))) fail(`allowlist entry matches no tracked file: ${a}`);

// ---- checks on every published file ----
const forbiddenFile = path.join(root, '.public-forbidden');
const forbidden = fs.existsSync(forbiddenFile) ? fs.readFileSync(forbiddenFile, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];
if (!forbidden.length) fail('.public-forbidden is missing or empty (put the AWS account ID, local paths and other private strings there)');
const patterns = [
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AWS access key ID', (m) => m !== 'AKIAABCDEFGHIJKLMNOP'], // the fixed fake key used by tests is allowed
  [/\bASIA[0-9A-Z]{16}\b/g, 'AWS temporary key ID', () => true],
  [/aws_secret_access_key\s*=\s*\S+/gi, 'AWS secret key', (m) => !/=\s*abc['"]?,?$/i.test(m)], // the fake value used by policy tests is allowed
  [/\bact(pc|g2|wk)_[A-Za-z0-9_-]{43}\b/g, 'ACT token', () => true],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/g, 'private key', () => true],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.local\b/g, 'local machine e-mail', () => true],
];
const problems = [];
for (const f of files) {
  const text = fs.readFileSync(path.join(root, f), 'utf8');
  for (const s of forbidden) if (text.includes(s)) problems.push(`${f}: contains a forbidden string from .public-forbidden`);
  for (const [re, what, real] of patterns) for (const m of text.match(re) || []) if (real(m)) problems.push(`${f}: ${what}`);
}
if (problems.length) fail(`not published:\n  ${[...new Set(problems)].join('\n  ')}`);

// ---- write the snapshot and commit it once ----
for (const f of files) {
  const dst = path.join(out, f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(root, f), dst);
  if ((fs.statSync(path.join(root, f)).mode & 0o111) !== 0) fs.chmodSync(dst, 0o755);
}
const src = git('rev-parse', '--short', 'HEAD').trim();
const g = (...a) => execFileSync('git', a, { cwd: out, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email } });
g('init', '-q', '-b', 'main');
g('add', '-A');
const version = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'cli', 'package.json'), 'utf8')).version;
g('commit', '-q', '-m', `Agent Control Tower ${version}`);
console.log(`snapshot: ${files.length} files from ${src} → ${out} (one commit by ${name} <${email}>). Not pushed.`);
