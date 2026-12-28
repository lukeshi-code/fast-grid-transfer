'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const portable = process.argv.includes('--portable');
const root = path.join(__dirname, '..');
const exe = portable ? path.join(root, 'dist', 'FastGridTransfer-' + require('../package.json').version + '-win-x64.exe') : require('electron');
const id = crypto.randomBytes(16).toString('hex');
const stem = path.join(os.tmpdir(), 'grid-check-' + id);
const child = spawn(exe, [...(portable ? [] : [root]), '--grid-check=' + id], {
  stdio: 'inherit', windowsHide: true
});
const start = Date.now();
child.on('error', error => { throw error; });
child.on('exit', code => {
  const timer = setInterval(() => {
    if (!fs.existsSync(stem + '.json')) {
      if (code || Date.now() - start > 90000) throw new Error('Desktop test did not produce a report. Exit ' + code);
      return;
    }
    clearInterval(timer);
    const report = JSON.parse(fs.readFileSync(stem + '.json'));
    console.log(report);
    if (code || !report.ok || report.packaged !== portable || report.arch !== 'x64') process.exitCode = 1;
    fs.rmSync(stem + '.json');
    fs.rmSync(stem, { recursive: true, force: true, maxRetries: 5 });
  }, 250);
});
