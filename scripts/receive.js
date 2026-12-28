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

// Each receiver belongs to a single decoder window. The renderer never supplies a path.
function receiver(getRoot) {
  const sessions = new Map();
  async function cancel(id) {
    const session = sessions.get(id);
    if (!session) return;
    clearTimeout(session.timer);
    if (session.busy) {
      session.cancelled = true;
      return;
    }
    sessions.delete(id);
    if (session.dir) await fsp.rm(session.dir, { recursive: true, force: true, maxRetries: 3 });
  }
  async function write(id, index, count, bytes) {
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
        !Number.isInteger(count) || count < 1 || count > 255 ||
        !Number.isInteger(index) || index < 0 || index >= count ||
        !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_BLOCK) {
      throw new Error('Invalid block');
    }
    let session = sessions.get(id);
    if (!session) {
      if (sessions.size >= 4) throw new Error('Too many transfers');
      session = { count, indices: new Set(), root: getRoot() };
      sessions.set(id, session);
    }
    if (session.busy || session.count !== count || session.indices.has(index)) throw new Error('Conflicting block');
    session.busy = true;
    clearTimeout(session.timer);
    session.timer = null;
    try {
      if (!session.dir) {
        await fsp.mkdir(session.root, { recursive: true });
        session.dir = await fsp.mkdtemp(path.join(session.root, '.incoming-'));
      }
      await fsp.writeFile(path.join(session.dir, String(index)), bytes, { flag: 'wx', mode: 0o600 });
      session.indices.add(index);
      if (session.cancelled) throw new Error('Transfer cancelled');
      if (session.indices.size === count) return await publish(session.dir, count);
      session.timer = setTimeout(() => cancel(id).catch(console.error), IDLE_MS);
      session.timer.unref();
    } finally {
      session.busy = false;
      if (!session.timer || session.cancelled || session.indices.size === count) await cancel(id);
    }
  }
  return { write, cancel, close: () => Promise.all([...sessions.keys()].map(cancel)) };
}

module.exports = receiver;
