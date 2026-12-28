'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { applyDeltaTar } = require('../desktop/delta');
const collect = require('../scripts/collect-changes');

test('Git delta packages, applies and keeps existing outputs intact', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-delta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, '源 repo');
  const target = path.join(dir, 'target');
  fs.mkdirSync(repo);
  fs.mkdirSync(target);
  const git = (...args) => cp.execFileSync('git', ['-c','user.email=grid@example.invalid','-c','user.name=Grid',...args],
    { cwd:repo, windowsHide:true, stdio:'pipe' });
  git('init','-q');
  fs.writeFileSync(path.join(repo,'old.txt'), 'old');
  git('add','.');
  git('commit','-qm','baseline');
  fs.unlinkSync(path.join(repo,'old.txt'));
  fs.writeFileSync(path.join(repo,'new.txt'), 'new');
  fs.writeFileSync(path.join(target,'old.txt'), 'keep');
  git('add','-A');
  git('commit','-qm','delta');
  const args = {repo, out:path.join(dir, 'out'), tar:path.join(dir, 'package.tar'), vcs:'auto', base:'HEAD^', head:'HEAD'};
  const result = collect(args);
  assert.equal(result.manifest.counts.included, 1);
  assert.equal(result.manifest.counts.deleted, 1);
  const bytes = fs.readFileSync(result.tar);
  assert.equal(applyDeltaTar(bytes, target, false).copied.length,1);
  assert.equal(fs.readFileSync(path.join(target,'new.txt'),'utf8'),'new');
  assert.equal(fs.readFileSync(path.join(target,'old.txt'),'utf8'),'keep');
  assert.equal(applyDeltaTar(bytes, target, true).deleted.length,1);
  assert.throws(() => collect(args), /exists/);
  assert.throws(() => collect({ ...args, tar:false }), /empty/);
  assert.deepEqual(fs.readFileSync(args.tar),bytes);
});

test('desktop distribution uses Electron, local assets and no web server', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.main, 'desktop/main.js');
  assert.deepEqual(pkg.build.win.target, [{target:'portable', arch:['x64']}]);
  for (const name of ['index.html','encoder/index.html','decoder/index.html','delta/index.html','decoder/transfer.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'..',name),'utf8'), /\/api\/|localhost:|github\.io/);
  }
});
