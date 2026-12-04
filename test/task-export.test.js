const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const taskExport = require('../src/task-export');

const WS = { distro: 'Ubuntu', wslPath: '/home/u/projects/demo' };
const PANEL = { id: 'github', provider: 'github', title: 'GitHub', cfg: { tokenKey: 'gh', repos: ['o/r'] } };

test('exportFileName: one safe file name per panel id, nothing for other ids', () => {
  assert.equal(taskExport.exportFileName('github'), 'github.json');
  assert.equal(taskExport.exportFileName('gitlab'), 'gitlab.json');
  assert.equal(taskExport.exportFileName('slack'), 'slack.json');
  assert.equal(taskExport.exportFileName('backlog:myspace.com'), 'backlog-myspace.com.json');
  for (const bad of ['', null, '../x', 'backlog:../x', 'backlog:a/b', 'a b', '.hidden', 'backlog:', 'x:y:z', `backlog:${'a'.repeat(200)}`]) {
    assert.equal(taskExport.exportFileName(bad), null, String(bad));
  }
});

test('parseWrittenPath: the path the write printed, only when it is that very file', () => {
  const p = '/home/me/.cache/wsl-workbench/tasks/proj-1a2b3c/github.json';
  assert.equal(taskExport.parseWrittenPath(p, 'proj-1a2b3c', 'github.json'), p);
  const spaced = "/home/it's me/.cache/wsl-workbench/tasks/w-1/backlog-s.backlog.com.json";
  assert.equal(taskExport.parseWrittenPath(spaced, 'w-1', 'backlog-s.backlog.com.json'), spaced);
  for (const [out, slug, file] of [
    ['', 'w-1', 'github.json'], [null, 'w-1', 'github.json'],
    ['home/me/.cache/wsl-workbench/tasks/w-1/github.json', 'w-1', 'github.json'], // not absolute
    ['/home/me/.cache/wsl-workbench/tasks/w-2/github.json', 'w-1', 'github.json'], // another workspace
    ['/home/me/.cache/wsl-workbench/tasks/w-1/gitlab.json', 'w-1', 'github.json'], // another panel
    ['/home/me/elsewhere/w-1/github.json', 'w-1', 'github.json'],
    ['/home/me\nrm -rf ~/.cache/wsl-workbench/tasks/w-1/github.json', 'w-1', 'github.json'],
    ['/home/\u001b[201~/.cache/wsl-workbench/tasks/w-1/github.json', 'w-1', 'github.json'],
    ['/home/me/.cache/wsl-workbench/tasks/w-1/github.json\n', 'w-1', 'github.json'],
    ['/home/m\ufffd/.cache/wsl-workbench/tasks/w-1/github.json', 'w-1', 'github.json'],
    ['/x/.cache/wsl-workbench/tasks/../github.json', '..', 'github.json'],
    ['/x/.cache/wsl-workbench/tasks/w-1/', 'w-1', ''],
    [`/${'a'.repeat(5000)}/.cache/wsl-workbench/tasks/w-1/github.json`, 'w-1', 'github.json']
  ]) {
    assert.equal(taskExport.parseWrittenPath(out, slug, file), null, JSON.stringify(out).slice(0, 80));
  }
});

test('snapshot: what the panel shows, by field name — settings and unknown fields stay out', () => {
  const at = new Date('2026-12-01T03:04:05.000Z');
  const items = [
    { id: 'https://github.com/o/r/pull/3', url: 'https://github.com/o/r/pull/3', ref: 'o/r#3', title: 'Fix it', kind: 'pr', draft: true, roles: ['review', 'assigned'], updated: '2026-11-30T00:00:00Z', token: 'ghp_secret' },
    { id: 'K-1', url: 'https://s.backlog.com/view/K-1', ref: 'K-1', title: 'Do it', status: 'Open', due: '2026-12-05', updated: null, draft: false }
  ];
  const text = taskExport.snapshot({ ws: WS, panel: PANEL, items, truncated: false, at });
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.includes('ghp_secret') && !text.includes('tokenKey'));
  const data = JSON.parse(text);
  assert.deepEqual(data, {
    format: 'wsl-workbench-tasks',
    version: 1,
    workspace: { distro: 'Ubuntu', path: '/home/u/projects/demo' },
    panel: 'github',
    provider: 'github',
    title: 'GitHub',
    fetchedAt: '2026-12-01T03:04:05.000Z',
    truncated: false,
    count: 2,
    items: [
      { ref: 'o/r#3', title: 'Fix it', url: 'https://github.com/o/r/pull/3', kind: 'pr', roles: ['review', 'assigned'], draft: true, updated: '2026-11-30T00:00:00Z' },
      { ref: 'K-1', title: 'Do it', url: 'https://s.backlog.com/view/K-1', status: 'Open', due: '2026-12-05' }
    ]
  });
});

test('snapshot: an empty or missing list is an empty file, an oversized one is cut and marked', () => {
  assert.deepEqual(JSON.parse(taskExport.snapshot({ ws: WS, panel: PANEL, items: undefined })).items, []);
  const many = Array.from({ length: taskExport.ITEMS_MAX + 5 }, (_, i) => ({ ref: `o/r#${i}`, title: 't' }));
  const data = JSON.parse(taskExport.snapshot({ ws: WS, panel: PANEL, items: many }));
  assert.equal(data.count, taskExport.ITEMS_MAX);
  assert.equal(data.truncated, true);
  assert.deepEqual(JSON.parse(taskExport.snapshot({ ws: WS, panel: PANEL, items: [null, 'x', { title: 5 }] })).items, [{}, {}, {}]);
});

test('snapshot: a URL too long to keep whole is left out, never cut', () => {
  const long = `https://gitlab.example/${'a'.repeat(9000)}`;
  const [item] = JSON.parse(taskExport.snapshot({ ws: WS, panel: PANEL, items: [{ ref: 'g#1', title: 't', url: long }] })).items;
  assert.deepEqual(item, { ref: 'g#1', title: 't' });
});

test('wsl args pass the slug and file names as positional args, never inside the script', () => {
  const w = taskExport.writeArgs('Ubuntu', 'demo-1234abcd', 'github.json');
  assert.deepEqual(w.slice(0, 5), ['-d', 'Ubuntu', '--exec', 'bash', '-c']);
  assert.deepEqual(w.slice(6), ['bash', 'demo-1234abcd', 'github.json']);
  assert.ok(!w[5].includes('demo-1234abcd') && !w[5].includes('github.json'));
  const p = taskExport.pruneArgs('Ubuntu', 'demo-1234abcd', ['github.json', 'slack.json']);
  assert.deepEqual(p.slice(6), ['bash', 'demo-1234abcd', 'github.json', 'slack.json']);
  assert.deepEqual(taskExport.pruneArgs('Ubuntu', 's').slice(6), ['bash', 's']);
});

// The scripts themselves, run by a local bash against a temporary HOME.
const hasBash = process.platform !== 'win32' && spawnSync('bash', ['-c', 'exit 0']).status === 0;
function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-task-export-'));
  const env = { PATH: process.env.PATH, HOME: home };
  const run = (script, args, input = '') => spawnSync('bash', ['-c', script, 'bash', ...args], { env, input, encoding: 'utf8' });
  return { home, env, run, dir: (slug) => path.join(home, '.cache', 'wsl-workbench', 'tasks', slug) };
}

test('WRITE_SCRIPT writes stdin to a private file, replaces it, and prints its path', { skip: !hasBash }, () => {
  const sb = sandbox();
  const res = sb.run(taskExport.WRITE_SCRIPT, ['demo-1', 'github.json'], '{"a":1}\n');
  assert.equal(res.status, 0, res.stderr);
  const file = path.join(sb.dir('demo-1'), 'github.json');
  assert.equal(res.stdout, file);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}\n');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(sb.dir('demo-1')).mode & 0o777, 0o700);
  assert.equal(sb.run(taskExport.WRITE_SCRIPT, ['demo-1', 'github.json'], '{"a":2}\n').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":2}\n');
  assert.deepEqual(fs.readdirSync(sb.dir('demo-1')), ['github.json'], 'no temp file left');
  fs.rmSync(sb.home, { recursive: true, force: true });
});

test('WRITE_SCRIPT always writes under ~/.cache (not XDG_CACHE_HOME) and refuses a HOME that is not absolute', { skip: !hasBash }, () => {
  const sb = sandbox();
  const ok = spawnSync('bash', ['-c', taskExport.WRITE_SCRIPT, 'bash', 's', 'slack.json'], { env: { ...sb.env, XDG_CACHE_HOME: path.join(sb.home, 'xdg') }, input: 'x', encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, path.join(sb.dir('s'), 'slack.json'));
  for (const home of ['', 'rel']) {
    const bad = spawnSync('bash', ['-c', taskExport.WRITE_SCRIPT, 'bash', 's', 'slack.json'], { cwd: sb.home, env: { ...sb.env, HOME: home }, input: 'x', encoding: 'utf8' });
    assert.equal(bad.status, 5);
  }
  assert.ok(!fs.existsSync(path.join(sb.home, 'rel')) && !fs.existsSync(path.join(sb.home, 'xdg')));
  fs.rmSync(sb.home, { recursive: true, force: true });
});

test('WRITE_SCRIPT refuses to write through a planted symlink', { skip: !hasBash }, () => {
  const sb = sandbox();
  const elsewhere = path.join(sb.home, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.dirname(sb.dir('demo-1')), { recursive: true });
  fs.symlinkSync(elsewhere, sb.dir('demo-1'));
  assert.equal(sb.run(taskExport.WRITE_SCRIPT, ['demo-1', 'github.json'], 'x').status, 5);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.rmSync(sb.home, { recursive: true, force: true });
});

test('both scripts refuse a slug that is not one path segment', { skip: !hasBash }, () => {
  const sb = sandbox();
  for (const slug of ['', '..', '.x', 'a/b', '../../etc']) {
    assert.equal(sb.run(taskExport.WRITE_SCRIPT, [slug, 'github.json'], 'x').status, 5, slug);
    assert.equal(sb.run(taskExport.PRUNE_SCRIPT, [slug]).status, 5, slug);
  }
  assert.ok(!fs.existsSync(path.join(sb.home, '.cache')));
  fs.rmSync(sb.home, { recursive: true, force: true });
});

test('PRUNE_SCRIPT removes the files of panels that are gone, and the directory with its last file', { skip: !hasBash }, () => {
  const sb = sandbox();
  for (const f of ['github.json', 'slack.json', 'backlog-a.com.json']) assert.equal(sb.run(taskExport.WRITE_SCRIPT, ['demo-1', f], 'x').status, 0);
  fs.writeFileSync(path.join(sb.dir('demo-1'), 'notes.txt'), 'mine');
  assert.equal(sb.run(taskExport.PRUNE_SCRIPT, ['demo-1', 'github.json', 'backlog-a.com.json']).status, 0);
  assert.deepEqual(fs.readdirSync(sb.dir('demo-1')).sort(), ['backlog-a.com.json', 'github.json', 'notes.txt']);
  fs.rmSync(path.join(sb.dir('demo-1'), 'notes.txt'));
  assert.equal(sb.run(taskExport.PRUNE_SCRIPT, ['demo-1']).status, 0);
  assert.ok(!fs.existsSync(sb.dir('demo-1')));
  assert.equal(sb.run(taskExport.PRUNE_SCRIPT, ['never-written']).status, 0);
  fs.rmSync(sb.home, { recursive: true, force: true });
});
