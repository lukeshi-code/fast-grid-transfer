'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { gzipSync } = require('node:zlib');
const receiver = require('../scripts/receive');
const { TransferQuality, DiskWriter } = require('../decoder/transfer');

function pack(data, gzip, name = 'sample.bin') {
  const header = Buffer.alloc(48 + Buffer.byteLength(name));
  header.write('FGS2');
  header[4] = 4;
  header[5] = gzip ? 8 : 0;
  header.writeUInt16LE(header.length - 48, 6);
  header.writeUInt32LE(data.length, 8);
  header.writeUInt32LE(32, 12);
  crypto.createHash('sha256').update(data).digest().copy(header, 16);
  header.write(name, 48);
  return Buffer.concat([header, gzip ? gzipSync(data) : data]);
}

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'grid-test-'));
  const bridge = receiver(() => root);
  t.after(async () => {
    await bridge.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, bridge, id: crypto.randomBytes(16).toString('hex') };
}

test('rolling quality expires old scans and flags frozen progress', () => {
  const q = new TransferQuality();
  q.record(0, 2, 1);
  q.record(1, 0, 0);
  assert.deepEqual(q.snapshot(100), { full: 50, redundant: 50, signal: 50, stalled: false });
  assert.deepEqual(q.snapshot(5000), { full: 0, redundant: 0, signal: 0, stalled: true });
  q.record(6000, 1, 1);
  assert.equal(q.snapshot(6000).stalled, false);
});

test('DiskWriter streams reversed blocks and publishes only verified data', async t => {
  const { root, bridge } = await setup(t);
  const writer = new DiskWriter(2, bridge);
  const data = crypto.randomBytes(17 * 1024 * 1024);
  const stream = pack(data, false);
  const split = 16 * 1024 * 1024;
  assert.equal(await writer.write(1, stream.subarray(split)), undefined);
  assert.equal((await fs.readdir(root)).filter(n => !n.startsWith('.')).length, 0);
  const saved = await writer.write(0, stream.subarray(0, split));
  assert.deepEqual(await fs.readFile(saved), data);
  assert.equal((await fs.readdir(root)).length, 1);
});

test('gzip, UTF-8 names and repeated filenames preserve both outputs', async t => {
  const { bridge } = await setup(t);
  for (const data of [Buffer.from('abc'.repeat(100000)), Buffer.alloc(0)]) {
    const result = await new DiskWriter(1, bridge).write(0, pack(data, true, '文件.tar'));
    assert.equal(path.basename(result), '文件.tar');
    assert.deepEqual(await fs.readFile(result), data);
  }
});

test('rejects corruption, invalid lengths, unsafe names and invalid IDs', async t => {
  const { root, bridge, id } = await setup(t);
  const data = Buffer.from('payload');
  const bad = pack(data, false);
  bad[16] ^= 1;
  await assert.rejects(bridge.write('invalid', 0, 1, bad), /Invalid block/);
  await assert.rejects(bridge.write(id, 0, 1, bad), /SHA-256/);
  bad.writeUInt32LE(1, 8);
  await assert.rejects(bridge.write(id, 0, 1, bad), /declared size/);
  await assert.rejects(bridge.write(id, 0, 1, pack(data, false, '../evil')), /Invalid filename/);
  await assert.rejects(bridge.write(id, 0, 1, pack(data, true).subarray(0, -1)));
  assert.deepEqual(await fs.readdir(root), []);
});

test('rejects duplicate blocks and removes cancelled transfers', async t => {
  const { root, bridge, id } = await setup(t);
  const data = Buffer.from('partial');
  await bridge.write(id, 1, 2, data);
  await assert.rejects(bridge.write(id, 1, 2, data), /Conflicting/);
  await assert.rejects(bridge.write(id, 2, 2, data), /Invalid/);
  await bridge.cancel(id);
  assert.deepEqual(await fs.readdir(root), []);
});

test('memory mode verifies the same FGS2 header and rejects damaged payloads', async () => {
  const vm = require('node:vm');
  const env = vm.createContext({ TextDecoder, Blob, Response, DecompressionStream, crypto: crypto.webcrypto });
  for (const script of ['../shared/stream-header.js', '../decoder/transfer.js']) {
    vm.runInContext(await fs.readFile(path.join(__dirname, script), 'utf8'), env);
  }
  const data = Buffer.from('browser test');
  const file = await env.verifyBrowserFile(pack(data, true));
  assert.deepEqual(Buffer.from(file.bytes), data);
  const bad = pack(data, false);
  bad[16] ^= 1;
  await assert.rejects(env.verifyBrowserFile(bad), /SHA-256/);
  bad.writeUInt32LE(0, 12);
  await assert.rejects(env.verifyBrowserFile(bad), /metadata/);
});

test('disk queue rejects overflow and skips queued work on cancel', async t => {
  const calls = [];
  const writer = new DiskWriter(3, {
    write: async () => calls.push('write'),
    cancel: async () => calls.push('cancel')
  });
  const first = writer.write(0, Buffer.from('a'));
  const second = writer.write(1, Buffer.from('b'));
  const overflow = writer.write(2, Buffer.from('c'));
  await writer.cancel();
  await assert.rejects(overflow, /too slow/);
  await Promise.all([first, second]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['cancel']);
});
