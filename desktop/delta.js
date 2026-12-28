'use strict';
const fs=require('node:fs');
const path=require('node:path');
const childProcess=require('node:child_process');
const DIR = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);

function findHandleExe() {
  var candidates = [
    path.join(DIR, 'tools', 'handle.exe'),
    'C:\\Tools\\handle.exe',
    'C:\\Sysinternals\\handle.exe'
  ];
  for (var i = 0; i < candidates.length; i++) {
    if (fs.existsSync(candidates[i])) return candidates[i];
  }
  var where = childProcess.spawnSync('where', ['handle.exe'], { encoding: 'utf8', windowsHide: true });
  if (where.status === 0) {
    return where.stdout.split(/\r?\n/).map(function(line) { return line.trim(); }).find(Boolean) || null;
  }
  return null;
}

function findFileLocks(targetRoot) {
  targetRoot = path.resolve(targetRoot);
  if (!fs.existsSync(targetRoot) || !fs.statSync(targetRoot).isDirectory()) {
    throw new Error('Target root does not exist or is not a directory: ' + targetRoot);
  }
  var handleExe = findHandleExe();
  if (!handleExe) {
    throw new Error('Install Microsoft Sysinternals Handle on PATH to check locks.');
  }
  var result = childProcess.spawnSync(handleExe, ['-nobanner', targetRoot], {
    cwd: DIR,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 20 * 1024 * 1024,
    timeout: 8000
  });
  var output = (result.stdout || '') + '\n' + (result.stderr || '');
  if (result.error && result.error.code === 'ETIMEDOUT') {
    throw new Error('Handle scan timed out. Close IDE/build tools or apply directly after cleanup.');
  }
  if (result.signal === 'SIGTERM') {
    throw new Error('Handle scan timed out. Close IDE/build tools or apply directly after cleanup.');
  }
  if (result.error) throw result.error;
  return parseHandleOutput(output).filter(function(lock) {
    if (!lock.path || !path.isAbsolute(lock.path)) return false;
    const rel = path.relative(targetRoot, lock.path);
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  });
}

function parseHandleOutput(output) {
  var locks = [];
  output.split(/\r?\n/).forEach(function(line) {
    var match = line.match(/^\s*(.+?)\s+pid:\s*(\d+)\s+type:\s*(\S+)\s+[0-9A-Fa-f]+:\s*(.+)$/);
    if (!match) return;
    locks.push({
      process: match[1].trim(),
      pid: Number(match[2]),
      type: match[3],
      path: match[4].trim()
    });
  });
  return locks;
}

function canKillPid(pid, processName) {
  if (pid === process.pid || pid <= 4) return false;
  var name = String(processName || '').toLowerCase();
  return ['system', 'registry', 'idle', 'svchost.exe', 'explorer.exe'].indexOf(name) === -1;
}

function applyDeltaTar(buffer, targetRoot, applyDeletes) {
  var entries = parseTar(buffer);
  var copied = [];
  var deleted = [];
  var skipped = [];
  var failed = [];
  var deletedTxt = null;

  entries.forEach(function(entry) {
    var normalized = normalizeTarPath(entry.name);
    if (!normalized) return;
    if (normalized === 'deleted.txt') {
      deletedTxt = entry.data.toString('utf8');
      return;
    }
    if (entry.type !== 'file') return;
    if (normalized.indexOf('files/') !== 0) return;

    var rel = normalized.slice('files/'.length);
    if (!rel) return;
    try {
      var dest = safeTargetPath(targetRoot, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      makeWritableIfExists(dest);
      fs.writeFileSync(dest, entry.data);
      copied.push(rel);
    } catch (error) {
      failed.push({ path: rel, error: error.message });
    }
  });

  if (applyDeletes && deletedTxt) {
    deletedTxt.split(/\r?\n/).map(function(line) { return line.trim(); }).filter(Boolean).forEach(function(rel) {
      try {
        var target = safeTargetPath(targetRoot, rel);
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          makeWritableIfExists(target);
          fs.unlinkSync(target);
          deleted.push(rel);
        } else {
          skipped.push({ path: rel, reason: 'not found' });
        }
      } catch (error) {
        failed.push({ path: rel, error: error.message });
      }
    });
  }

  return {
    copied: copied,
    deleted: deleted,
    skipped: skipped,
    failed: failed,
    counts: {
      copied: copied.length,
      deleted: deleted.length,
      skipped: skipped.length,
      failed: failed.length
    }
  };
}

function makeWritableIfExists(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    var stat = fs.statSync(filePath);
    fs.chmodSync(filePath, stat.mode | 0o200);
  } catch (_) {}
}

function parseTar(buffer) {
  var entries = [];
  var offset = 0;
  var longName = null;
  while (offset + 512 <= buffer.length) {
    var header = buffer.slice(offset, offset + 512);
    if (isZeroBlock(header)) break;
    var name = readTarString(header, 0, 100);
    var size = parseInt(readTarString(header, 124, 12).trim() || '0', 8) || 0;
    var typeFlag = readTarString(header, 156, 1) || '0';
    var prefix = readTarString(header, 345, 155);
    if (prefix) name = prefix + '/' + name;
    offset += 512;
    if (size < 0 || offset + size > buffer.length) throw new Error('Invalid TAR entry size');
    var data = buffer.slice(offset, offset + size);
    var padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeFlag === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (longName) {
      name = longName;
      longName = null;
    }
    entries.push({
      name: name,
      type: typeFlag === '0' || typeFlag === '\0' || typeFlag === '' ? 'file' : (typeFlag === '5' ? 'dir' : 'other'),
      data: data
    });
  }
  return entries;
}

function readTarString(buffer, start, length) {
  return buffer.slice(start, start + length).toString('utf8').replace(/\0.*$/, '').trim();
}

function isZeroBlock(buffer) {
  for (var i = 0; i < buffer.length; i++) {
    if (buffer[i] !== 0) return false;
  }
  return true;
}

function normalizeTarPath(value) {
  var normalized = String(value || '').replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/^\/+/, '');
  if (!normalized || normalized.indexOf('\0') !== -1) return '';
  if (normalized.split('/').indexOf('..') !== -1) throw new Error('Unsafe tar path: ' + value);
  return normalized;
}

function safeTargetPath(root, rel) {
  var normalized = normalizeTarPath(rel);
  if (!normalized) throw new Error('Empty target path');
  if (normalized.includes(':') || normalized.split('/').some(p => /[. ]$/.test(p) || !p)) throw new Error('Unsafe file name');
  var target = path.resolve(root, normalized);
  let current = root;
  for (const part of normalized.split('/')) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1))) throw new Error('Refusing to follow a link');
  }
  var relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Path escapes target root: ' + rel);
  }
  return target;
}

module.exports = { applyDeltaTar, findFileLocks, canKillPid };
