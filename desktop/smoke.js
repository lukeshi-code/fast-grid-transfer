'use strict';
// Run only with --grid-check=<random id>. No desktop pixels or user files are read.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

module.exports = async function smoke({ app, home, openView, sendArchive, task, output, check }) {
  const log = [];
  const errors = [];
  const file = path.join(app.getPath('temp'), 'grid-check-' + check + '.json');
  const finish = error => {
    fs.writeFileSync(file, JSON.stringify({ ok: !error, arch: process.arch,
      packaged: app.isPackaged, log, error: error && String(error.stack || error) }));
    app.exit(error ? 1 : 0);
  };
  setTimeout(() => finish(new Error('Timeout')), 75000);
  try {
    const view = async name => {
      const win = openView(name);
      win.webContents.on('console-message', details => {
        if (details.level === 'error') errors.push(details.message);
      });
      await win.pageReady;
      return win.webContents;
    };
    await home.pageReady;
    assert.equal(await home.webContents.executeJavaScript('typeof window.grid.open'), 'function');
    const pack = await view('delta');
    assert.ok(await pack.executeJavaScript('typeof buildPackage === "function" && !!repoInput'));
    const decoder = await view('decoder');
    const encoder = await view('encoder');
    assert.deepEqual(await encoder.executeJavaScript('[fps, fpsInput.value, fpsVal.textContent]'), [15, '15', '15']);
    assert.equal(await decoder.executeJavaScript('window.grid.output()'), output);
    await decoder.executeJavaScript('initRaptor().then(() => !!RaptorDecoder)');
    log.push('launcher, delta, IPC and RaptorQ decoder loaded');
    const run = (wc, fn, ...args) => wc.executeJavaScript('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')');
    const original = await run(encoder, async () => {
      const bytes = crypto.getRandomValues(new Uint8Array(13600));
      loadSource({ type: 'load', file: new File([bytes], 'check.bin') });
      for (let i = 0; i < 200 && (!markersReady || !frameCache[1]); i++) {
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      if (!markersReady || !frameCache[1]) throw new Error(encodeMeta.textContent);
      drawFrames();
      return Array.from(bytes);
    });
    log.push('encoder worker, marker images and frame generation passed');
    for (const width of [800, 1366, 1920]) {
      const pair = await run(encoder, width => {
        const h = Math.round(width * 0.6);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#05060a';
        ctx.fillRect(0, 0, width, h);
        ctx.imageSmoothingEnabled = false;
        const g = fitGridPair({left:width > 900 ? 420 : 0,top:0,right:width,bottom:h}, 1, false);
        canvases.forEach((c, index) => ctx.drawImage(c, g.left, g.top + index*g.step, g.width, g.height));
        return canvas.toDataURL();
      }, width);
      const result = await run(decoder, async url => {
        const picture = new Image();
        picture.src = url;
        await picture.decode();
        const canvas = document.createElement('canvas');
        canvas.width = picture.width;
        canvas.height = picture.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(picture, 0, 0);
        const worker = new Worker('fast-grid-worker.js');
        const response = await new Promise((resolve, reject) => {
          worker.onmessage = e => resolve(e.data);
          worker.onerror = e => reject(new Error(e.message));
          const image = ctx.getImageData(0,0,canvas.width,canvas.height);
          worker.postMessage({type:'frame', image, frameSeq:1, relocate:true}, [image.data.buffer]);
        });
        worker.terminate();
        if (response.frames?.length !== 2) throw new Error(JSON.stringify(response));
        const first = response.frames[0];
        const rq = RaptorDecoder.with_defaults(BigInt(first.blockLength), first.mtu);
        let data;
        for (const frame of response.frames) data = rq.add(new Uint8Array(frame.packet));
        rq.free();
        const writer = new DiskWriter(1);
        return writer.write(0, data);
      }, pair);
      assert.deepEqual(fs.readFileSync(result), Buffer.from(original));
      log.push(width + 'px: AprilTag, dual grid, RaptorQ, disk, SHA-256 and bytes passed');
    }
    // Reproduce the compact Windows desktop used by the hosted runner.
    openView('encoder').setContentSize(1008, 680);
    const compact = await run(encoder, async () => {
      for (let i = 0; i < 80 && (innerWidth !== 1008 || innerHeight !== 680); i++) {
        await new Promise(r => setTimeout(r, 50));
      }
      autoSizeCanvas();
      const bounds = canvases.map(c => c.getBoundingClientRect());
      return [innerWidth, innerHeight, ...bounds.map(r => Math.round(r.width * devicePixelRatio))];
    });
    log.push('Window and live grid widths: ' + compact.join(', '));
    assert.deepEqual(compact, [1008, 680, 720, 720]);
    await decoder.executeJavaScript('startBtn.click()', true);
    await run(decoder, async () => {
      for (let i = 0; i < 80 && !picker.open; i++) await new Promise(r => setTimeout(r, 50));
      if (!picker.open) throw new Error('Source picker did not open');
      document.getElementById('cancel-source').click();
      for (let i = 0; i < 80 && startBtn.disabled; i++) await new Promise(r => setTimeout(r, 50));
      if (picker.open || stream || startBtn.disabled || disk.disabled) throw new Error('Picker cancellation failed');
    });
    log.push('capture cancellation passed');
    const large = await run(encoder, async () => {
      const pieces = Array(34).fill(new Uint8Array(1024 * 1024).fill(65));
      loadSource({ type: 'load', file: new File(pieces, 'large.bin') });
      for (let i = 0; i < 400 && (!meta || !frameCache[1]); i++) {
        await new Promise(r => setTimeout(r, 50));
      }
      if (!meta || !frameCache[1]) throw new Error(encodeMeta.textContent);
      const file = await (await navigator.storage.getDirectory()).getFileHandle(gzipCacheName);
      return { kind: meta.compression, size: meta.compressedSize, cached: (await file.getFile()).size, name: gzipCacheName };
    });
    assert.equal(large.kind, 'gzip');
    assert.equal(large.size, large.cached);
    assert.ok(large.size > 0 && large.size < 64 * 1024);
    await decoder.executeJavaScript('startBtn.click()', true);
    await run(decoder, async () => {
      for (let i = 0; i < 80 && !picker.open; i++) await new Promise(r => setTimeout(r, 50));
      if (!picker.open) throw new Error('Picker: ' + statusEl.textContent + ' ' + detailEl.textContent);
      choices.firstChild.click();
    });
    await encoder.executeJavaScript('startPlayback()');
    const received = await run(decoder, async () => {
      for (let i = 0; i < 240 && !savedPath; i++) await new Promise(r => setTimeout(r, 50));
      if (!savedPath) throw new Error('Stream: ' + [statusEl.textContent, detailEl.textContent, deliveredFrames, JSON.stringify(lastDebug)].join(' '));
      return savedPath;
    });
    await encoder.executeJavaScript('stopPlayback()');
    assert.ok(fs.readFileSync(received).equals(Buffer.alloc(34 * 1024 * 1024, 65)));
    log.push('15 FPS, display media picker, live 34 MiB gzip (' + large.size + ' bytes) and verified receive passed');
    const tar = Buffer.alloc(2048);
    tar.write('./files/test.txt');
    tar.write('00000000004', 124);
    tar.write('0', 156);
    tar.fill(32, 148, 156);
    tar.write(tar.subarray(0, 512).reduce((n, b) => n + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    tar.write('test', 512);
    const applied = await task('apply', { root: output, bytes: tar, deletes: false });
    assert.equal(applied.counts.copied, 1);
    assert.equal(fs.readFileSync(path.join(output, 'test.txt'), 'utf8'), 'test');
    const sendingWindow = openView('encoder');
    await new Promise(resolve => {
      sendingWindow.once('closed', resolve);
      sendingWindow.close();
    });
    assert.equal(await run(decoder, async name => {
      const root = await navigator.storage.getDirectory();
      try { await root.getFileHandle(name); return false; }
      catch (error) { return error.name === 'NotFoundError'; }
    }, large.name), true);
    log.push('temporary gzip removed after closing the sender');
    const file = path.join(output, '增量 check.tar');
    fs.writeFileSync(file, tar);
    const sender = sendArchive(file);
    await sender.pageReady;
    const sent = await run(sender.webContents, async () => {
      for (let i = 0; i < 140 && (!meta || !lastDrawnFrames[0]); i++) await new Promise(r => setTimeout(r, 50));
      if (!meta || !lastDrawnFrames[0]) throw new Error(encodeMeta.textContent);
      return meta.name;
    });
    assert.equal(sent, path.basename(file));
    log.push('background delta apply and automatic TAR playback passed');
    assert.deepEqual(errors, []);
    finish();
  } catch (error) { finish(error); }
};
