'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { Writable } = require('node:stream');
const receiver = require('../scripts/receive');
const parseHeader = require('../shared/stream-header');

const MiB = 1024 * 1024;
function fixture(t, failWrite = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-gzip-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const temp = path.join(dir, 'scratch.gz');
  const root = {
    async getFileHandle(name) {
      assert.match(name, /^grid-send-[a-f0-9-]+\.gz$/);
      fs.writeFileSync(temp, '');
      return {
        createWritable: async () => failWrite
          ? new WritableStream({ write() { throw new Error('No space'); } })
          : Writable.toWeb(fs.createWriteStream(temp)),
        getFile: async () => fs.openAsBlob(temp)
      };
    },
    async removeEntry() { fs.unlinkSync(temp); }
  };
  const worker = {
    crypto: crypto.webcrypto, Uint8Array, Uint32Array, TextEncoder, performance, setTimeout,
    navigator: { storage: { getDirectory: async () => root } },
    CompressionStream, Blob, Response, importScripts() {},
    postMessage(msg) { if (msg.type === 'loaded') worker.metadata = msg.meta; }
  };
  worker.self = worker;
  vm.createContext(worker);
  for (const entry of ['shared/protocol.js', 'encoder/fast-grid-encoder-worker.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', entry), 'utf8'), worker);
  }
  // Inspect encoder input before packet generation. The Electron smoke test
  // runs the real WASM encoder and the browser's storage implementation.
  worker.initRaptor = async () => {};
  worker.getBlockPackets = async () => {};
  return { worker, temp, dir };
}

function source(bytes, name = 'test.bin') {
  const reads = [];
  return {
    name, size: bytes.length, reads, lastModified: 1000,
    async arrayBuffer() { throw new Error('Attempted to read the entire file'); },
    slice(start, end) {
      reads.push(end - start);
      return new Blob([bytes.subarray(start, end)]);
    }
  };
}

test('stream gzip once, replay across the 16 MiB boundary and verify out of order', async t => {
  const { worker, temp, dir } = fixture(t);
  const bytes = Buffer.alloc(34 * MiB + 15);
  crypto.randomFillSync(bytes.subarray(0, 17 * MiB));
  const file = source(bytes);
  await worker.loadFile(file);
  const m = worker.metadata;
  assert.equal(m.compression, 'gzip');
  assert.equal(m.raptorBlocks, 2);
  assert.equal(worker.streamBytes, null);
  assert.equal(fs.statSync(temp).size, m.compressedSize);
  assert.ok(file.reads.every(length => length <= 4 * MiB));
  const sink = receiver(() => dir);
  const id = crypto.randomBytes(16).toString('hex');
  const replay = await worker.readStreamRange(16 * MiB - 7, 15);
  let saved;
  for (const index of [1, 0]) {
    const block = worker.raptorBlocks[index];
    const packed = await worker.readStreamRange(block.offset, block.length);
    saved = await sink.write(id, index, 2, packed);
  }
  assert.ok(fs.readFileSync(saved).equals(bytes));
  assert.deepEqual(await worker.readStreamRange(16 * MiB - 7, 15), replay);
  assert.equal(file.reads.reduce((a, b) => a + b, 0), file.size);
});

test('a folder is compressed as one TAR stream including pads and end markers', async t => {
  const { worker } = fixture(t);
  worker.LARGE_FILE_STREAM_THRESHOLD = 1024;
  worker.HASH_READ_BYTES = 997;
  const first = source(Buffer.alloc(3145, 65), 'code/a.txt');
  const last = source(Buffer.alloc(4343, 66), 'code/b.txt');
  await worker.loadFolder([last, first]);
  assert.equal(worker.metadata.name, 'code.tar');
  assert.equal(worker.metadata.compression, 'gzip');
  const packed = await worker.readStreamRange(0, worker.streamLength);
  assert.equal(packed[5], 4 | 8);
  const h = parseHeader(packed, true);
  const tar = require('node:zlib').gunzipSync(packed.subarray(h.start));
  assert.equal(tar.length, h.size);
  assert.equal(tar.toString('utf8', 0, 10), 'code/a.txt');
  assert.equal(tar.toString('utf8', 4096, 4106), 'code/b.txt');
  assert.ok(tar.subarray(512, 512 + first.size).equals(Buffer.alloc(first.size, 65)));
  assert.ok(tar.subarray(4608, 4608 + last.size).equals(Buffer.alloc(last.size, 66)));
  assert.ok(tar.subarray(-1024).equals(Buffer.alloc(1024)));
  assert.ok(crypto.createHash('sha256').update(tar).digest().equals(h.sha256));
});

for (const fail of [false, true]) {
  test(fail ? 'cache write failure preserves raw bytes and digest' : 'incompressible data discards temporary gzip', async t => {
    const { worker, temp } = fixture(t, fail);
    worker.LARGE_FILE_STREAM_THRESHOLD = 1024;
    worker.HASH_READ_BYTES = 64000;
    const bytes = crypto.randomBytes(MiB);
    await worker.loadFile(source(bytes));
    assert.equal(worker.metadata.compression, 'none');
    assert.match(worker.metadata.compressionNote, fail ? /缓存不可用/ : /无收益/);
    assert.equal(fs.existsSync(temp), false);
    const packed = await worker.readStreamRange(0, worker.streamLength);
    const h = parseHeader(packed, true);
    assert.equal(h.gzip, false);
    assert.ok(bytes.equals(packed.subarray(h.start)));
    assert.ok(crypto.createHash('sha256').update(bytes).digest().equals(h.sha256));
  });
}

test('oversize input fails before the 32-bit source length can wrap', async t => {
  const { worker, temp } = fixture(t);
  await assert.rejects(worker.loadFile({ name: 'oversize', size: 2 ** 32 }), /4 GiB/);
  assert.equal(fs.existsSync(temp), false);
});

test('a source read failure aborts gzip and removes the partial file', async t => {
  const { worker, temp } = fixture(t);
  worker.LARGE_FILE_STREAM_THRESHOLD = 1024;
  worker.HASH_READ_BYTES = 65536;
  const file = source(crypto.randomBytes(131072));
  const slice = file.slice;
  file.slice = (start, end) => {
    if (start) throw new Error('Source disconnected');
    return slice(start, end);
  };
  await assert.rejects(worker.loadFile(file), /Source disconnected/);
  assert.equal(fs.existsSync(temp), false);
  assert.equal(worker.metadata, undefined);
});
