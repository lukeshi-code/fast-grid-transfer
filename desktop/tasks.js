'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { operation, args } = workerData;
const { applyDeltaTar, findFileLocks, canKillPid } = require('./delta');

function run() {
  switch (operation) {
    case 'collect': return require('../scripts/collect-changes')(args);
    case 'apply': return applyDeltaTar(Buffer.from(args.bytes), args.root, args.deletes);
    case 'locks': return findFileLocks(args.root);
    case 'closeLocks': {
      const closed = [], skipped = [], failed = [];
      const seen = new Set();
      for (const lock of findFileLocks(args.root)) {
        if (seen.has(lock.pid)) continue;
        seen.add(lock.pid);
        if (!canKillPid(lock.pid, lock.process) ||
            !args.checked.some(other => other.pid === lock.pid && other.process === lock.process)) {
          skipped.push(lock);
          continue;
        }
        const result = require('node:child_process').spawnSync('taskkill', ['/F', '/PID', String(lock.pid)],
          { encoding: 'utf8', windowsHide: true });
        if (result.status === 0) closed.push(lock);
        else failed.push({ ...lock, error: result.stderr || 'taskkill failed' });
      }
      return { closed, skipped, failed };
    }
    default: throw new Error('Unknown operation');
  }
}

parentPort.postMessage(run());
