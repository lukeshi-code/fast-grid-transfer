'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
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
  const receive = receiver(root, (res, code, json) => res.writeHead(code).end(JSON.stringify(json)));
  const server = http.createServer((req, res) => receive(req, res, req.url));
  // Exercise the HTTP parser and streaming request body without opening a TCP port.
  const origin = 'http://127.0.0.1:3000';
  function request(url, { method, headers, body }) {
    return new Promise((resolve, reject) => {
      const [client, peer] = require('node:stream').duplexPair();
      peer.remoteAddress = '127.0.0.1';
      server.emit('connection', peer);
      const req = http.request(url, {
        method, headers: { ...headers, connection: 'close', 'content-length': body?.length || 0 },
        createConnection: () => client
      }, res => {
        let json = '';
        res.on('data', chunk => json += chunk);
        res.on('end', () => resolve({
          status: res.statusCode, ok: res.statusCode === 200, json: () => JSON.parse(json)
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const base = '/api/receive/' + crypto.randomBytes(16).toString('hex') + '/';
  const put = (part, body, source = origin) => request(origin + base + part, {
    method: body ? 'PUT' : 'DELETE', headers: { origin: source, 'x-grid-transfer': '1' }, body
  });
  return { root, origin, put, request };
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

test('DiskWriter sends reversed blocks over HTTP and publishes only verified data', async t => {
  const { origin, root, request } = await setup(t);
  t.mock.method(global, 'fetch', (url, opts) =>
    request(origin + url, { ...opts, headers: { ...opts.headers, origin } }));
  const writer = new DiskWriter(2);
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
  const { put } = await setup(t);
  for (const data of [Buffer.from('abc'.repeat(100000)), Buffer.alloc(0)]) {
    const result = await (await put('0/1', pack(data, true, '文件.tar'))).json();
    assert.equal(path.basename(result.saved), '文件.tar');
    assert.deepEqual(await fs.readFile(result.saved), data);
  }
});

test('rejects corruption, invalid lengths, unsafe names and cross-origin writes', async t => {
  const { root, put } = await setup(t);
  const data = Buffer.from('payload');
  const bad = pack(data, false);
  bad[16] ^= 1;
  assert.equal((await put('0/1', bad, 'https://example.org')).status, 403);
  assert.match((await (await put('0/1', bad)).json()).error, /SHA-256/);
  bad.writeUInt32LE(1, 8);
  assert.equal((await put('0/1', bad)).status, 422);
  assert.equal((await put('0/1', pack(data, false, '../evil'))).status, 422);
  assert.equal((await put('0/1', pack(data, true).subarray(0, -1))).ok, false);
  assert.deepEqual(await fs.readdir(root), []);
});

test('rejects duplicate blocks and removes cancelled transfers', async t => {
  const { root, put } = await setup(t);
  const data = Buffer.from('partial');
  assert.equal((await put('1/2', data)).status, 200);
  assert.equal((await put('1/2', data)).status, 409);
  assert.equal((await put('2/2', data)).status, 400);
  assert.equal((await put('0/2')).status, 200);
  assert.deepEqual(await fs.readdir(root), []);
});

test('browser download verifies the same FGS2 header and rejects damaged payloads', async () => {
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
  t.mock.method(global, 'fetch', async (url, opts) => {
    calls.push(opts.method);
    return { ok: true, json: async () => ({ ok: true }) };
  });
  const writer = new DiskWriter(3);
  const first = writer.write(0, Buffer.from('a'));
  const second = writer.write(1, Buffer.from('b'));
  const overflow = writer.write(2, Buffer.from('c'));
  writer.cancel();
  await assert.rejects(overflow, /too slow/);
  await Promise.all([first, second]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['DELETE']);
});
