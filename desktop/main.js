'use strict';

const { app, BrowserWindow, Menu, dialog, desktopCapturer, protocol, ipcMain, session, net, screen } = require('electron');
const { Worker } = require('node:worker_threads');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const receiver = require('../scripts/receive');

const base = 'grid://app/';
const root = path.join(__dirname, '..');
const views = { home: 'index.html', encoder: 'encoder/index.html', decoder: 'decoder/index.html', delta: 'delta/index.html' };
const windows = new Map();
const archives = new Map();
const check = process.argv.find(a => /^--grid-check=[0-9a-f]{32}$/.test(a))?.split('=')[1];
if (check) app.commandLine.appendSwitch('force-device-scale-factor', '1');
const portable = process.env.PORTABLE_EXECUTABLE_DIR;
if (check || portable) {
  const dir = check ? path.join(app.getPath('temp'), 'grid-check-' + check) : path.join(portable, 'FastGridData');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    app.setPath('userData', dir);
  } catch (err) { if (check) throw err; }
}
const prefs = path.join(app.getPath('userData'), 'output.json');
let output = check ? path.join(app.getPath('userData'), 'received') : path.join(app.getPath('home'), 'FastGridDownloads');
try {
  const saved = JSON.parse(fs.readFileSync(prefs, 'utf8'));
  if (path.isAbsolute(saved)) output = saved;
} catch { /* first launch */ }
const disk = receiver(() => output);

protocol.registerSchemesAsPrivileged([{ scheme: 'grid', privileges: {
  secure: true, standard: true, supportFetchAPI: true, corsEnabled: true, stream: true
} }]);

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.wasm': 'application/wasm', '.png': 'image/png' };
async function resource(request) {
  const url = new URL(request.url);
  const file = url.pathname.slice(1);
  if (url.host !== 'app' || request.method !== 'GET') return new Response(null, { status: 403 });
  if (file.startsWith('archive/')) {
    const token = file.slice(8);
    const tar = archives.get(token);
    if (!tar) return new Response(null, { status: 404 });
    archives.delete(token);
    return net.fetch(pathToFileURL(tar).href);
  }
  const type = types[path.extname(file)];
  const allowed = Object.values(views).includes(file) ||
    /^(encoder|decoder|delta|shared|vendor)\/[a-zA-Z0-9_./-]+$/.test(file);
  if (!allowed || !type || file.includes('..')) return new Response(null, { status: 404 });
  let bytes;
  try { bytes = await fs.promises.readFile(path.join(root, file)); }
  catch { return new Response(null, { status: 404 }); }
  const hashes = type.startsWith('text/html') ? Array.from(bytes.toString().matchAll(/<script>([\s\S]*?)<\/script>/g),
    m => "'sha256-" + crypto.createHash('sha256').update(m[1].replace(/\r\n?/g, '\n')).digest('base64') + "'") : [];
  return new Response(bytes, { headers: {
    'Content-Type': type,
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' " + hashes.join(' ') +
      "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'"
  } });
}

let pendingCapture;
function finishCapture(index) {
  const current = pendingCapture;
  pendingCapture = null;
  if (!current) return;
  const video = Number.isInteger(index) && current.sources[index];
  current.callback(video ? { video } : null);
}

async function pickSource(request, callback) {
  const win = windows.get('decoder');
  if (!win || request.frame !== win.webContents.mainFrame || pendingCapture || !request.userGesture ||
      !request.videoRequested || request.audioRequested) return callback(null);
  const current = pendingCapture = { callback, sources: [] };
  try {
    if (check) {
      // The packaged test can capture only its own synthetic sender.
      current.sources = [windows.get('encoder').webContents.mainFrame];
      win.webContents.send('grid:sources', [{ name: 'Test sender', image: 'data:,' }]);
      return;
    }
    const sources = await desktopCapturer.getSources({
      types: ['window', 'screen'], thumbnailSize: { width: 260, height: 146 }
    });
    if (pendingCapture !== current) return;
    if (!sources.length || win.isDestroyed()) return finishCapture();
    current.sources = sources;
    win.webContents.send('grid:sources', sources.map(source => ({
      name: source.name, screen: source.id.startsWith('screen:'), image: source.thumbnail.toDataURL()
    })));
  } catch { if (pendingCapture === current) finishCapture(); }
}

function openView(view, query = '') {
  if (!Object.hasOwn(views, view)) throw new Error('Unknown window');
  const existing = windows.get(view);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    if (!check) existing.focus();
    return existing;
  }
  const home = view === 'home';
  const area = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.min(area.width, home ? 920 : 1400), height: Math.min(area.height, home ? 640 : 900),
    minWidth: Math.min(area.width, home ? 740 : 560), minHeight: Math.min(area.height, 480),
    backgroundColor: '#101825', icon: path.join(__dirname, 'grid.ico'),
    show: false, webPreferences: {
      preload: path.join(__dirname, 'preload.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false
    }
  });
  windows.set(view, win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('closed', () => {
    windows.delete(view);
    if (view === 'decoder') {
      finishCapture();
      disk.close().catch(console.error);
    }
    if (view === 'encoder') archives.clear();
  });
  if (!check) win.once('ready-to-show', () => win.show());
  win.pageReady = win.loadURL(base + views[view] + query);
  return win;
}

function handle(channel, roles, handler) {
  ipcMain.handle('grid:' + channel, (event, ...args) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const role = roles.find(name => windows.get(name) === win);
    if (!role || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url.split('?')[0] !== base + views[role]) throw new Error('Invalid window');
    return handler(win, ...args);
  });
}

function task(operation, args) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'tasks.js'), { workerData: { operation, args } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error('Operation stopped')); });
  });
}

async function confirm(win, message, detail) {
  const result = await dialog.showMessageBox(win, {
    type: 'warning', buttons: ['取消', '继续'], defaultId: 0, cancelId: 0, message, detail
  });
  if (result.response !== 1) throw new Error('已取消');
}

function directory(value) {
  if (!value || !path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw new Error('请选择有效的绝对目录');
  const dir = fs.realpathSync(value);
  if (dir === path.parse(dir).root) throw new Error('请选择子目录');
  return dir;
}

function sendArchive(tar) {
  const token = crypto.randomBytes(16).toString('hex');
  archives.set(token, tar);
  return openView('encoder', '?deltaToken=' + token + '&name=' + encodeURIComponent(path.basename(tar)) + '&autoplay=1');
}

handle('open', Object.keys(views), (_win, view) => { openView(view); });
handle('select', ['decoder'], (_win, index) => finishCapture(index));
handle('directory', ['decoder', 'delta'], async (win, purpose) => {
  const save = purpose === 'output' && windows.get('decoder') === win;
  const result = await dialog.showOpenDialog(win, {
    title: save ? '选择接收目录' : '选择文件夹', properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled) return null;
  const selected = directory(result.filePaths[0]);
  if (save) {
    await fs.promises.writeFile(prefs, JSON.stringify(selected));
    output = selected;
  }
  return selected;
});
handle('output', ['decoder'], () => output);
handle('write', ['decoder'], (_win, ...args) => disk.write(...args));
handle('cancel', ['decoder'], (_win, id) => disk.cancel(id));
handle('collect', ['delta'], async (win, args, auto) => {
  const repo = directory(args.repo);
  const out = args.out || repo + '-delta';
  if (!path.isAbsolute(out) || (args.tar && !path.isAbsolute(args.tar))) throw new Error('请指定绝对路径');
  const result = await task('collect', { ...args, repo, out, tar: args.tar === false ? false : args.tar || out + '.tar' });
  if (auto && result.tar) {
    const old = windows.get('encoder');
    if (old) {
      await confirm(win, '替换当前发送任务？', '当前播放将停止。已生成的增量包会保留在磁盘上。');
      if (!old.isDestroyed()) {
        await new Promise(resolve => {
          old.once('closed', resolve);
          old.close();
        });
      }
    }
    sendArchive(result.tar);
  }
  return result;
});
handle('apply', ['decoder'], async (win, dir, deletes, bytes) => {
  const root = directory(dir);
  await confirm(win, '应用受信任的增量包？', root + '\n将覆盖同名文件。' + (deletes ? '将同时删除清单中列出的文件。' : '不会应用删除清单。'));
  return { targetRoot: root, result: await task('apply', { root, deletes: !!deletes, bytes }) };
});
handle('locks', ['decoder'], async (_win, dir) => {
  const root = directory(dir);
  return { targetRoot: root, locks: await task('locks', { root }) };
});
handle('closeLocks', ['decoder'], async (win, dir) => {
  const root = directory(dir);
  const checked = await task('locks', { root });
  if (!checked.length) throw new Error('未检测到文件占用');
  const names = [...new Set(checked.map(l => l.process + ' (' + l.pid + ')'))];
  await confirm(win, '强制关闭以下进程？未保存的内容将丢失。', names.join('\n'));
  return task('closeLocks', { root, checked });
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  protocol.handle('grid', resource);
  session.defaultSession.setDisplayMediaRequestHandler(pickSource);
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'fullscreen' ||
      (permission === 'display-capture' && wc === windows.get('decoder')?.webContents));
  });
  const home = openView('home');
  if (check) await require('./smoke')({ app, home, openView, sendArchive, task, output, check });
}).catch(error => {
  if (!check) dialog.showErrorBox('Fast Grid Transfer', error.message);
  app.exit(1);
});
app.on('window-all-closed', () => app.quit());
