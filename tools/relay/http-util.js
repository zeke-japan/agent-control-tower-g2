'use strict';
// HTTP 共通処理（本文サイズ上限つきの JSON 読み取り）。中継サーバーと G2 リスナーで共有する。
const { RelayError } = require('./store');
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) return reject(new RelayError(413, 'too_large'));
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) over = true;
      else chunks.push(c);
    });
    req.on('end', () => (over ? reject(new RelayError(413, 'too_large')) : resolve(Buffer.concat(chunks))));
    req.on('error', () => reject(new RelayError(400, 'bad_request')));
  });
}

async function readJson(req, max) {
  const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (ct !== 'application/json') throw new RelayError(415, 'unsupported_media_type');
  let v;
  try {
    v = JSON.parse((await readBody(req, max)).toString('utf8'));
  } catch (e) {
    if (e instanceof RelayError) throw e;
    throw new RelayError(400, 'bad_json');
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new RelayError(400, 'bad_json');
  return v;
}

module.exports = { readBody, readJson };
