'use strict';

class TransferQuality {
  constructor() {
    this.samples = [];
    this.lastProgress = null;
  }

  record(now, slots, unique) {
    this.samples.push({ now, slots, unique });
    if (unique) this.lastProgress = now;
    this.trim(now);
  }

  trim(now) {
    while (this.samples.length && this.samples[0].now <= now - 5000) this.samples.shift();
  }

  snapshot(now) {
    this.trim(now);
    let valid = 0, full = 0, packets = 0;
    for (const s of this.samples) {
      valid += s.slots;
      full += Number(s.slots === 2);
      packets += s.unique;
    }
    const scans = this.samples.length;
    return {
      signal: scans ? Math.round(50 * valid / scans) : 0,
      full: scans ? Math.round(100 * full / scans) : 0,
      redundant: valid ? Math.round(100 * (valid - packets) / valid) : 0,
      stalled: this.lastProgress !== null && now - this.lastProgress >= 5000
    };
  }
}

// Queue at most two decoded blocks, including the upload in flight.
class DiskWriter {
  constructor(count) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      n => n.toString(16).padStart(2, '0')).join('');
    this.base = '/api/receive/' + id + '/';
    this.count = count;
    this.pending = 0;
    this.written = 0;
    this.tail = Promise.resolve();
    this.headers = { 'X-Grid-Transfer': '1' };
  }

  write(index, bytes) {
    if (this.pending >= 2) return Promise.reject(new Error('Disk too slow. Reduce encoder FPS and retry.'));
    this.pending++;
    this.tail = this.tail.then(async () => {
      if (this.cancelled) return;
      const response = await fetch(this.base + index + '/' + this.count, {
        method: 'PUT', headers: this.headers, body: bytes, signal: AbortSignal.timeout(300000)
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || 'Disk write failed');
      this.pending--;
      this.written++;
      if (this.written === this.count && !result.saved) throw new Error('Incomplete disk transfer');
      return result.saved;
    });
    return this.tail;
  }

  cancel() {
    this.cancelled = true;
    this.tail.catch(() => {}).then(() =>
      fetch(this.base + '0/' + this.count, { method: 'DELETE', headers: this.headers })
    ).catch(() => {}); // The server also expires abandoned transfers.
  }
}

if (typeof module !== 'undefined') module.exports = { TransferQuality, DiskWriter };

async function verifyBrowserFile(packed) {
  const header = parseGridHeader(packed);
  let bytes = packed.subarray(header.start);
  if (header.gzip) {
    if (typeof DecompressionStream === 'undefined') throw new Error('Gzip is unavailable');
    const source = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(source).arrayBuffer());
  }
  if (bytes.length !== header.size) throw new Error('File size mismatch');
  if (header.sha256) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (!digest.every((value, i) => value === header.sha256[i])) throw new Error('SHA-256 mismatch');
  }
  return { name: header.name, bytes };
}
