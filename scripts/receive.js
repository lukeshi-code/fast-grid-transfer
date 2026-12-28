'use strict';

const parseGridHeader = require('../shared/stream-header');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');

const MAX_BLOCK = 16 * 1024 * 1024;
const IDLE_MS = 30 * 60 * 1000;

function local(req) {
  const host = req.headers.host;
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) &&
    req.headers.origin === (req.socket.encrypted ? 'https://' : 'http://') + host;
}

async function publish(dir, count) {
  const first = await fsp.open(path.join(dir, '0'));
  const header = Buffer.alloc(48 + 65535);
  let length;
  try {
    length = (await first.read(header, 0, header.length, 0)).bytesRead;
  } finally {
    await first.close();
  }
  const { name, size: expected, sha256, gzip, start } = parseGridHeader(header.subarray(0, length), true);
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || /[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) throw new Error('Invalid filename');
  const hash = crypto.createHash('sha256');
  let size = 0;
  async function* blocks() {
    for (let i = 0; i < count; i++) {
      yield* fs.createReadStream(path.join(dir, String(i)), { start: i ? 0 : start });
    }
  }
  async function* verify(source) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > expected) throw new Error('File exceeds declared size');
      hash.update(chunk);
      yield chunk;
    }
    if (size !== expected) throw new Error('File size mismatch');
    if (!hash.digest().equals(sha256)) throw new Error('SHA-256 mismatch');
  }
  const part = path.join(dir, 'output.part');
  const stages = [blocks()];
  if (gzip) stages.push(createGunzip());
  await pipeline(...stages, verify, fs.createWriteStream(part, { flags: 'wx', mode: 0o600 }));
  // A fresh directory preserves the original name without overwriting earlier transfers.
  const dest = await fsp.mkdtemp(path.join(path.dirname(dir), 'received-'));
  try {
    await fsp.rename(part, path.join(dest, name));
  } catch (err) {
    await fsp.rmdir(dest);
    throw err;
  }
  return path.join(dest, name);
}

function receiver(root, send) {
  const sessions = new Map();
  async function remove(id, session) {
    clearTimeout(session.timer);
    sessions.delete(id);
    await fsp.rm(session.dir, { recursive: true, force: true, maxRetries: 3 })
      .catch(err => console.error('Transfer cleanup failed', err));
  }
  return async function receive(req, res, url) {
    const fail = (code, error) => send(res, code, { ok: false, error });
    if (!local(req) || req.headers['x-grid-transfer'] !== '1') return fail(403, 'Local access only');
    const match = /^\/api\/receive\/([a-f0-9]{32})\/(\d{1,3})\/(\d{1,3})$/.exec(url);
    if (!match) return fail(400, 'Invalid transfer URL');
    const [, id, index, total] = match;
    const count = Number(total);
    const key = String(Number(index));
    let session = sessions.get(id);
    if (session?.busy) return fail(409, 'Transfer busy');
    if (req.method === 'DELETE') {
      if (session) await remove(id, session);
      return send(res, 200, { ok: true });
    }
    const size = Number(req.headers['content-length']);
    if (req.method !== 'PUT' || !(size > 0 && size <= MAX_BLOCK) ||
        count > 255 || Number(index) >= count) return fail(400, 'Invalid block');
    if (!session) {
      if (sessions.size >= 4) return fail(429, 'Too many transfers');
      session = { count, indices: new Set(), dir: path.join(root, '.incoming-' + id) };
      sessions.set(id, session);
    }
    if (session.count !== count || session.indices.has(key)) return fail(409, 'Conflicting block');
    session.busy = true;
    clearTimeout(session.timer);
    try {
      if (!session.indices.size) {
        await fsp.mkdir(root, { recursive: true });
        await fsp.mkdir(session.dir, { mode: 0o700 });
        session.created = true;
      }
      const output = fs.createWriteStream(path.join(session.dir, key), { flags: 'wx', mode: 0o600 });
      await pipeline(req, output);
      if (output.bytesWritten !== size) throw new Error('Incomplete block');
      session.indices.add(key);
      if (session.indices.size === count) {
        const saved = await publish(session.dir, count);
        await remove(id, session);
        return send(res, 200, { ok: true, saved });
      }
      session.busy = false;
      session.timer = setTimeout(() => remove(id, session), IDLE_MS).unref();
      send(res, 200, { ok: true });
    } catch (err) {
      if (session.created) await remove(id, session);
      else sessions.delete(id);
      fail(err.code ? 500 : 422, err.message);
    }
  };
}

module.exports = receiver;
