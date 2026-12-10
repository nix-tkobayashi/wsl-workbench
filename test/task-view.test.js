const { test } = require('node:test');
const assert = require('node:assert/strict');
const view = require('../src/task-view');

test('clampPanelWidth keeps the panel and the editor usable', () => {
  assert.equal(view.clampPanelWidth(300, 1200), 300);
  assert.equal(view.clampPanelWidth(50, 1200), view.PANEL_MIN);
  assert.equal(view.clampPanelWidth(2000, 1200), 1200 - 1 - view.EDITOR_MIN);
  assert.equal(view.clampPanelWidth(2000, 1200, 300), 1200 - 1 - view.EDITOR_MIN - 300);
  assert.equal(view.clampPanelWidth(NaN, 1200), view.PANEL_DEFAULT);
  assert.equal(view.clampPanelWidth(500, 300), view.PANEL_MIN); // narrow row: stays at the minimum
  assert.equal(view.clampPanelWidth(350, 400), view.fitPanelWidths([350], 400)[0]); // drag agrees with layout
  assert.equal(view.clampPanelWidth(500, 279, 139), 139); // never past the row beside the other panel
  assert.equal(view.clampPanelWidth(10, 279, 139), 139); // ...and the minimum yields too
});

test('filterRepos matches case-insensitively and lists checked repos first', () => {
  const repos = ['org/alpha', 'org/Beta', 'org/gamma-beta'];
  assert.deepEqual(view.filterRepos(repos, 'BETA'), ['org/Beta', 'org/gamma-beta']);
  assert.deepEqual(view.filterRepos(repos, '', new Set(['org/gamma-beta'])), ['org/gamma-beta', 'org/alpha', 'org/Beta']);
  assert.deepEqual(view.filterRepos(repos, 'zzz'), []);
});

test('isOverdue compares the due date with today', () => {
  const now = new Date(2026, 10, 21, 9, 0); // 2026-11-21 local
  assert.equal(view.isOverdue('2026-11-20', now), true);
  assert.equal(view.isOverdue('2026-11-21', now), false);
  assert.equal(view.isOverdue(null, now), false);
  assert.equal(view.isOverdue('soon', now), false);
});

test('timeLabel formats HH:MM', () => {
  assert.equal(view.timeLabel(new Date(2026, 0, 1, 7, 5)), '07:05');
  assert.equal(view.timeLabel('nope'), '');
});

test('the dialog repo cap matches the one main enforces', () => {
  assert.equal(view.REPOS_MAX, require('../src/tasks').REPOS_MAX);
});

test('fitPanelWidths keeps saved widths when they fit, else shrinks every panel in proportion', () => {
  assert.deepEqual(view.fitPanelWidths([300, 280], 1400), [300, 280]);
  // 880px window, 330px tree: 549px row, both panels at least their minimum and never clipped
  const fitted = view.fitPanelWidths([300, 300], 549);
  assert.deepEqual(fitted, [view.PANEL_MIN, view.PANEL_MIN]);
  const mid = view.fitPanelWidths([400, 200], 900); // 900-240-2 = 658 available of 600 wanted -> fits
  assert.deepEqual(mid, [400, 200]);
  const squeezed = view.fitPanelWidths([600, 300], 900); // 658 available of 900 wanted
  assert.ok(squeezed[0] + squeezed[1] <= 658 && squeezed[0] > squeezed[1]);
  assert.deepEqual(view.fitPanelWidths([NaN], 1000), [view.PANEL_DEFAULT]);
});

test('fitPanelWidths never exceeds a row too narrow for the minimums', () => {
  const w = view.fitPanelWidths([300, 300], 279); // 880px window with the tree dragged to 600px
  assert.ok(w[0] + w[1] + 2 <= 279, String(w));
  assert.equal(w[0], w[1]);
  assert.deepEqual(view.fitPanelWidths([300], 100), [99]);
  assert.deepEqual(view.fitPanelWidths([300, 300], 0), [0, 0]);
});

test('fitPanelWidths keeps the editor minimum when one panel hits its own minimum', () => {
  const w = view.fitPanelWidths([1000, 180], 800); // 800-240-2 = 558 available
  assert.ok(w[0] + w[1] <= 558, String(w));
  assert.equal(w[1], view.PANEL_MIN);
  assert.equal(w[0], 558 - view.PANEL_MIN);
});

test('terminalUrl passes a one-line http(s) URL and refuses anything that could act on the command line', () => {
  assert.equal(view.terminalUrl('https://github.com/o/r/issues/130'), 'https://github.com/o/r/issues/130');
  assert.equal(view.terminalUrl('https://example.backlog.jp/view/PRJ-1'), 'https://example.backlog.jp/view/PRJ-1');
  assert.equal(view.terminalUrl('https://github.com/o/r/issues/1\nrm -rf ~'), '');
  assert.equal(view.terminalUrl('https://github.com/o/r/issues/1\r'), '');
  assert.equal(view.terminalUrl('https://github.com/o/r issues'), '');
  assert.equal(view.terminalUrl('https://github.com/\u001b[201~x'), '');
  assert.equal(view.terminalUrl('javascript:alert(1)'), '');
  assert.equal(view.terminalUrl(''), '');
  assert.equal(view.terminalUrl(null), '');
});

test('panelList gives one panel per Backlog space, between GitHub and Slack', () => {
  assert.deepEqual(view.panelList(null), []);
  assert.deepEqual(view.panelList({ github: null, backlog: [], slack: null }), []);
  const cfg = {
    github: { tokenKey: 'T', repos: ['a/b'] },
    backlog: [{ tokenKey: 'K1', space: 'Alpha', domain: 'com' }, { tokenKey: 'K2', space: 'beta', domain: 'jp' }, { tokenKey: 'K3', space: 'alpha', domain: 'com' }],
    slack: { tokenKey: 'S' }
  };
  const list = view.panelList(cfg);
  assert.deepEqual(list.map((p) => p.id), ['github', 'backlog:alpha.com', 'backlog:beta.jp', 'slack']);
  assert.deepEqual(list.map((p) => p.provider), ['github', 'backlog', 'backlog', 'slack']);
  assert.deepEqual(list.map((p) => p.title), ['GitHub', 'Backlog: Alpha', 'Backlog: beta', 'Slack']);
  assert.equal(list[1].cfg, cfg.backlog[0]);
  // Not set up enough to list anything: no panel.
  assert.deepEqual(view.panelList({ github: { tokenKey: 'T', repos: [] }, gitlab: { tokenKey: 'G' }, backlog: [{ tokenKey: '', space: 'x' }], slack: {} }), []);
  // GitLab comes after GitHub; a self-managed host is named in the title.
  const gl = view.panelList({ ...cfg, gitlab: { tokenKey: 'G', host: 'gitlab.com' } });
  assert.deepEqual(gl.map((p) => p.id), ['github', 'gitlab', 'backlog:alpha.com', 'backlog:beta.jp', 'slack']);
  assert.equal(gl[1].title, 'GitLab');
  assert.equal(view.panelList({ gitlab: { tokenKey: 'G', host: 'gitlab.example.com' } })[0].title, 'GitLab: gitlab.example.com');
});

test('many panels never squeeze the editor below its minimum in a row with room for it', () => {
  // GitHub + 5 Backlog spaces + Slack in a 1200px row: 7 × 180 would leave the editor nothing.
  const w = view.fitPanelWidths(Array(7).fill(280), 1200);
  assert.ok(w.every((x) => x === w[0] && x > 0), String(w));
  assert.ok(1200 - w.reduce((a, b) => a + b, 0) - w.length >= view.EDITOR_MIN, String(w));
  // Six panels whose minimums fit the row but not beside the editor: the same rule.
  const six = view.fitPanelWidths(Array(6).fill(280), 1200);
  assert.ok(1200 - six.reduce((a, b) => a + b, 0) - six.length >= view.EDITOR_MIN, String(six));
  // Dragging one of them can't take the editor's minimum either.
  const others = w.slice(1).reduce((a, b) => a + b + 1, 0);
  assert.ok(view.clampPanelWidth(900, 1200, others) <= 1200 - others - 1 - view.EDITOR_MIN);
});

test('panelList tells apart two spaces of the same name on backlog.com and backlog.jp', () => {
  const list = view.panelList({ backlog: [{ tokenKey: 'K1', space: 'acme', domain: 'com' }, { tokenKey: 'K2', space: 'Acme', domain: 'jp' }, { tokenKey: 'K3', space: 'other', domain: 'jp' }] });
  assert.deepEqual(list.map((p) => p.title), ['Backlog: acme.backlog.com', 'Backlog: Acme.backlog.jp', 'Backlog: other']);
  assert.deepEqual(list.map((p) => p.tip), ['acme.backlog.com', 'Acme.backlog.jp', 'other.backlog.jp']);
});

test('filterChannels matches the name case-insensitively (a leading # is ignored) and lists checked channels first', () => {
  const chans = [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'dev-General' }, { id: 'C3', name: 'random' }];
  assert.deepEqual(view.filterChannels(chans, 'GENERAL').map((c) => c.id), ['C1', 'C2']);
  assert.deepEqual(view.filterChannels(chans, '#gen').map((c) => c.id), ['C1', 'C2']);
  assert.deepEqual(view.filterChannels(chans, '', new Set(['C3'])).map((c) => c.id), ['C3', 'C1', 'C2']);
  assert.deepEqual(view.filterChannels(chans, 'zzz'), []);
});

test('filterProjects matches key or name case-insensitively and lists checked projects first', () => {
  const ps = [{ id: 1, key: 'WEB', name: 'Website' }, { id: 2, key: 'APP', name: 'Mobile web app' }, { id: 3, key: 'OPS', name: 'Operations' }];
  assert.deepEqual(view.filterProjects(ps, 'web').map((p) => p.id), [1, 2]);
  assert.deepEqual(view.filterProjects(ps, 'OPS').map((p) => p.id), [3]);
  assert.deepEqual(view.filterProjects(ps, '', new Set([3])).map((p) => p.id), [3, 1, 2]);
  assert.deepEqual(view.filterProjects(ps, 'zzz'), []);
});

test('unreadIds: nothing is unread without a record; then new tasks and changed stamps are', () => {
  const items = [{ id: 'a', updated: '1' }, { id: 'b', updated: '2' }, { id: 's' }];
  assert.deepEqual(view.unreadIds(null, items), []);
  assert.deepEqual(view.unreadIds([], items), []);
  assert.deepEqual(view.unreadIds({ a: '1', b: '2', s: '' }, items), []);
  assert.deepEqual(view.unreadIds({ a: '1', b: '1' }, items), ['b', 's']);
  assert.deepEqual(view.unreadIds({}, items), ['a', 'b', 's']);
  assert.deepEqual(view.unreadIds({ constructor: '' }, [{ id: 'toString' }, { id: 'constructor' }, null, { id: 5 }]), ['toString']);
});

test('nextSeen: the first list is the starting point; later ones keep unread tasks unread until marked', () => {
  const v1 = [{ id: 'a', updated: '1' }, { id: 'b', updated: '1' }];
  const seen1 = view.nextSeen(null, v1);
  assert.deepEqual(seen1, { a: '1', b: '1' });
  const v2 = [{ id: 'a', updated: '2' }, { id: 'c', updated: '1' }, { id: 'b', updated: '1' }];
  const seen2 = view.nextSeen(seen1, v2);
  assert.deepEqual(seen2, { a: '1', b: '1' }, 'a keeps its old stamp, c has none: both stay unread');
  assert.deepEqual(view.unreadIds(seen2, v2), ['a', 'c']);
  assert.deepEqual(view.unreadIds(view.nextSeen(seen2, v2), v2), ['a', 'c'], 'a refresh marks nothing read');
  const seen3 = view.nextSeen(seen2, v2, ['a']);
  assert.deepEqual(view.unreadIds(seen3, v2), ['c']);
  assert.deepEqual(view.unreadIds(view.nextSeen(seen3, v2, 'all'), v2), []);
});

test('nextSeen: a task that left the list is forgotten, so it is new again when it comes back', () => {
  const seen = view.nextSeen({ a: '1', gone: '1' }, [{ id: 'a', updated: '1' }]);
  assert.deepEqual(seen, { a: '1' });
  assert.deepEqual(view.unreadIds(seen, [{ id: 'a', updated: '1' }, { id: 'gone', updated: '1' }]), ['gone']);
  assert.deepEqual(view.nextSeen({ a: '1' }, []), {});
});

test('nextSeen: any string is an id, __proto__ included', () => {
  const items = [{ id: '__proto__', updated: '1' }];
  const seen = JSON.parse(JSON.stringify(view.nextSeen({}, items, 'all')));
  assert.deepEqual(view.unreadIds(seen, items), []);
  assert.deepEqual(view.unreadIds(seen, [{ id: '__proto__', updated: '2' }]), ['__proto__']);
});

test('unreadLabel: empty for none, capped at 99+', () => {
  assert.equal(view.unreadLabel(0), '');
  assert.equal(view.unreadLabel(undefined), '');
  assert.equal(view.unreadLabel(-1), '');
  assert.equal(view.unreadLabel(3), '3');
  assert.equal(view.unreadLabel(99), '99');
  assert.equal(view.unreadLabel(100), '99+');
});

test('watchSections splits a Backlog list into my tasks and the issues only watched', () => {
  const a = { id: 'A-1', roles: ['assignee'] };
  const both = { id: 'A-2', roles: ['assignee', 'watcher'] };
  const w = { id: 'W-1', roles: ['watcher'] };
  const plain = { id: 'P-1' }; // no roles (a list fetched by an older version): mine
  assert.deepEqual(view.watchSections([w, a, both, plain, null]), [{ key: 'mine', items: [a, both, plain] }, { key: 'watching', items: [w] }]);
  // A group without items has no heading.
  assert.deepEqual(view.watchSections([a]), [{ key: 'mine', items: [a] }]);
  assert.deepEqual(view.watchSections([w]), [{ key: 'watching', items: [w] }]);
  assert.deepEqual(view.watchSections([]), []);
  assert.deepEqual(view.watchSections(null), []);
});

test('kindSections splits a GitHub list into pull requests (drafts included), then issues', () => {
  const pr = { id: 'r#1', kind: 'pr' };
  const draft = { id: 'r#2', kind: 'pr', draft: true };
  const issue = { id: 'r#3', kind: 'issue' };
  assert.deepEqual(view.kindSections([issue, pr, null, draft]), [{ key: 'pr', items: [pr, draft] }, { key: 'issue', items: [issue] }]);
  // A group without items has no heading.
  assert.deepEqual(view.kindSections([pr]), [{ key: 'pr', items: [pr] }]);
  assert.deepEqual(view.kindSections([issue]), [{ key: 'issue', items: [issue] }]);
  assert.deepEqual(view.kindSections([]), []);
  assert.deepEqual(view.kindSections(undefined), []);
});

test('collapsedKeys / setCollapsed: folded headings, stored as a clean list of keys', () => {
  assert.deepEqual(view.collapsedKeys(['pr', 'pr', '', 3, null, 'issue']), ['pr', 'issue']);
  assert.deepEqual(view.collapsedKeys(null), []);
  assert.deepEqual(view.collapsedKeys({ pr: true }), [], 'anything but a list = nothing folded');
  assert.deepEqual(view.setCollapsed([], 'watching', true), ['watching']);
  assert.deepEqual(view.setCollapsed(['watching'], 'watching', true), ['watching'], 'already folded: stays once');
  assert.deepEqual(view.setCollapsed(['mine', 'watching'], 'watching', false), ['mine']);
  assert.deepEqual(view.setCollapsed(['mine'], 'pr', false), ['mine']);
  assert.deepEqual(view.setCollapsed('garbage', 'pr', true), ['pr']);
});

test('nextSeen: a task marked unread again is unread until marked read, across refreshes and updates', () => {
  const v1 = [{ id: 'a', updated: '1' }, { id: 'b', updated: '1' }, { id: 's' }];
  const seen = view.nextSeen({ a: '1', b: '1', s: '' }, v1, [], ['a', 's', 'nope']);
  assert.deepEqual(seen, { b: '1' });
  assert.deepEqual(view.unreadIds(seen, v1), ['a', 's']);
  assert.deepEqual(view.unreadIds(view.nextSeen(seen, v1), v1), ['a', 's'], 'a refresh keeps them unread');
  const v2 = [{ id: 'a', updated: '2' }, { id: 'b', updated: '1' }, { id: 's' }];
  assert.deepEqual(view.unreadIds(view.nextSeen(seen, v2), v2), ['a', 's']);
  assert.deepEqual(view.unreadIds(view.nextSeen(seen, v2, ['a']), v2), ['s']);
  assert.deepEqual(view.unreadIds(view.nextSeen(seen, v2, 'all'), v2), []);
  // Without a record yet (the first list): the rest is the starting point, the marked one unread.
  assert.deepEqual(view.nextSeen(null, v1, [], ['b']), { a: '1', s: '' });
  // Marked unread wins over marked read in the same step.
  assert.deepEqual(view.nextSeen({ a: '1' }, v1, 'all', ['a']), { b: '1', s: '' });
});
