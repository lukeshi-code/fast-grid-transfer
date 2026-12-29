var test = require('node:test');
var assert = require('node:assert/strict');
var fs = require('node:fs');
var path = require('node:path');
var vm = require('node:vm');

var root = path.resolve(__dirname, '..');

function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

function parseInlineScripts(file) {
  var html = read(file);
  var scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map(function(m) { return m[1]; });
  scripts.forEach(function(script) { new Function(script); });
  return scripts.length;
}

test('fast grid pages parse', function() {
  assert.equal(parseInlineScripts('index.html'), 1);
  assert.equal(parseInlineScripts('encoder/index.html'), 1);
  assert.equal(parseInlineScripts('decoder/index.html'), 1);
  assert.equal(parseInlineScripts('delta/index.html'), 1);
  new Function(read('encoder/fast-grid-encoder-worker.js'));
  new Function(read('decoder/fast-grid-worker.js'));
  new Function(read('decoder/frame-preprocess-worker.js'));
});

test('main pages use fast grid, not the old QR pipeline', function() {
  var combined = [
    read('index.html'),
    read('encoder/index.html'),
    read('decoder/index.html'),
    read('delta/index.html'),
    read('decoder/fast-grid-worker.js')
  ].join('\n');
  assert.match(combined, /Fast Grid/);
  assert.doesNotMatch(combined, /jsQR|qrcode|ReedSolomon|BarcodeDetector/);
});

test('old QR assets are removed from active directories', function() {
  [
    'encoder/qrcode.js',
    'encoder/reedsolomon.js',
    'decoder/jsQR.min.js',
    'decoder/reedsolomon.js',
    'shared/reedsolomon.js'
  ].forEach(function(file) {
    assert.equal(fs.existsSync(path.join(root, file)), false, file);
  });
});

test('capture preprocessor returns transferable image data', function() {
  var posted = null;
  var bitmapClosed = false;
  var drawArgs = null;
  var fakeContext = {
    imageSmoothingEnabled: true,
    drawImage: function() { drawArgs = Array.from(arguments); },
    getImageData: function() {
      return { width: 4, height: 2, data: new Uint8ClampedArray(4 * 2 * 4) };
    }
  };
  var context = {
    self: {
      postMessage: function(message, transfers) {
        posted = { message: message, transfers: transfers };
      }
    },
    performance: { now: function() { return 1; } },
    OffscreenCanvas: function(width, height) {
      this.width = width;
      this.height = height;
      this.getContext = function() { return fakeContext; };
    }
  };
  vm.runInNewContext(read('decoder/frame-preprocess-worker.js'), context);
  context.self.onmessage({
    data: {
      type: 'frame',
      frame: {
        displayWidth: 8,
        displayHeight: 6,
        close: function() { bitmapClosed = true; }
      },
      sourceX: 1,
      sourceY: 2,
      sourceW: 6,
      sourceH: 4,
      targetW: 4,
      targetH: 2,
      scan: { frameSeq: 3, roi: true },
      session: 7
    }
  });

  assert.equal(bitmapClosed, true);
  assert.equal(posted.message.type, 'frame');
  assert.equal(posted.message.session, 7);
  assert.match(posted.message.fingerprint, /^4x2:/);
  assert.equal(posted.transfers[0], posted.message.image.data.buffer);
  assert.deepEqual(drawArgs.slice(1), [1, 2, 6, 4, 0, 0, 4, 2]);
});

test('large-file incremental SHA-256 matches the standard digest across chunk boundaries', function() {
  var protocolContext = {};
  vm.runInNewContext(read('shared/protocol.js'), protocolContext);
  var workerContext = {
    self: { FastGridProtocol: protocolContext.FastGridProtocol },
    importScripts: function() {},
    TextEncoder: TextEncoder,
    Uint8Array: Uint8Array,
    Uint32Array: Uint32Array,
    Map: Map,
    Math: Math,
    performance: { now: function() { return 0; } }
  };
  vm.runInNewContext(read('encoder/fast-grid-encoder-worker.js'), workerContext);
  var hasher = new workerContext.Sha256();
  hasher.update(new TextEncoder().encode('The quick brown '));
  hasher.update(new TextEncoder().encode('fox jumps over the lazy dog'));
  assert.equal(
    Buffer.from(hasher.digest()).toString('hex'),
    'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592'
  );
});

test('on-demand stream blocks preserve the header and source byte offsets', async function() {
  var protocolContext = {};
  vm.runInNewContext(read('shared/protocol.js'), protocolContext);
  var workerContext = {
    self: { FastGridProtocol: protocolContext.FastGridProtocol },
    importScripts: function() {},
    TextEncoder: TextEncoder,
    Uint8Array: Uint8Array,
    Uint32Array: Uint32Array,
    Map: Map,
    Math: Math,
    performance: { now: function() { return 0; } }
  };
  vm.runInNewContext(read('encoder/fast-grid-encoder-worker.js'), workerContext);
  var source = new Uint8Array([10, 11, 12, 13, 14, 15]);
  workerContext.streamBytes = null;
  workerContext.streamHeader = new Uint8Array([1, 2, 3, 4]);
  workerContext.payloadSegments = [{
    type: 'file', offset: 0, length: source.length,
    file: { slice: function(start, end) { return { arrayBuffer: async function() { return source.slice(start, end).buffer; } }; } }
  }];
  assert.deepEqual(Array.from(await workerContext.readStreamRange(0, 7)), [1, 2, 3, 4, 10, 11, 12]);
  assert.deepEqual(Array.from(await workerContext.readStreamRange(5, 4)), [11, 12, 13, 14]);
});

test('protocol geometry and synchronized frame rates stay aligned', function() {
  var protocol = read('shared/protocol.js');
  var protocolContext = {};
  vm.runInNewContext(protocol, protocolContext);
  var protocolValues = protocolContext.FastGridProtocol;
  var encoder = read('encoder/index.html');
  var decoder = read('decoder/index.html');
  var encoderWorker = read('encoder/fast-grid-encoder-worker.js');
  var decodeWorker = read('decoder/fast-grid-worker.js');

  assert.equal(protocolValues.totalCols, 360);
  assert.equal(protocolValues.totalRows, 112);
  assert.equal(protocolValues.dataCols, 324);
  assert.equal(protocolValues.dataRows, 108);
  assert.equal(protocolValues.protocolVersion, 14);
  assert.equal(protocolValues.colorBits, 2);
  assert.equal(protocolValues.frameBytes, 8748);
  assert.equal(protocolValues.payloadBytes, 8692);
  assert.equal(protocolValues.frameBytes - protocolValues.headerBytes, protocolValues.payloadBytes);
  assert.deepEqual(Array.from(protocolValues.calibrationRows), [3, 108]);
  assert.deepEqual(Array.from(protocolValues.syncRows), [17, 94]);
  assert.equal(new Set(protocolValues.dataPhysicalRows).size, 108);
  [3, 17, 94, 108].forEach(function(row) {
    assert.equal(protocolValues.dataPhysicalRows.includes(row), false);
  });
  assert.match(encoder, /window\.FastGridProtocol\s*\|\|\s*createProtocolFallback\(\)/);
  assert.match(encoder, /folderInput\.value\s*=\s*''/);
  assert.match(encoder, /restartEncoderWorker\(\)/);
  assert.match(encoder, /msg\.type\s*===\s*'prepare-progress'/);
  assert.match(encoderWorker, /RAPTOR_CHUNK_BYTES\s*=\s*16\s*\*\s*1024\s*\*\s*1024/);
  assert.match(encoderWorker, /LARGE_FILE_STREAM_THRESHOLD\s*=\s*32\s*\*\s*1024\s*\*\s*1024/);
  assert.match(encoderWorker, /function hashPayloadIncrementally\(/);
  assert.match(encoderWorker, /function readStreamRange\(/);
  assert.match(encoderWorker, /new Blob\(parts\)\.arrayBuffer\(\)/);
  assert.match(encoderWorker, /function buildRaptorBlocks\(/);
  assert.match(encoderWorker, /frame\[6\]\s*=\s*block\.index/);
  assert.match(decoder, /raptorDecoders\s*=\s*Object\.create\(null\)/);
  assert.match(decoder, /decodedChunks\[frame\.blockIndex\]/);
  assert.match(decodeWorker, /var blockIndex = frame\[6\]/);
  assert.match(encoder, /var physicalY = DATA_PHYSICAL_ROWS\[y\]/);
  assert.match(decodeWorker, /var physicalY = DATA_PHYSICAL_ROWS\[gy\]/);
  assert.match(encoder, /id="fps"[^>]*max="30"[^>]*value="15"/);
  assert.match(encoder, /id="fps-val">15<\/span>/);
  assert.match(encoder, /requestAnimationFrame\(playbackLoop\)/);
  assert.match(encoder, /playbackAccumulator\s*=\s*Math\.min\(playbackAccumulator\s*\+\s*elapsed,\s*interval\s*\*\s*2\)/);
  assert.match(encoder, /playbackAccumulator\s*>=\s*interval\s*&&\s*tickPlayback\(\)/);
  assert.match(encoder, /playbackAccumulator\s*-=\s*interval/);
  assert.doesNotMatch(encoder, /timestamp\s*-\s*lastPlaybackAt\s*>\s*interval/);
  assert.match(encoder, /createImageData\(TOTAL_COLS,\s*TOTAL_ROWS\)/);
  assert.match(encoder, /logicalCtx\.putImageData\(logicalImage,\s*0,\s*0\)/);
  assert.match(encoder, /pixels\.set\(logicalBasePixels\)/);
  assert.match(encoder, /ctx\.drawImage\(logicalCanvas,/);
  assert.match(encoder, /nextCanvas\.width\s*=\s*TOTAL_COLS/);
  assert.doesNotMatch(encoder, /nextCanvas\.width\s*=\s*optimalW/);
  assert.match(encoder, /RAF ['"]?\s*\+/);
  assert.match(encoder, /recordRenderDuration\(/);
  assert.match(encoder, /Worker waits/);
  assert.match(encoder, /countReadyGrids\(\)/);
  assert.match(encoder, /encodedGridCount\+\+/);
  assert.match(encoder, /playbackFrameCount\+\+/);
  assert.match(encoder, /runtimeMeta\.textContent\s*=.*actualEncodeRate\.toFixed\(1\).*actualPlaybackRate\.toFixed\(1\)/);
  assert.doesNotMatch(decoder, /\['Capture cap'/);
  assert.match(decoder, /CAPTURE_FPS_LIMIT\s*=\s*60/);
  assert.match(decoder, /MIN_SCAN_WIDTH\s*=\s*1280/);
  assert.match(decoder, /function getScanSize\(source\)/);
  assert.match(decoder, /requestVideoFrameCallback\(scanFrame\)/);
  assert.match(decoder, /new MediaStreamTrackProcessor\(\{\s*track:\s*track,\s*maxBufferSize:\s*1\s*\}\)/);
  assert.match(decoder, /trackProcessor\.readable\.getReader\(\)/);
  assert.match(decoder, /queueCaptureFrame\(\{\s*frame:\s*frame,/);
  assert.match(decoder, /capturePath\s*=\s*'TrackProcessor \+ VideoFrame'/);
  assert.match(decoder, /if\s*\(!stream\s*\|\|\s*decodedBlob\s*\|\|\s*trackPumpActive\s*\|\|\s*scanScheduled\)\s*return/);
  assert.match(decoder, /createImageBitmap\(video,/);
  assert.match(decoder, /new Worker\('frame-preprocess-worker\.js'\)/);
  assert.match(decoder, /width:\s*\{\s*ideal:\s*1920,\s*max:\s*1920\s*\}/);
  assert.match(decoder, /height:\s*\{\s*ideal:\s*1080,\s*max:\s*1080\s*\}/);
  assert.match(decoder, /applyConstraints\(\{\s*frameRate:\s*\{\s*ideal:\s*60,\s*max:\s*60\s*\}\s*\}\)/);
  assert.match(decoder, /setDirectTrackPreview\(true\)/);
  assert.match(decoder, /id="capture-placeholder".*已关闭高清预览/);
  assert.match(decoder, /\['Video delivery fps',\s*lastDeliveredFps\]/);
  assert.match(decoder, /\['Capture ready fps',\s*lastCaptureFps\]/);
  assert.match(read('decoder/frame-preprocess-worker.js'), /new OffscreenCanvas\(width,\s*height\)/);
  assert.match(read('decoder/frame-preprocess-worker.js'), /ctx\.getImageData\(/);
  assert.match(decoder, /RECENT_VISUAL_LIMIT\s*=\s*512/);
  assert.match(decoder, /VERIFIED_FINGERPRINT_LIMIT\s*=\s*128/);
  assert.match(decoder, /fingerprintImage\(image\)/);
  assert.match(decoder, /resolveFingerprintScan\(scan,\s*roiSlots\.length\s*>=\s*EXPECTED_GRIDS\)/);
  assert.match(decoder, /recordGridSlotResult\(roiSlots\)/);
  assert.match(decoder, /\['Top grid',\s*formatGridSlotStats\(0\)\]/);
  assert.match(decoder, /\['Bottom grid',\s*formatGridSlotStats\(1\)\]/);
  assert.match(decoder, /\['Weaker slot',\s*weakerGridSlot\(\)\]/);
});

test('playback cycle duration counts both grids per tick', function() {
  const html = read('encoder/index.html');
  const context = { meta: { payloadBytes: 8692, totalFrames: 1932, cycleSymbols: 2358, repairPacketsPerBlock: 426 },
    fps: 30, GRID_COUNT: 2, rateMeta: {}, formatSize: String };
  vm.runInNewContext(html.slice(html.indexOf('function updateRate('), html.indexOf('function resetRuntimeRates(')), context);
  context.updateRate();
  assert.match(context.rateMeta.textContent, /cycle about 39\.3s/);
});

test('grid pair stays proportional, pixel-aligned and inside the stage', function() {
  const html = read('encoder/index.html');
  const fit = vm.runInNewContext('(' + html.slice(html.indexOf('function fitGridPair('),
    html.indexOf('function autoSizeCanvas(')) + ')', { TOTAL_COLS: 360, TOTAL_ROWS: 112 });
  for (const [w,h] of [[320,480],[900,180],[720,452],[1366,768],[1920,1080],[3440,1440],[500,900]]) {
    for (const dpr of [0.8,1,1.25,1.5,1.75,2]) {
      for (const full of [false,true]) {
        const rect = {left: 0.25, top: 1.5, right: w+0.25, bottom: h+1.5};
        const g = fit(rect,dpr,full);
        assert.ok(g.width > 0 && Math.abs(g.width/g.height - 360/112) < 1e-8);
        assert.ok(g.left >= -1e-8 && g.top >= -1e-8 && g.step > g.height);
        assert.ok(g.left+g.width <= w+1e-8 && g.top+g.step+g.height <= h+1e-8);
        if (g.cell >= 1) {
          assert.ok(Number.isInteger(g.cell));
          for (const value of [rect.left+g.left,rect.top+g.top,g.step,g.width,g.height]) {
            assert.ok(Math.abs(value*dpr-Math.round(value*dpr)) < 1e-8);
          }
        }
      }
    }
  }
});

test('compact capture enlargement preserves pixel boundaries within scan budget', function() {
  const page = read('decoder/index.html');
  const size = vm.runInNewContext('(' + page.slice(page.indexOf('function getScanSize('),
    page.indexOf('function getScanSource(')) + ')', {
    FULL_SCAN_MAX_WIDTH: 1920, ROI_SCAN_MAX_WIDTH: 1920, MAX_SCAN_PIXELS: 1920 * 1080, MIN_SCAN_WIDTH: 1280
  });
  for (const sw of [360, 720, 901, 950, 1024, 1100, 1152, 1200, 1250, 1280]) {
    for (const roi of [true, false]) {
      const scan = size({sw, sh: 620, roi});
      assert.ok(scan.scale >= 1 && Number.isInteger(scan.scale));
      assert.ok(scan.width <= 1920 && scan.width * scan.height <= 1920 * 1080);
    }
  }
  assert.equal(size({sw:3840, sh:2160}).scale, 0.5);
});

function gridWorker(file) {
  const worker = { importScripts() {}, Uint8Array, Uint32Array };
  worker.self = worker;
  vm.runInNewContext(read('shared/protocol.js') + '\n' + read(file), worker);
  return worker;
}

test('V14 workers round-trip a four-color packet and reject other bit depths', async function() {
  const rq = await import('../vendor/raptorq/raptorq.js');
  rq.initSync(fs.readFileSync(path.join(root, 'vendor/raptorq/raptorq_bg.wasm')));
  const sender = gridWorker('encoder/fast-grid-encoder-worker.js');
  const receiver = gridWorker('decoder/fast-grid-worker.js');
  const source = Uint8Array.from({ length: 8688 }, (_, i) => i & 255);
  sender.RaptorEncoder = rq.Encoder;
  sender.streamBytes = source;
  sender.streamLength = source.length;
  sender.buildRaptorBlocks();
  let bytes;
  sender.postMessage = msg => { bytes = new Uint8Array(msg.frame); };
  await sender.buildFrame(0);
  assert.equal(bytes.length, 8748);
  assert.equal(bytes[5], 2);
  const identity = [1,0,0,0,1,0,0,0,1];
  const { frame } = receiver.parseFrame(bytes, identity);
  assert.equal(frame.mtu, 8688);
  const decoder = rq.Decoder.with_defaults(BigInt(frame.blockLength), frame.mtu);
  try {
    assert.deepEqual(decoder.add(new Uint8Array(frame.packet)), source);
  } finally {
    decoder.free();
  }
  bytes[5] = 3;
  new DataView(bytes.buffer).setUint32(22, sender.crc32cFrame(bytes, bytes.length), true);
  assert.equal(receiver.parseFrame(bytes, identity).frame, null);
  assert.doesNotMatch(read('encoder/index.html'), /id="color-mode"/);
});

test('compact four-color grids decode at native and enlarged sizes with either V14 calibration strip', function() {
  const worker = gridWorker('decoder/fast-grid-worker.js');
  const p = worker.FastGridProtocol;
  const frame = Buffer.alloc(p.frameBytes);
  frame.set([70,71,70,50,14,2,0,1]);
  for (const [pos,value] of [[12,1],[16,8688],[20,8692],[26,8692],[28,8688],[32,1],[36,324],[38,108]]) {
    frame.writeUInt16LE(value,pos);
  }
  for (let i = p.headerBytes; i < frame.length; i++) frame[i] = (i * 153 + (i >> 3)) & 255;
  frame.writeUInt32LE(worker.crc32cFrame(frame, frame.length), 22);
  const colors = [[8,9,13], [248,251,255], [0,215,255], [255,190,46]];
  const legacy = colors.concat([[255,159,10], [199,244,100], [156,163,175], [51,65,85]]);
  for (const cell of [1,2,3,4,5]) {
    const width = p.totalCols * cell, height = p.totalRows * cell;
    const data = new Uint8ClampedArray(width * height * 4);
    const h = [cell,0,0,0,cell,0,0,0,1];
    for (const strip of [colors, legacy]) {
      for (let row = 0; row < p.totalRows; row++) {
        const index = p.dataPhysicalRows.indexOf(row);
        if (index < 0 && !p.calibrationRows.includes(row)) continue;
        for (let col = 0; col < p.dataCols; col++) {
          const i = index * p.dataCols + col;
          const rgb = index < 0 ? strip[col % strip.length] : colors[(frame[i >> 2] >> (2 * (i & 3))) & 3];
          for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
            data.set(rgb, 4 * ((row * cell + y) * width + (p.dataOffsetX + col) * cell + x));
          }
        }
      }
      const decoded = worker.decodeGridFromHomography({width,height,data}, h, 0, null, false, null);
      assert.ok(decoded, cell + ' px/cell');
      assert.deepEqual(Buffer.from(decoded.packet), frame.subarray(p.headerBytes));
    }
  }
});
