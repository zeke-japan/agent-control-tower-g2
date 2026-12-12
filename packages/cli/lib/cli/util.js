'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MARKER } = require('./constants');

class CliError extends Error {
  constructor(code, what, fix) {
    super(what);
    this.code = code;
    this.what = what;
    this.fix = fix;
  }
}
class Interrupted extends Error {
  constructor() {
    super('interrupted');
  }
}
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const sha256File = (f) => sha256(fs.readFileSync(f));
const say = (ctx, s = '') => ctx.stdout.write(s + '\n');

// Atomic write: temp file in the same directory, then rename. Never leaves a half-written target.
function writeAtomic(file, data, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode, flag: 'wx' });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
}
// mkdir -p that reports which directories it created (so uninstall can remove exactly those if empty).
function mkdirTracked(dir, mode, created) {
  const missing = [];
  for (let d = dir; !fs.existsSync(d); d = path.dirname(d)) missing.unshift(d);
  for (const d of missing) {
    fs.mkdirSync(d, { mode });
    fs.chmodSync(d, mode);
    if (created && !created.includes(d)) created.push(d);
  }
}
const exists = (f) => {
  try {
    fs.lstatSync(f);
    return true;
  } catch {
    return false;
  }
};
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
function rmdirIfEmpty(d) {
  try {
    fs.rmdirSync(d);
    return true;
  } catch {
    return false;
  }
}
// POSIX shell quoting (single quotes) and the reverse for the simple commands we write.
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
function shellWords(cmd) {
  const words = [];
  let cur = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === "'") {
      cur = cur || '';
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return null;
      cur += cmd.slice(i + 1, end);
      i = end;
    } else if (ch === '\\' && cmd[i + 1] !== undefined) {
      cur = (cur || '') + cmd[++i];
    } else if (/\s/.test(ch)) {
      if (cur !== null) words.push(cur);
      cur = null;
    } else cur = (cur || '') + ch;
  }
  if (cur !== null) words.push(cur);
  return words;
}
const isOurHookDoc = (doc) => !!doc && Array.isArray(doc.hooks) && doc.hooks.some((h) => h && typeof h.description === 'string' && h.description.startsWith(MARKER));

// Line reader over any readable stream. EOF yields null. Only attached when something is actually asked.
class LineReader {
  constructor(stream) {
    this.s = stream;
    this.buf = '';
    this.ended = false;
    this.waiters = [];
    this.onData = (c) => {
      this.buf += c.toString();
      this.flush();
    };
    this.onEnd = () => {
      this.ended = true;
      this.flush();
    };
    stream.on('data', this.onData);
    stream.on('end', this.onEnd);
    stream.on('close', this.onEnd);
  }
  flush() {
    while (this.waiters.length) {
      const i = this.buf.indexOf('\n');
      if (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        this.waiters.shift().res(line.replace(/\r$/, ''));
      } else if (this.ended) {
        const rest = this.buf;
        this.buf = '';
        this.waiters.shift().res(rest ? rest : null);
      } else break;
    }
  }
  line(signal) {
    return new Promise((res, rej) => {
      if (signal && signal.aborted) return rej(new Interrupted());
      const w = { res };
      this.waiters.push(w);
      if (signal) signal.addEventListener('abort', () => {
        this.waiters = this.waiters.filter((x) => x !== w);
        rej(new Interrupted());
      }, { once: true });
      this.flush();
    });
  }
  close() {
    this.s.removeListener('data', this.onData);
    this.s.removeListener('end', this.onEnd);
    this.s.removeListener('close', this.onEnd);
    if (this.s.pause) this.s.pause();
  }
}
// Interruptible wait (injected sleep + abort signal).
async function wait(ctx, ms) {
  if (ctx.signal && ctx.signal.aborted) throw new Interrupted();
  await ctx.sleep(ms, ctx.signal);
  if (ctx.signal && ctx.signal.aborted) throw new Interrupted();
}
const defaultSleep = (ms, signal) => new Promise((resolve) => {
  if (signal && signal.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() {
    clearTimeout(t);
    if (signal) signal.removeEventListener('abort', done);
    resolve();
  }
  if (signal) signal.addEventListener('abort', done, { once: true });
});
module.exports = { CliError, Interrupted, sha256, sha256File, say, writeAtomic, mkdirTracked, exists, readJson, rmdirIfEmpty, shq, shellWords, isOurHookDoc, LineReader, wait, defaultSleep };
