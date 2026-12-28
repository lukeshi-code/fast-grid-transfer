# Fast Grid Transfer

Experimental browser-based file transfer through a high-density colored screen grid.

The [GitHub Pages version](https://lukeshi-code.github.io/fast-grid-transfer/) supports visual encoding and browser downloads. Delta transfers and streaming directly to disk require the local Node.js server.

The encoder renders binary frames as two parallel 360 x 112 visual grids with 324 x 108 segmented data rows, four AprilTag 3 tag36h11 fiducial markers per grid, per-frame color calibration bars, and sync lines. The segmented layout uses rows between the corner markers without changing grid dimensions or pixels per cell. A Web Worker packages the selected file or folder stream, gzip-compresses it when useful, and encodes independent 16 MB RFC6330 RaptorQ chunks. The decoder captures the encoder tab/window, detects the AprilTags through a vendored WASM detector, samples each data grid through a homography, restores the RaptorQ chunks, verifies SHA-256, and downloads the file.

## Use

On Windows, double-click the only startup file:

```text
run-fast-grid.bat
```

It starts the local server and opens the home page. From there choose `Encoder`, `Decoder`, or `Delta Packager`.

Manual start:

```bash
node server.js
```

Open:

```text
http://localhost:3000/encoder/
http://localhost:3000/decoder/
```

Workflow:

1. Open the encoder and choose a file or folder.
2. Click `Fullscreen Grid` on the encoder if you want a larger visual signal. The canvas size is chosen automatically from the visible grid area.
3. Open the decoder and click `Start Screen Capture`.
4. In the browser picker, choose the encoder tab/window.
5. Wait for all frames to be captured; the decoder downloads the rebuilt file.

Folder transfers are streamed as a `.tar` archive so the encoder does not need to build a ZIP in memory first.

## Delta Code Directory Transfer

For large code directories, generate a small delta package from Git or SVN metadata and transfer only the changed files.

Open the visual packager:

```text
http://localhost:3000/delta/
```

Fill in the repository path, Git base or SVN revision range, then click `Build Delta Package`.

For code directory transfer, open `Delta Packager`, build the delta package, review the changed file list, and let it open the encoder automatically.

If the decoder cannot overwrite files because another process is using them, install the bundled lock helper:

```text
tools\install-handle.bat
```

Then restart `run-fast-grid.bat`. The decoder can use `Check File Locks` and `Close Locking Processes` in the Apply Delta panel.

Git example:

```bash
npm run collect-changes -- --repo C:\work\project --base last-transfer --head HEAD --out transfer-delta --tar
```

SVN example:

```bash
npm run collect-changes -- --repo C:\work\project --vcs svn --from 1234 --to HEAD --out transfer-delta --tar
```

The output directory contains:

```text
transfer-delta/
  files/          changed files, preserving repository paths
  manifest.json  VCS metadata and changed/deleted/skipped entries
  files.txt      included file list
  deleted.txt    deleted file list
transfer-delta.tar
```

Send `transfer-delta.tar` with the encoder `Load File` button, or send the `transfer-delta` folder with `Load Folder`.

Recommended Git workflow:

1. After a successful full transfer, create or move a baseline tag in the source repository:

   ```bash
   git tag -f last-transfer HEAD
   ```

2. On the next transfer, collect only changes since that tag:

   ```bash
   npm run collect-changes -- --repo C:\work\project --base last-transfer --out transfer-delta --tar
   ```

3. After the delta has been received and applied, move the baseline tag again.

To create a portable zip for another Windows machine, run:

```text
package-windows.bat
```

The target machine still needs Node.js installed.

## Protocol

- Transport: browser screen capture of a colored pixel grid.
- Visual grid: 360 x 112 cells.
- Data region: 324 x 108 segmented cells; calibration and sync rows remain reserved.
- Encoding uses four colors and 2 bits per data cell. Each V14 grid carries 8748 bytes, including a 56-byte frame header and an 8692-byte RaptorQ packet (8688 bytes of symbol data). The decoder accepts only frames with the 2-bit format.
- The encoder fits both grids as a pair and aligns cells to whole device pixels when possible. If the low-resolution warning appears, enlarge the window or switch to Fullscreen Grid. Below one device pixel per cell, some data cells cannot be displayed.
- Parallelism: the encoder displays two independent grids per playback tick; the decoder can accept both packets from one captured screen frame.
- Frame payload: raw frame bytes minus a 56-byte binary visual-frame header.
- FEC: RFC6330 RaptorQ via the vendored Apache-2.0 `raptorq` WASM package.
- Repair scheduling: RaptorQ repair packets are interleaved into the visual playback cycle instead of being sent only after all source packets.
- Completion: the decoder finishes as soon as the RaptorQ decoder reconstructs the full stream; it does not wait for every original source packet number.
- Compression: for sources up to 32 MiB, the encoder tries browser `CompressionStream('gzip')` and transmits gzip bytes only when they are smaller than the original stream; the decoder restores with `DecompressionStream`. Larger sources use a bounded-memory raw stream so loading does not require full-file copies.
- Visual positioning: four AprilTag 3 tag36h11 markers are detected by vendored `apriltag-js-standalone` WASM assets; marker centers define a homography for perspective-correct sampling.
- The calibration rows repeat the four data colors. The decoder samples positions shared with earlier V14 four-color senders.
- Frame integrity: CRC32C checksum per visual frame packet.
- File integrity: SHA-256 in the stream metadata, verified after reconstruction.
- Transfer mode: RaptorQ encoding runs in independent 16 MB chunks. The encoder caches at most two packet chunks and the decoder releases each RaptorQ decoder after that chunk is recovered, preventing very large transfers from creating one enormous packet array.
- Folder mode: files are packaged as a TAR archive generated by the encoder worker.
- Encode threading: `encoder/fast-grid-encoder-worker.js` prepares the stream and builds visual frames. Large sources are SHA-256 hashed in 4 MiB reads and each 16 MiB RaptorQ block is read only when needed.
- Capture threading: capture requests a maximum of 1920 x 1080 at 60 fps. When supported, `MediaStreamTrackProcessor` reads real `VideoFrame` objects directly and disables the high-resolution preview while `decoder/frame-preprocess-worker.js` performs scaling and readback through `OffscreenCanvas`. Compatibility paths restore the live preview and fall back to `requestVideoFrameCallback` plus `ImageBitmap`, then main-thread canvas capture.
- Decode threading: frame detection and sampling run in `decoder/fast-grid-worker.js`; RaptorQ reconstruction runs in the decoder page.
- Duplicate capture handling: once the ROI is locked, matching capture fingerprints are coalesced before worker decoding. One backup capture is retained until both grids pass CRC, then recent verified fingerprints and visual-frame keys are kept in bounded caches.
- Packet map: green cells are source packets received directly, red cells are checksum-failed source packets that can be mapped to a packet index, and yellow cells are source packets recovered by RaptorQ.

This replaces the original animated-code mode. The main `encoder/` and `decoder/` pages no longer use the old QR pipeline.

## Files

```text
encoder/index.html              Fast Grid encoder
encoder/fast-grid-encoder-worker.js  Worker-based streaming frame generator
decoder/index.html              Fast Grid decoder UI
decoder/frame-preprocess-worker.js  Off-main-thread capture preprocessing
decoder/fast-grid-worker.js     Worker-based frame sampler/decoder
vendor/raptorq/                 Vendored RaptorQ WASM package
vendor/apriltag3/               Vendored AprilTag 3 WASM detector
server.js                       Local static server
```

## Notes

Best results come from sharing the encoder tab/window directly, keeping browser zoom at 100%, and making the grid large on screen. This is still an experimental visual channel; use it only in environments where you are authorized to transfer the data.

The decoder preview draws debug boxes while capturing: yellow is the current scan window, blue is the smoothed ROI, and green is the latest detected grid box with sync-line confidence.

## Decoder quality and local disk output

Signal measures the fraction of readable grid slots over the last five seconds.
Both grids counts scans where both slots decoded. Redundant counts readable slots
that added no new packet, including repeats and already completed blocks.
Speed and ETA use new packets only. Byte rates estimate encoded payload throughput.
After five seconds without new packets during a transfer, the decoder shows Stalled.

Browser download remains the default and supports Delta Apply. For large files,
run Node.js locally, open the decoder on localhost and select **Stream to local Node.js**
before starting capture. Use a recent Chromium browser. Only accept trusted sources.
The local server stages each decoded block (up to 16 MiB) in the user's
`FastGridDownloads` directory. It reads the blocks in order, decompresses gzip if
needed and verifies file length and SHA-256 before publishing the file in a new
`received-*` subdirectory. The decoder shows the final path. Allow disk space for
both the encoded stream and the output. Disk mode requires FGS2 v4 and saves TAR
archives without applying them.

At most two decoded blocks can await disk acknowledgement. If disk writes fall
behind, retry at a lower encoder frame rate. Stop cancels pending work. The server
cleans up incomplete sessions after 30 minutes between writes. A server crash
can leave hidden `.incoming-*` directories. There is no cross-restart resume.

Run `npm test` with Node.js 22.6+ or 24 LTS. The HTTP tests use in-memory duplex
streams and a temporary directory, so they do not need a listening port.
