// Task panels (issues #127, #133, #134): GitHub tasks, GitLab tasks, the tasks of each Backlog space and Slack
// To-dos, each in its own resizable panel to the right of the editor. Loaded after renderer.js and
// uses its globals (config, t, secretsWs, activeTerminal, shellQuotePath). The main process holds the tokens and
// makes the API calls; this side only names the secret that holds a token.
(function () {
  const PROVIDERS = ['github', 'gitlab', 'backlog', 'slack'];
  const REFRESH_MS = 5 * 60 * 1000;
  const HIDDEN_KEY = 'taskPanelsHidden';
  const view = window.taskView;
  const remindLib = window.taskReminders;
  const row = document.getElementById('editorRow');
  const emptyConfig = () => ({ github: null, gitlab: null, backlog: [], slack: null });

  let taskConfig = emptyConfig();
  let gen = 0; // bumped on every workspace change: results for the previous one are dropped
  const freshState = () => ({ loading: false, items: null, truncated: false, error: null, at: null, unread: new Set() });

  // What the user has seen of a panel's list (view.unreadIds / nextSeen), kept across restarts:
  // { cfg, seen } per workspace and panel. A record made under other settings doesn't count —
  // the first list of new settings is a starting point, not a pile of new tasks.
  const seenKey = (p) => `taskSeen:${config.distro}:${config.wslPath}:${p.id}`;
  const seenMemory = new Map(); // the same records, for when localStorage can't be read or written
  function readSeen(p) {
    const usable = (rec) => (rec && rec.cfg === JSON.stringify(p.cfg) && rec.seen && typeof rec.seen === 'object' ? rec.seen : null);
    let stored = null;
    try { stored = usable(JSON.parse(localStorage.getItem(seenKey(p)) || 'null')); } catch {}
    return stored || usable(seenMemory.get(seenKey(p)));
  }
  function writeSeen(p, seen) {
    const rec = { cfg: JSON.stringify(p.cfg), seen };
    seenMemory.set(seenKey(p), rec);
    try { localStorage.setItem(seenKey(p), JSON.stringify(rec)); } catch {}
  }
  // After a list arrived, or tasks were marked read (`readIds`, 'all'): what is unread now.
  // `unreadIds`: tasks marked unread again.
  function updateUnread(p, readIds = [], unreadIds = []) {
    const st = p.state;
    if (!config || !st.items) { st.unread = new Set(); return; }
    const seen = view.nextSeen(readSeen(p), st.items, readIds, unreadIds);
    writeSeen(p, seen);
    st.unread = new Set(view.unreadIds(seen, st.items));
  }
  function markRead(p, readIds) {
    if (!p.state.unread.size) return;
    updateUnread(p, readIds);
    render(p);
    reportUnread();
  }
  function markUnread(p, id) {
    if (!p.state.items || p.state.unread.has(id)) return;
    updateUnread(p, [], [id]);
    render(p);
    reportUnread();
  }
  // The tab of this workspace shows the total (main, tabs:state).
  let reported = -1;
  function reportUnread() {
    let total = 0;
    for (const p of panels.values()) total += p.state.unread.size;
    if (total === reported) return;
    reported = total;
    window.api.tasksUnread(total);
  }
  // The panels on screen, left to right (view.panelList of the settings): id -> { id, provider,
  // title, cfg, root, handle, state }. A Backlog space has its own panel ('backlog:<space>.<domain>').
  const panels = new Map();
  const shownPanels = () => (config && !readHidden() ? [...panels.values()] : []);

  function readHidden() { try { return localStorage.getItem(HIDDEN_KEY) === '1'; } catch { return false; } }
  function writeHidden(on) { try { localStorage.setItem(HIDDEN_KEY, on ? '1' : '0'); } catch {} }
  function readWidth(p) {
    const read = (key) => { const n = parseInt(localStorage.getItem(key), 10); return Number.isFinite(n) ? n : null; };
    try {
      // A Backlog space without a width of its own starts at the one saved before spaces had
      // their own panels.
      const own = read(`taskPaneWidth:${p.id}`);
      if (own != null) return own;
      const legacy = p.provider === 'backlog' ? read('taskPaneWidth:backlog') : null;
      return legacy != null ? legacy : view.PANEL_DEFAULT;
    } catch { return view.PANEL_DEFAULT; }
  }
  function writeWidth(p, w) { try { localStorage.setItem(`taskPaneWidth:${p.id}`, String(w)); } catch {} }
  // The headings folded in a panel (task-view collapsedKeys), kept per panel across restarts.
  // Read afresh each time: another workspace view may have folded a heading of the same panel.
  // A state that couldn't be stored is kept in memory and wins over the stale stored one.
  const collapsedMemory = new Map();
  function readCollapsed(p) {
    if (collapsedMemory.has(p.id)) return collapsedMemory.get(p.id);
    try { return view.collapsedKeys(JSON.parse(localStorage.getItem(`taskCollapsed:${p.id}`) || 'null')); } catch { return []; }
  }
  function writeCollapsed(p, keys) {
    try { localStorage.setItem(`taskCollapsed:${p.id}`, JSON.stringify(keys)); collapsedMemory.delete(p.id); } catch { collapsedMemory.set(p.id, keys); }
  }

  // This workspace's task reminders (main stores them and says when one is due):
  // `${panel}\n${id}` -> reminder.
  let reminders = new Map();
  let panelsWs = null; // the workspace the panels on screen belong to (set once it is applied)
  const reminderKey = (panelId, id) => `${panelId}\n${id}`;
  // `applied`: the workspace was just applied (no due dialog is up).
  async function loadReminders(applied = false) {
    // Mid-switch (the new workspace not applied yet): the panels and a due dialog are the old one's.
    if (!panelsWs || !sameSecretsWs(panelsWs)) return;
    const myGen = gen;
    const ws = panelsWs;
    let list;
    try { list = await window.api.tasksReminders(applied, ws); } catch { return; }
    if (myGen !== gen || panelsWs !== ws || !Array.isArray(list)) return;
    reminders = new Map(list.map((r) => [reminderKey(r.panel, r.id), r]));
    for (const p of panels.values()) render(p);
    pruneDue();
  }


  // Show the panels (none set up = just the editor) at their saved widths, fitted so the editor
  // keeps its minimum width.
  function layoutPanels() {
    const rowWidth = row.getBoundingClientRect().width;
    const shown = shownPanels();
    for (const p of panels.values()) {
      p.root.classList.toggle('hidden', !shown.includes(p));
      p.handle.classList.toggle('hidden', !shown.includes(p));
    }
    const widths = rowWidth > 0 ? view.fitPanelWidths(shown.map(readWidth), rowWidth) : shown.map(readWidth);
    shown.forEach((p, i) => { p.root.style.width = `${widths[i]}px`; });
  }

  function errorText(code) {
    const key = `tasks.error.${code}`;
    const text = t(key);
    return text === key ? t('tasks.error.generic').replace('{code}', String(code)) : text;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // GitHub issues / PRs and GitLab issues / merge requests: [roles] [kind] [ref] / title.
  function kindLabel(item) {
    if (item.kind === 'mr') return item.draft ? t('tasks.kind.draftMr') : 'MR';
    return item.kind === 'pr' ? (item.draft ? t('tasks.kind.draft') : 'PR') : 'Issue';
  }

  function githubItemEl(item) {
    const btn = el('button', 'task-item');
    btn.title = item.url;
    const line1 = el('div', 'task-line1');
    for (const role of item.roles) {
      const mark = el('span', `task-mark ${role}`, ROLE_MARKS[role] || '●');
      mark.title = t(`tasks.role.${role}`);
      line1.appendChild(mark);
    }
    line1.appendChild(el('span', 'task-kind', kindLabel(item)));
    line1.appendChild(el('span', 'task-ref', item.ref));
    btn.append(line1, el('div', 'task-item-title', item.title));
    return btn;
  }

  // Whether a Backlog panel lists watched issues too: its list is then shown in two groups.
  const showsWatching = (p) => p.provider === 'backlog' && p.cfg.watching !== false;
  const ROLE_MARKS = { assignee: '●', reviewer: '◆', watcher: '◎' };

  // Backlog issues and Slack to-dos: [ref] / title / [status] [due]. `marks`: the roles to mark
  // before the ref (a Backlog panel with watched issues: ● assigned, ◎ watched).
  function plainItemEl(item, marks = []) {
    const btn = el('button', 'task-item');
    btn.title = item.url;
    const meta = el('div', 'task-meta');
    if (item.status) meta.appendChild(el('span', 'task-status', item.status));
    if (item.due) {
      const due = el('span', 'task-due', t('tasks.due').replace('{date}', item.due));
      if (view.isOverdue(item.due)) due.classList.add('overdue');
      meta.appendChild(due);
    }
    if (item.ref) {
      const line1 = el('div', 'task-line1');
      for (const role of marks) {
        const mark = el('span', `task-mark ${role}`, ROLE_MARKS[role]);
        mark.title = t(`tasks.role.${role}`);
        line1.appendChild(mark);
      }
      line1.appendChild(el('span', 'task-ref', item.ref));
      btn.appendChild(line1);
    }
    btn.append(el('div', 'task-item-title', item.title || t('tasks.untitled')), meta);
    return btn;
  }

  // Type a task's URL into the focused terminal pane, without Enter (issue #130) — as the
  // secrets panel's → does with a secret's path.
  function insertUrl(url) {
    const text = view.terminalUrl(url);
    const entry = activeTerminal();
    if (!text || !entry || entry.exited) return;
    entry.term.paste(text);
    entry.term.focus();
  }

  // The panel header's →: type the path of the file the panel's list is written to (task-export.js)
  // into the focused terminal pane, without Enter — "this list" for an agent running there, which
  // can't see the panel.
  async function insertListPath(p) {
    const entry = activeTerminal();
    const ws = secretsWs();
    if (!entry || entry.exited || !ws) return;
    // The file is in the local distro: a pane whose shell runs over ssh can't read it.
    if (entry.remote) { alert(errorText('export-remote')); return; }
    const myGen = gen;
    const st = p.state; // replaced when the panel's settings change: the list clicked is gone then
    let res;
    try { res = await window.api.tasksExportPath(p.id, ws); } catch { res = { ok: false, error: 'network' }; }
    if (myGen !== gen || panels.get(p.id) !== p || p.state !== st) return;
    if (!res || !res.ok) { alert(errorText((res && res.error) || 'network')); return; }
    // The wait may have outlasted a pane switch or close: only the pane the click was meant for.
    if (entry.exited || entry.remote || activeTerminal() !== entry) return;
    entry.term.paste(`${shellQuotePath(res.path)} `);
    entry.term.focus();
  }

  // One list row: the task itself (click = open in the browser) and its → button.
  function itemRowEl(p, item) {
    const wrap = el('div', 'task-item-row');
    const marks = showsWatching(p) && Array.isArray(item.roles) ? item.roles.filter((r) => r === 'assignee' || r === 'watcher') : [];
    const node = p.provider === 'github' || p.provider === 'gitlab' ? githubItemEl(item) : plainItemEl(item, marks);
    node.dataset.id = item.id;
    if (marks.length && !marks.includes('assignee')) wrap.classList.add('watching');
    if (p.state.unread.has(item.id)) {
      wrap.classList.add('unread');
      const dot = el('span', 'task-new', '●');
      dot.title = t('tasks.unreadItem');
      (node.querySelector('.task-line1') || node).prepend(dot);
    }
    node.addEventListener('click', () => { window.api.openExternal(item.url); markRead(p, [item.id]); });
    // Read ⇄ unread by hand (shown while the row is pointed at or holds the focus).
    const isUnread = p.state.unread.has(item.id);
    const toggle = el('button', 'task-btn task-toggle-read', isUnread ? '✓' : '●');
    toggle.dataset.id = item.id;
    toggle.title = t(isUnread ? 'tasks.markRead' : 'tasks.markUnread');
    toggle.addEventListener('click', () => { if (isUnread) markRead(p, [item.id]); else markUnread(p, item.id); });
    const insert = el('button', 'task-btn task-insert', '→');
    insert.dataset.id = item.id;
    insert.title = t('tasks.insertUrl');
    insert.disabled = !view.terminalUrl(item.url);
    insert.addEventListener('click', () => insertUrl(item.url));
    // ⏰: set, change or remove a reminder; one set stays in view with its time.
    const reminder = reminders.get(reminderKey(p.id, item.id));
    const remind = el('button', 'task-btn task-remind', reminder ? `⏰ ${remindLib.shortLabel(reminder.at, new Date())}` : '⏰');
    remind.dataset.id = item.id;
    if (reminder) {
      remind.classList.add('set');
      if (reminder.at <= Date.now()) remind.classList.add('due');
    }
    remind.title = reminder ? t('tasks.reminder.change').replace('{time}', new Date(reminder.at).toLocaleString()) : t('tasks.reminder.set');
    remind.addEventListener('click', () => openReminder(p, item));
    wrap.append(node, remind, toggle, insert);
    return wrap;
  }

  function render(p) {
    const root = p.root;
    const st = p.state;
    p.handle.title = t('ui.dragToResize');
    const title = root.querySelector('.task-title');
    title.textContent = p.title;
    title.title = p.tip || p.title;
    root.classList.toggle('loading', st.loading);
    const refreshBtn = root.querySelector('.task-refresh');
    refreshBtn.disabled = st.loading;
    refreshBtn.title = t('tasks.refresh');
    root.querySelector('.task-settings').title = t('tasks.settings');
    const insertList = root.querySelector('.task-insert-list');
    insertList.title = t('tasks.insertList');
    insertList.disabled = !st.items; // nothing fetched yet: no file
    root.querySelector('.task-count').textContent = st.items ? `(${st.items.length})` : '';
    const unreadBtn = root.querySelector('.task-unread');
    unreadBtn.textContent = view.unreadLabel(st.unread.size);
    unreadBtn.title = t('tasks.unread').replace('{n}', String(st.unread.size));
    unreadBtn.classList.toggle('hidden', !st.unread.size);
    root.querySelector('.task-updated').textContent = st.at ? t('tasks.updatedAt').replace('{time}', view.timeLabel(st.at)) : '';
    const msg = root.querySelector('.task-message');
    let text = '';
    if (st.error) text = errorText(st.error);
    else if (st.items && st.truncated) text = t('tasks.truncated'); // before "empty": an empty partial list proves nothing
    else if (st.items && !st.items.length) text = t(p.provider === 'slack' ? 'tasks.emptyTodos' : showsWatching(p) ? 'tasks.emptyWatching' : 'tasks.empty');
    else if (!st.items && st.loading) text = t('tasks.loading');
    msg.textContent = text;
    msg.classList.toggle('hidden', !text);
    msg.classList.toggle('error', !!st.error);
    const list = root.querySelector('.task-list');
    // Keep keyboard focus on the same task (or heading) across a re-render (e.g. the 5-minute refresh).
    const active = list.contains(document.activeElement) ? document.activeElement : null;
    const focusedSection = active && active.classList.contains('task-section') ? active.dataset.section : null;
    const focused = active && !focusedSection ? active.dataset.id : null;
    const focusedCls = active && active.classList.contains('task-insert') ? '.task-insert' : active && active.classList.contains('task-toggle-read') ? '.task-toggle-read'
      : active && active.classList.contains('task-remind') ? '.task-remind' : '.task-item';
    list.textContent = '';
    // A Backlog panel with watched issues: "My tasks" and "Watching"; a GitHub panel: pull requests
    // and issues — each under its own heading, which folds its rows away and back.
    const sections = showsWatching(p) ? view.watchSections(st.items || [])
      : p.provider === 'github' ? view.kindSections(st.items || [])
      : [{ key: null, items: st.items || [] }];
    const collapsed = readCollapsed(p);
    for (const section of sections) {
      // Each group in a box of its own, so its heading stays in view only while its rows do.
      const box = section.key ? list.appendChild(el('div', `task-group ${section.key}`)) : list;
      const folded = !!section.key && collapsed.includes(section.key);
      if (section.key) {
        const head = el('button', `task-section ${section.key}`);
        head.type = 'button';
        head.dataset.section = section.key;
        head.setAttribute('aria-expanded', String(!folded));
        head.title = t(folded ? 'tasks.section.expand' : 'tasks.section.collapse');
        head.appendChild(el('span', 'task-section-caret', folded ? '▸' : '▾'));
        const role = section.key === 'watching' ? 'watcher' : section.key === 'mine' ? 'assignee' : null;
        if (role) head.appendChild(el('span', `task-mark ${role}`, ROLE_MARKS[role]));
        head.append(el('span', 'task-section-name', t(`tasks.section.${section.key}`)), el('span', 'task-section-count', `(${section.items.length})`));
        // Folded: its new and updated tasks are out of sight, so the heading says how many.
        const unread = folded ? section.items.filter((i) => st.unread.has(i.id)).length : 0;
        if (unread) {
          const badge = el('span', 'task-section-unread', `● ${unread}`);
          badge.title = t('tasks.section.unread').replace('{n}', String(unread));
          head.appendChild(badge);
        }
        // What the heading shows flips (another view may have stored otherwise meanwhile).
        head.addEventListener('click', () => { writeCollapsed(p, view.setCollapsed(readCollapsed(p), section.key, !folded)); render(p); });
        box.appendChild(head);
        if (focusedSection === section.key) head.focus();
      }
      if (folded) continue;
      for (const item of section.items) {
        const node = itemRowEl(p, item);
        box.appendChild(node);
        if (focused && item.id === focused) node.querySelector(focusedCls).focus();
      }
    }
  }

  // `fresh`: a manual ⟳ — skip cached lookups (Backlog's status list, Slack's message texts).
  async function refresh(p, fresh = false) {
    if (!shownPanels().includes(p)) return;
    const st = p.state;
    if (st.loading) return;
    const myGen = gen;
    st.loading = true;
    render(p);
    let res;
    try { res = await window.api.tasksList(p.id, secretsWs(), fresh); } catch { res = { ok: false, error: 'network' }; }
    // The workspace changed meanwhile (its own refresh is under way), or the panel's settings did.
    if (myGen !== gen || panels.get(p.id) !== p || p.state !== st) return;
    st.loading = false;
    if (res && res.ok) { st.items = res.items || []; st.truncated = !!res.truncated; st.error = null; st.at = new Date(); updateUnread(p); }
    else st.error = (res && res.error) || 'network';
    render(p);
    reportUnread();
  }

  function createPanel(desc) {
    const handle = el('div', 'resizer vertical task-resizer');
    const root = el('section', 'task-pane');
    root.dataset.panel = desc.id;
    const head = el('div', 'task-head');
    const refreshBtn = el('button', 'task-btn task-refresh', '⟳');
    const settingsBtn = el('button', 'task-btn task-settings', '⚙');
    const insertBtn = el('button', 'task-btn task-insert-list', '→');
    const unreadBtn = el('button', 'task-unread hidden');
    head.append(el('span', 'task-title'), el('span', 'task-count'), unreadBtn, el('span', 'task-updated'), insertBtn, refreshBtn, settingsBtn);
    root.append(head, el('div', 'task-message hidden'), el('div', 'task-list'));
    const p = { ...desc, root, handle, state: freshState() };
    refreshBtn.addEventListener('click', () => refreshOne(p.id));
    insertBtn.addEventListener('click', () => insertListPath(p));
    unreadBtn.addEventListener('click', () => markRead(p, 'all'));
    settingsBtn.addEventListener('click', () => openSettings(p.provider, p.id));
    initResizer(p);
    return p;
  }

  // Make the panels on screen those of `next` settings: new ones are created, removed ones go,
  // and one whose settings changed drops its list (it belongs to the old settings).
  function applyConfig(next) {
    taskConfig = next || emptyConfig();
    const wanted = view.panelList(taskConfig);
    const ids = new Set(wanted.map((d) => d.id));
    // Panels added, removed or in another order (a space removed and added again elsewhere).
    const changed = [...panels.keys()].join('\n') !== wanted.map((d) => d.id).join('\n');
    // A resize under way ends first, while every panel is still in place to be measured: the
    // handles are about to move, which drops the pointer capture.
    if (changed) for (const p of panels.values()) if (p.endDrag) p.endDrag();
    for (const [id, p] of panels) {
      if (ids.has(id)) continue;
      p.root.remove();
      p.handle.remove();
      panels.delete(id);
    }
    for (const desc of wanted) {
      const p = panels.get(desc.id);
      if (!p) { panels.set(desc.id, createPanel(desc)); continue; }
      if (JSON.stringify(p.cfg) !== JSON.stringify(desc.cfg)) { p.cfg = desc.cfg; p.state = freshState(); }
      p.title = desc.title;
      p.tip = desc.tip;
    }
    // Put them in order only when needed: moving a node drops the keyboard focus in it.
    if (changed) {
      const ordered = wanted.map((d) => panels.get(d.id));
      panels.clear();
      for (const p of ordered) { panels.set(p.id, p); row.append(p.handle, p.root); }
    }
    for (const p of panels.values()) render(p);
    layoutPanels();
    reportUnread(); // a panel that went took its unread tasks along
  }

  // Re-read the settings first: another window on the same workspace may have changed them
  // (a panel set up there appears here, one removed there disappears).
  async function reloadConfig() {
    if (!config) return false;
    const myGen = gen;
    let res;
    try { res = await window.api.tasksGetConfig(); } catch { return false; }
    if (myGen !== gen || !res) return false;
    applyConfig(res.config);
    return true;
  }

  async function refreshAll() {
    if (await reloadConfig()) for (const p of panels.values()) refresh(p);
  }
  // The reload may also have brought in a panel set up in another window, or emptied one whose
  // settings changed there: those load too.
  async function refreshOne(id) {
    if (!(await reloadConfig())) return;
    if (panels.has(id)) refresh(panels.get(id), true);
    refreshMissing();
  }
  // Every panel that has neither a list nor an error to show yet.
  function refreshMissing() {
    for (const p of panels.values()) if (!p.state.items && !p.state.error) refresh(p);
  }

  // After a workspace is applied: its own settings, panels and a first fetch.
  async function applyWorkspace() {
    const myGen = ++gen;
    if (closeDialog) closeDialog();
    reminders = new Map();
    panelsWs = null;
    closeDue(true);
    applyConfig(emptyConfig());
    if (!config) return;
    panelsWs = secretsWs();
    loadReminders(true);
    let res;
    try { res = await window.api.tasksGetConfig(); } catch { return; }
    if (myGen !== gen || !res) return;
    applyConfig(res.config);
    for (const p of panels.values()) refresh(p);
  }

  function toggleVisible() {
    if (!config) return;
    // Nothing to show or hide: don't store a "hidden" that would swallow the first panel set up.
    if (!panels.size) { alert(t('tasks.noneConfigured')); return; }
    if (readHidden()) {
      writeHidden(false);
      layoutPanels();
      refreshAll();
    } else {
      writeHidden(true);
      layoutPanels();
    }
  }

  // Drag the bar on a panel's left edge: the panel's width follows the pointer (pointer capture,
  // as the other resizers, so an iframe preview can't swallow the release).
  function initResizer(p) {
    const handle = p.handle;
    handle.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      try { handle.setPointerCapture(event.pointerId); } catch {}
      document.body.classList.add('resizing');
      const target = p.root;
      const right = target.getBoundingClientRect().right;
      const rowWidth = row.getBoundingClientRect().width;
      const others = () => shownPanels().filter((o) => o !== p);
      const othersWidth = others().reduce((sum, o) => sum + o.root.getBoundingClientRect().width + 1, 0);
      let width = target.getBoundingClientRect().width;
      const onMove = (moveEvent) => {
        if (moveEvent.buttons === 0) { onEnd(); return; }
        width = view.clampPanelWidth(right - moveEvent.clientX, rowWidth, othersWidth);
        target.style.width = `${width}px`;
      };
      const onEnd = () => {
        p.endDrag = null;
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onEnd);
        handle.removeEventListener('pointercancel', onEnd);
        try { handle.releasePointerCapture(event.pointerId); } catch {}
        document.body.classList.remove('resizing');
        // Save what is on screen for every shown panel (the others may be fitted below their saved
        // widths), so the next layout reproduces it instead of re-fitting the drag away.
        writeWidth(p, Math.round(width));
        for (const o of others()) writeWidth(o, Math.round(o.root.getBoundingClientRect().width));
      };
      p.endDrag = onEnd;
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onEnd);
      handle.addEventListener('pointercancel', onEnd);
    });
  }

  // --- Settings dialog ---

  const modal = document.getElementById('taskSettingsModal');
  const modalTitle = document.getElementById('taskSettingsTitle');
  const modalBody = document.getElementById('taskSettingsBody');
  const modalError = document.getElementById('taskSettingsError');
  const saveBtn = document.getElementById('taskSettingsSave');
  const clearBtn = document.getElementById('taskSettingsClear');
  const cancelBtn = document.getElementById('taskSettingsCancel');
  let closeDialog = null;

  function field(labelText, control, hint) {
    const label = el('label', 'secret-field');
    label.appendChild(el('span', null, labelText));
    label.appendChild(control);
    if (hint) label.appendChild(el('span', 'task-hint', hint));
    return label;
  }

  function select(options, value) {
    const s = document.createElement('select');
    for (const [v, text] of options) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = text;
      s.appendChild(o);
    }
    if (value != null && options.some(([v]) => v === value)) s.value = value;
    return s;
  }

  function githubForm(current, tokenSel, ws) {
    const checked = new Set(current ? current.repos : []);
    let login = null;
    let repos = [];
    let seq = 0;
    // A free-text field with suggestions, not a fixed list: fine-grained tokens can't list their
    // organizations (GET /user/orgs returns nothing), so the name must be typeable.
    const ownerSel = document.createElement('input');
    ownerSel.type = 'text';
    ownerSel.spellcheck = false;
    ownerSel.placeholder = t('tasks.ownerPlaceholder');
    const ownerList = document.createElement('datalist');
    ownerList.id = 'taskOwnerList';
    ownerSel.setAttribute('list', ownerList.id);
    ownerSel.disabled = true;
    const search = document.createElement('input');
    search.type = 'text';
    search.spellcheck = false;
    search.placeholder = t('tasks.searchRepos');
    const list = el('div', 'task-repo-list');
    const countEl = el('span', 'task-hint');
    const updateCount = () => { countEl.textContent = t('tasks.checkedCount').replace('{n}', String(checked.size)); };

    // `hint` (loading / an error) shows above the list. Checked repos are always listed (any
    // owner), also while the lookup is loading or failing, so one GitHub no longer returns —
    // deleted, or out of the token's reach — can still be unchecked.
    let repoHint = null;
    function renderRepos(hint = null) {
      repoHint = hint;
      list.textContent = '';
      if (hint) list.appendChild(el('div', 'task-hint', hint));
      const shown = view.filterRepos([...new Set([...repos, ...checked])], search.value, checked);
      if (!shown.length) { if (!hint) list.appendChild(el('div', 'task-hint', t('tasks.noRepos'))); return; }
      for (const r of shown) {
        const label = el('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = checked.has(r);
        box.addEventListener('change', () => { if (box.checked) checked.add(r); else checked.delete(r); updateCount(); });
        label.append(box, el('span', null, r));
        list.appendChild(label);
      }
    }

    async function loadRepos() {
      const my = ++seq;
      const owner = ownerSel.value.trim();
      repos = [];
      if (!owner) { renderRepos(t('tasks.chooseOwner')); return; }
      renderRepos(t('tasks.loading'));
      let res;
      try { res = await window.api.tasksGithubRepos({ tokenKey: tokenSel.value, owner, login, workspace: ws }); } catch { res = { ok: false, error: 'network' }; }
      if (my !== seq) return;
      if (!res || !res.ok) { renderRepos(errorText((res && res.error) || 'network')); return; }
      repos = res.repos || [];
      // GitHub names are case-insensitive: a checked name whose case changed (a rename) follows
      // the current spelling instead of showing up twice.
      const current = new Map(repos.map((r) => [r.toLowerCase(), r]));
      for (const c of [...checked]) {
        const now = current.get(c.toLowerCase());
        if (now && now !== c) { checked.delete(c); checked.add(now); }
      }
      updateCount();
      renderRepos();
    }

    async function loadOwners() {
      const my = ++seq;
      login = null;
      repos = [];
      ownerList.textContent = '';
      ownerSel.disabled = true;
      if (!tokenSel.value) { renderRepos(t('tasks.chooseSecretFirst')); return; }
      renderRepos(t('tasks.loading'));
      let res;
      try { res = await window.api.tasksGithubOwners(tokenSel.value, ws); } catch { res = { ok: false, error: 'network' }; }
      if (my !== seq) return;
      if (!res || !res.ok) { renderRepos(errorText((res && res.error) || 'network')); return; }
      login = res.login;
      // Suggestions: the account, its organizations, and owners of repos already checked.
      const owners = [...new Set([...res.owners, ...[...checked].map((r) => r.split('/')[0])])];
      for (const o of owners) {
        const opt = document.createElement('option');
        opt.value = o;
        if (o === login) opt.label = `${o} ${t('tasks.personal')}`;
        ownerList.appendChild(opt);
      }
      // Start on the owner of an already checked repo, else the account itself.
      const firstOwner = [...checked].map((r) => r.split('/')[0])[0];
      ownerSel.value = firstOwner || login;
      ownerSel.disabled = false;
      loadRepos();
    }

    tokenSel.addEventListener('change', loadOwners);
    ownerSel.addEventListener('change', loadRepos);
    ownerSel.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); loadRepos(); } });
    search.addEventListener('input', () => renderRepos(repoHint));

    const ownerRow = el('div', 'task-row');
    ownerRow.append(ownerSel, ownerList);
    // Issues and draft pull requests are listed too unless these are unchecked.
    const check = (key, name) => {
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = !current || current[key] !== false;
      const label = el('label', 'task-check');
      label.append(box, el('span', null, t(name)));
      return { box, label };
    };
    const issues = check('issues', 'tasks.githubIssues');
    const drafts = check('drafts', 'tasks.githubDrafts');
    modalBody.append(field(t('tasks.owner'), ownerRow), field(t('tasks.repos'), search), list, countEl, issues.label, drafts.label);
    updateCount();
    loadOwners();

    return () => {
      if (!checked.size) return { error: t('tasks.err.repos') };
      if (checked.size > view.REPOS_MAX) return { error: t('tasks.err.tooManyRepos').replace('{max}', String(view.REPOS_MAX)) };
      return { value: { tokenKey: tokenSel.value, repos: [...checked], issues: issues.box.checked, drafts: drafts.box.checked } };
    };
  }

  // GitLab: the host (gitlab.com, or a self-managed instance). A pasted URL leaves its host.
  function gitlabForm(current) {
    const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
    const host = document.createElement('input');
    host.type = 'text';
    host.spellcheck = false;
    host.placeholder = 'gitlab.com';
    host.value = current && current.host !== 'gitlab.com' ? current.host : '';
    const tidy = () => host.value.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/.*$/, '');
    host.addEventListener('change', () => { if (tidy()) host.value = tidy(); });
    // Merge requests already reviewed (waiting for their author) are left out when this is checked.
    const hide = document.createElement('input');
    hide.type = 'checkbox';
    hide.checked = !!current && current.hideReviewed === true;
    const hideLabel = el('label', 'task-check');
    hideLabel.append(hide, el('span', null, t('tasks.gitlabHideReviewed')));
    modalBody.append(field(t('tasks.gitlabHost'), host, t('tasks.gitlabHostHint')), hideLabel);
    return () => {
      const name = tidy();
      // Something typed that leaves no host (`https://`, `/gitlab`) is an error, not gitlab.com.
      if (host.value.trim() && !HOST_RE.test(name)) return { error: t('tasks.err.host') };
      return { value: { tokenKey: null, host: name, hideReviewed: hide.checked } };
    };
  }

  // Backlog: the space, then the projects whose issues are shown (issue #138; none checked = all).
  function backlogForm(current, tokenSel, ws) {
    const SPACE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
    const space = document.createElement('input');
    space.type = 'text';
    space.spellcheck = false;
    space.placeholder = 'example';
    space.value = current ? current.space : '';
    const domain = select([['com', 'backlog.com'], ['jp', 'backlog.jp']], current ? current.domain : 'com');
    const preview = el('span', 'task-hint');

    const checked = new Set(current && Array.isArray(current.projects) ? current.projects : []);
    let projects = [];
    let seq = 0;
    let listHint = null;
    let loadedFor = null; // "token\nspace\ndomain" the list (and the checks) belong to
    let failed = false;   // the lookup for it failed: asking again is not a repeat
    const search = document.createElement('input');
    search.type = 'text';
    search.spellcheck = false;
    search.placeholder = t('tasks.searchProjects');
    const list = el('div', 'task-repo-list');
    const countEl = el('span', 'task-hint');
    const updateCount = () => {
      countEl.textContent = checked.size ? t('tasks.checkedProjects').replace('{n}', String(checked.size)) : t('tasks.allProjects');
    };

    // Checked projects are always listed, also while the lookup is loading or failing and when
    // Backlog no longer returns one (archived, deleted) — shown by id then — so it can be unchecked.
    function renderProjects(hint = null) {
      listHint = hint;
      list.textContent = '';
      if (hint) list.appendChild(el('div', 'task-hint', hint));
      if (failed) { // shown with the error for as long as it is (also across a search)
        const retry = el('button', 'task-retry', t('tasks.retry'));
        retry.type = 'button';
        retry.addEventListener('click', loadProjects);
        list.appendChild(retry);
      }
      const known = new Set(projects.map((p) => p.id));
      const all = [...projects, ...[...checked].filter((id) => !known.has(id)).map((id) => ({ id, key: `#${id}`, name: '' }))];
      const shown = view.filterProjects(all, search.value, checked);
      if (!shown.length) { if (!hint) list.appendChild(el('div', 'task-hint', t('tasks.noProjects'))); return; }
      for (const p of shown) {
        const label = el('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = checked.has(p.id);
        box.addEventListener('change', () => { if (box.checked) checked.add(p.id); else checked.delete(p.id); updateCount(); });
        label.append(box, el('span', null, p.name ? `${p.key}  ${p.name}` : p.key));
        list.appendChild(label);
      }
    }

    // (Re)load the list for the key and space now in the form. The checks belong to a space (and
    // what a key can see): once either changes, they are dropped.
    async function loadProjects() {
      if (!list.isConnected) return; // the dialog was closed (a lookup still pending from typing): ask nothing
      const name = space.value.trim();
      const target = `${tokenSel.value}\n${name.toLowerCase()}\n${domain.value}`;
      if (target === loadedFor && !failed) return;
      if (loadedFor !== null && target !== loadedFor) { checked.clear(); updateCount(); }
      loadedFor = target;
      failed = false;
      const my = ++seq;
      projects = [];
      if (!tokenSel.value) { renderProjects(t('tasks.chooseSecretFirst')); return; }
      if (!SPACE_RE.test(name)) { renderProjects(t('tasks.enterSpaceFirst')); return; }
      renderProjects(t('tasks.loading'));
      let res;
      try { res = await window.api.tasksBacklogProjects({ tokenKey: tokenSel.value, space: name, domain: domain.value, workspace: ws }); } catch { res = { ok: false, error: 'network' }; }
      if (my !== seq) return;
      if (!res || !res.ok) {
        // A failed lookup can be tried again (the checks stay: it is still the same space).
        failed = true;
        renderProjects(errorText((res && res.error) || 'network'));
        return;
      }
      projects = res.projects || [];
      renderProjects();
    }

    const update = () => {
      // Pasting the space's URL fills both fields.
      const m = /([A-Za-z0-9][A-Za-z0-9-]*)\.backlog\.(com|jp)/i.exec(space.value);
      if (m) { space.value = m[1]; domain.value = m[2].toLowerCase(); }
      const name = space.value.trim();
      preview.textContent = name ? `https://${name}.backlog.${domain.value}/` : '';
    };
    // The list follows the space once typing pauses (not on every key), and at once on the rest.
    let typing = null;
    space.addEventListener('input', () => { update(); clearTimeout(typing); typing = setTimeout(loadProjects, 600); });
    space.addEventListener('change', () => { clearTimeout(typing); loadProjects(); });
    domain.addEventListener('change', () => { update(); loadProjects(); });
    tokenSel.addEventListener('change', loadProjects);
    search.addEventListener('input', () => renderProjects(listHint));
    update();
    const spaceRow = el('div', 'task-row');
    spaceRow.append(space, domain);
    // Watched issues are listed too (under their own heading) unless this is unchecked.
    const watching = document.createElement('input');
    watching.type = 'checkbox';
    watching.checked = !current || current.watching !== false;
    const watchLabel = el('label', 'task-check');
    watchLabel.append(watching, el('span', null, t('tasks.backlogWatching')));
    modalBody.append(field(t('tasks.space'), spaceRow), preview,
      field(t('tasks.backlogProjects'), search, t('tasks.backlogProjectsHint')), list, countEl, watchLabel);
    updateCount();
    loadProjects();

    return () => {
      clearTimeout(typing);
      const name = space.value.trim();
      if (!SPACE_RE.test(name)) return { error: t('tasks.err.space') };
      // Checks made for another space or key than the one now in the form don't apply to it.
      const stale = loadedFor !== `${tokenSel.value}\n${name.toLowerCase()}\n${domain.value}`;
      if (!stale && checked.size > view.BACKLOG_PROJECTS_MAX) return { error: t('tasks.err.tooManyProjects').replace('{max}', String(view.BACKLOG_PROJECTS_MAX)) };
      return { value: { tokenKey: null, space: name, domain: domain.value, projects: stale ? [] : [...checked], watching: watching.checked } };
    };
  }

  // Slack: the channels whose to-dos are shown (issue #136). None checked = every to-do.
  function slackForm(current, tokenSel, ws) {
    const checked = new Set(current && Array.isArray(current.channels) ? current.channels : []);
    let channels = [];
    let seq = 0;
    let listHint = null;
    const search = document.createElement('input');
    search.type = 'text';
    search.spellcheck = false;
    search.placeholder = t('tasks.searchChannels');
    const list = el('div', 'task-repo-list');
    const countEl = el('span', 'task-hint');
    const updateCount = () => {
      countEl.textContent = checked.size ? t('tasks.checkedChannels').replace('{n}', String(checked.size)) : t('tasks.allChannels');
    };

    // Checked channels are always listed, also while the lookup is loading or failing and when
    // Slack no longer returns one (left, archived) — shown by id then — so it can be unchecked.
    function renderChannels(hint = null) {
      listHint = hint;
      list.textContent = '';
      if (hint) list.appendChild(el('div', 'task-hint', hint));
      const known = new Set(channels.map((c) => c.id));
      const all = [...channels, ...[...checked].filter((id) => !known.has(id)).map((id) => ({ id, name: id, unknown: true }))];
      const shown = view.filterChannels(all, search.value, checked);
      if (!shown.length) { if (!hint) list.appendChild(el('div', 'task-hint', t('tasks.noChannels'))); return; }
      for (const c of shown) {
        const label = el('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = checked.has(c.id);
        box.addEventListener('change', () => { if (box.checked) checked.add(c.id); else checked.delete(c.id); updateCount(); });
        label.append(box, el('span', null, c.unknown ? c.name : `#${c.name}`));
        list.appendChild(label);
      }
    }

    async function loadChannels() {
      const my = ++seq;
      channels = [];
      if (!tokenSel.value) { renderChannels(t('tasks.chooseSecretFirst')); return; }
      renderChannels(t('tasks.loading'));
      let res;
      try { res = await window.api.tasksSlackChannels(tokenSel.value, ws); } catch { res = { ok: false, error: 'network' }; }
      if (my !== seq) return;
      if (!res || !res.ok) { renderChannels(errorText((res && res.error) || 'network')); return; }
      channels = res.channels || [];
      renderChannels(res.truncated ? t('tasks.channelsTruncated') : null);
    }

    // Another secret may be another Slack workspace: its channels are not these, and ids checked
    // here would hide every channel to-do there.
    tokenSel.addEventListener('change', () => { checked.clear(); updateCount(); loadChannels(); });
    search.addEventListener('input', () => renderChannels(listHint));
    modalBody.append(field(t('tasks.slackChannels'), search, t('tasks.slackChannelsHint')), list, countEl);
    updateCount();
    loadChannels();

    return () => {
      if (checked.size > view.SLACK_CHANNELS_MAX) return { error: t('tasks.err.tooManyChannels').replace('{max}', String(view.SLACK_CHANNELS_MAX)) };
      return { value: { tokenKey: null, channels: [...checked] } };
    };
  }

  const NEW_SPACE = 'new';
  let settingsSeq = 0; // only the latest open request builds the dialog
  // `target` (Backlog): the panel id of the space to edit, or NEW_SPACE to add one. From the menu
  // (no target) the dialog opens on the first space, or on a new one when there is none.
  // Nothing opens under a due reminder dialog: it would take the keyboard away from it.
  const dueOpen = () => !document.getElementById('taskReminderModal').classList.contains('hidden');
  async function openSettings(provider, target = null) {
    if (!config || !PROVIDERS.includes(provider) || dueOpen()) return;
    const my = ++settingsSeq;
    const ws = secretsWs();
    let res;
    try { res = await window.api.tasksGetConfig(); } catch { return; }
    if (my !== settingsSeq || !res || !sameSecretsWs(ws) || dueOpen()) return;
    if (closeDialog) closeDialog(); // one dialog at a time (its Escape handler goes with it)
    const cfg = res.config || emptyConfig();
    const keys = res.secretKeys || [];
    const spaces = Array.isArray(cfg.backlog) ? cfg.backlog : [];
    let current;
    if (provider === 'backlog') {
      const found = target && target !== NEW_SPACE ? spaces.find((b) => view.backlogPanelId(b) === target) : null;
      // The space asked for is gone (removed or renamed in another window): no dialog on some other
      // space — the panels catch up with the settings instead.
      if (target && target !== NEW_SPACE && !found) { applyConfig(cfg); refreshMissing(); return; }
      // Asked for a new space: a blank form even when the list has filled up meanwhile (saving
      // then says so) — never some existing space's form to overwrite.
      current = found || (target === NEW_SPACE ? null : spaces[0]) || null;
    } else {
      current = cfg[provider] || null;
    }
    const editing = provider === 'backlog' && current ? view.backlogPanelId(current) : null;

    modalTitle.textContent = t(`tasks.settingsTitle.${provider}`);
    modalBody.textContent = '';
    modalError.textContent = '';
    clearBtn.classList.toggle('hidden', !current);
    saveBtn.disabled = false;

    let focusFirst = null;
    // Backlog with spaces set up: which one this dialog edits, or a new one.
    if (provider === 'backlog' && spaces.length) {
      const options = spaces.map((b) => [view.backlogPanelId(b), `${b.space}.backlog.${b.domain}`]);
      if (spaces.length < view.BACKLOG_SPACES_MAX || !current) options.push([NEW_SPACE, t('tasks.addSpace')]);
      const which = select(options, editing || NEW_SPACE);
      // Close first: until the other space's form is up, Save / Remove must not act on this one.
      which.addEventListener('change', () => { const next = which.value; close(); openSettings('backlog', next); });
      modalBody.appendChild(field(t('tasks.whichSpace'), which));
      focusFirst = which;
    }
    const tokenSel = select([['', t('tasks.chooseSecret')], ...keys.map((k) => [k, k])], current ? current.tokenKey : '');
    modalBody.appendChild(field(t('tasks.token'), tokenSel, keys.length ? t(`tasks.tokenHint.${provider}`) : t('tasks.noSecrets')));
    const getValue = provider === 'github' ? githubForm(current, tokenSel, ws)
      : provider === 'gitlab' ? gitlabForm(current)
      : provider === 'backlog' ? backlogForm(current, tokenSel, ws)
        : slackForm(current, tokenSel, ws);

    const close = () => {
      modal.classList.add('hidden');
      modal.removeEventListener('keydown', onKey);
      modalBody.textContent = '';
      if (closeDialog === close) closeDialog = null;
    };
    const onKey = (event) => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
    closeDialog = close;

    const apply = async (value) => {
      saveBtn.disabled = true;
      let out;
      try { out = await window.api.tasksSetConfig({ provider, value, workspace: ws, target: editing }); } catch { out = { ok: false, error: 'network' }; }
      saveBtn.disabled = false;
      const open = closeDialog === close; // the dialog may have been closed while saving
      if (!out || !out.ok) { if (open) modalError.textContent = errorText((out && out.error) || 'network'); return; }
      if (open) close();
      // Saved: apply it even if the dialog was closed meanwhile (the workspace is still this one).
      if (!sameSecretsWs(ws)) return;
      if (value) writeHidden(false); // a panel just set up is shown
      applyConfig(out.config);
      // The saved panel starts over even with unchanged settings (its secret may have a new value).
      const savedId = !value ? null : provider === 'backlog' ? view.backlogPanelId(value) : provider;
      const saved = savedId ? panels.get(savedId) : null;
      if (saved) { saved.state = freshState(); render(saved); }
      layoutPanels();
      // That panel, and any other shown without a list yet.
      for (const p of panels.values()) if (p === saved || !p.state.items) refresh(p);
    };

    saveBtn.onclick = () => {
      if (!tokenSel.value) { modalError.textContent = t('tasks.err.token'); return; }
      const r = getValue();
      if (r.error) { modalError.textContent = r.error; return; }
      apply({ ...r.value, tokenKey: tokenSel.value });
    };
    clearBtn.onclick = () => {
      if (!confirm(t(`tasks.confirmClear.${provider}`))) return;
      apply(null);
    };
    cancelBtn.onclick = close;
    modal.addEventListener('keydown', onKey);
    modal.classList.remove('hidden');
    (focusFirst || tokenSel).focus();
  }

  // --- Reminders ---

  // Set, change or remove a task's reminder, in the settings dialog's box: quick choices, or a
  // date and time of one's own.
  function openReminder(p, item) {
    // The rows of a workspace being switched away from: nothing to set there now.
    if (!config || !panelsWs || !sameSecretsWs(panelsWs) || dueOpen()) return;
    if (closeDialog) closeDialog();
    const ws = panelsWs;
    const current = reminders.get(reminderKey(p.id, item.id));
    modalTitle.textContent = t('tasks.reminder.title');
    modalBody.textContent = '';
    modalError.textContent = '';
    clearBtn.classList.toggle('hidden', !current);
    saveBtn.disabled = false;
    const what = el('div', 'task-reminder-what', [item.ref, item.title || t('tasks.untitled')].filter(Boolean).join(' '));
    const input = document.createElement('input');
    input.type = 'datetime-local';
    input.className = 'task-reminder-input';
    input.value = remindLib.toLocalInput(current ? current.at : remindLib.presets(new Date())[0].at);
    const quick = el('div', 'task-reminder-presets');
    for (const pr of remindLib.presets(new Date())) {
      const b = el('button', 'task-reminder-preset', t(`tasks.reminder.preset.${pr.key}`));
      b.type = 'button';
      b.title = new Date(pr.at).toLocaleString();
      // Worked out on the click: the dialog may have been open a while ("today 17:00" may be gone).
      b.addEventListener('click', () => {
        const now = remindLib.presets(new Date()).find((x) => x.key === pr.key);
        if (!now) { modalError.textContent = t('tasks.reminder.badTime'); return; }
        input.value = remindLib.toLocalInput(now.at);
        save(now.at);
      });
      quick.appendChild(b);
    }
    modalBody.append(what, quick, field(t('tasks.reminder.when'), input));

    const close = () => {
      modal.classList.add('hidden');
      modal.removeEventListener('keydown', onKey);
      modalBody.textContent = '';
      if (closeDialog === close) closeDialog = null;
    };
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); close(); }
      else if (event.key === 'Enter' && event.target === input) { event.preventDefault(); saveBtn.click(); }
    };
    closeDialog = close;
    let busy = false; // one change at a time (Save, a quick choice and Remove all save)
    const save = async (at) => {
      if (busy) return;
      busy = true;
      saveBtn.disabled = true;
      let out;
      try {
        out = await window.api.tasksSetReminder({ workspace: ws, panel: p.id, panelTitle: p.title, id: item.id, title: [item.ref, item.title].filter(Boolean).join(' '), url: item.url, at, expectRid: current ? current.rid : null });
      } catch { out = { ok: false, error: 'network' }; }
      busy = false;
      saveBtn.disabled = false;
      const open = closeDialog === close;
      if (!out || !out.ok) { if (open) modalError.textContent = errorText((out && out.error) || 'network'); return; }
      // Changed in another view since this opened: nothing saved, say so.
      if (out.stale) { if (open) modalError.textContent = t('tasks.reminder.stale'); loadReminders(); return; }
      if (open) close();
      // The panels follow through tasks:remindersChanged.
    };
    saveBtn.onclick = () => {
      const at = remindLib.fromLocalInput(input.value);
      if (at == null) { modalError.textContent = t('tasks.reminder.badTime'); return; }
      save(at);
    };
    clearBtn.onclick = () => save(null);
    cancelBtn.onclick = close;
    modal.addEventListener('keydown', onKey);
    modal.classList.remove('hidden');
    input.focus();
  }

  // The reminders that came due (main raised the window and keeps it on top until this closes).
  const dueModal = document.getElementById('taskReminderModal');
  const dueTitle = document.getElementById('taskReminderTitle');
  const dueList = document.getElementById('taskReminderList');
  const dueClose = document.getElementById('taskReminderClose');
  let dueRows = new Map(); // row element -> the reminder it shows
  // `rearm`: closed by a workspace change, not by the user — what it still showed alerts again
  // (true: every row; a list: those alertKeys).
  function closeDue(rearm = false) {
    if (dueModal.classList.contains('hidden')) return;
    const left = rearm === true ? [...dueRows.values()].map((r) => remindLib.alertKey(r)) : Array.isArray(rearm) ? rearm : [];
    dueModal.classList.add('hidden');
    dueList.textContent = '';
    dueRows = new Map();
    window.api.tasksReminderAck(left);
  }
  // A row dealt with (here or in another view) goes; the last one closes the dialog.
  // `hadFocus`: the row held the keyboard focus (before its buttons were disabled, say).
  function dropDueRow(rowEl, hadFocus = rowEl.contains(document.activeElement)) {
    rowEl.remove();
    dueRows.delete(rowEl);
    if (!dueRows.size) { closeDue(); return; }
    // Keep the keyboard in the dialog (Escape, Tab stay on it).
    if (hadFocus) (dueList.querySelector('button:not(:disabled)') || dueClose).focus();
  }
  // Close = everything still shown comes back in 10 minutes: none is left due and unseen (its task
  // may have left the list, with no ⏰ to reach it by).
  // Each row goes once its snooze is saved; one that could not be saved stays, saying so (as do
  // rows added meanwhile), and the dialog closes with its last row.
  async function snoozeAllDue() {
    const ws = panelsWs;
    const at = Date.now() + 10 * 60 * 1000;
    const shown = [...dueRows];
    dueClose.disabled = true;
    const results = await Promise.all(shown.map(([, r]) => window.api.tasksSetReminder({ workspace: ws, panel: r.panel, panelTitle: r.panelTitle, id: r.id, title: r.title, url: r.url, at, expectRid: r.rid })
      .catch(() => null)));
    dueClose.disabled = false;
    shown.forEach(([rowEl], i) => {
      if (!dueRows.has(rowEl)) return;
      const out = results[i];
      if (out && out.ok) dropDueRow(rowEl);
      else rowEl.querySelector('.task-reminder-error').textContent = errorText((out && out.error) || 'network');
    });
    if (!dueModal.classList.contains('hidden') && !dueModal.contains(document.activeElement)) (dueList.querySelector('button:not(:disabled)') || dueClose).focus();
  }
  // After the reminders changed: rows whose reminder was removed or rescheduled elsewhere go.
  function pruneDue() {
    for (const [rowEl, r] of [...dueRows]) {
      const now = reminders.get(reminderKey(r.panel, r.id));
      if (!now || now.rid !== r.rid) dropDueRow(rowEl);
    }
  }
  // `list`: what is newly due — added to the dialog when it is already open.
  function showDue(list) {
    const ws = panelsWs;
    if (!config || !ws || !sameSecretsWs(ws) || !Array.isArray(list) || !list.length) return;
    dueTitle.textContent = t('tasks.reminder.dueTitle');
    const wasOpen = !dueModal.classList.contains('hidden');
    if (!wasOpen) { dueList.textContent = ''; dueRows = new Map(); }
    for (const [rowEl, shown] of [...dueRows]) {
      if (list.some((r) => r.panel === shown.panel && r.id === shown.id)) { rowEl.remove(); dueRows.delete(rowEl); }
    }
    for (const r of list) {
      const rowEl = el('div', 'task-reminder-row');
      const text = el('div', 'task-reminder-text');
      const meta = el('div', 'task-reminder-meta', `${r.panelTitle ? `${r.panelTitle} · ` : ''}⏰ ${new Date(r.at).toLocaleString()}`);
      const err = el('div', 'task-reminder-error secret-error');
      text.append(el('div', 'task-reminder-name', r.title || r.url || t('tasks.untitled')), meta, err);
      const btns = el('div', 'task-reminder-btns');
      // Only the reminder shown, in the workspace it belongs to; the row goes once that is saved.
      const act = async (at) => {
        const hadFocus = rowEl.contains(document.activeElement);
        for (const b of btns.querySelectorAll('button')) b.disabled = true;
        let out;
        try { out = await window.api.tasksSetReminder({ workspace: ws, panel: r.panel, panelTitle: r.panelTitle, id: r.id, title: r.title, url: r.url, at, expectRid: r.rid }); } catch { out = { ok: false, error: 'network' }; }
        // The row may be gone meanwhile (the dialog rebuilt): the result still counts.
        if (out && out.ok) { if (dueRows.has(rowEl)) dropDueRow(rowEl, hadFocus); return out; }
        if (!dueRows.has(rowEl)) return null;
        for (const b of btns.querySelectorAll('button')) b.disabled = b.dataset.needsUrl === '1' && !r.url;
        if (hadFocus) (btns.querySelector('button:not(:disabled)') || dueClose).focus();
        err.textContent = errorText((out && out.error) || 'network');
        return null;
      };
      const button = (label, cls, fn) => { const b = el('button', cls, label); b.type = 'button'; b.addEventListener('click', fn); btns.appendChild(b); return b; };
      const openBtn = button(t('tasks.reminder.open'), '', async () => {
        // Opened once the reminder is cleared — not for one rescheduled or removed elsewhere.
        const out = await act(null);
        if (out && !out.stale) window.api.openExternal(r.url);
      });
      openBtn.dataset.needsUrl = '1';
      openBtn.disabled = !r.url;
      button(t('tasks.reminder.snooze10'), '', () => act(Date.now() + 10 * 60 * 1000));
      button(t('tasks.reminder.snooze60'), '', () => act(Date.now() + 60 * 60 * 1000));
      button(t('tasks.reminder.done'), 'primary', () => act(null));
      rowEl.append(text, btns);
      dueRows.set(rowEl, r);
      dueList.appendChild(rowEl);
    }
    dueModal.classList.remove('hidden');
    // Focus only a dialog just opened: one already open keeps it where the user had it.
    const first = !wasOpen || !dueModal.contains(document.activeElement) ? dueList.querySelector('button:not(:disabled)') : null;
    if (first) first.focus();
    // Shown: main brings the window to the front and keeps it there until this closes.
    window.api.tasksReminderShown(list.map((r) => remindLib.alertKey(r)));
  }
  // While it is up, the keyboard stays in it (another dialog opening behind it can't take it).
  document.addEventListener('focusin', (event) => {
    if (dueModal.classList.contains('hidden') || dueModal.contains(event.target)) return;
    (dueList.querySelector('button:not(:disabled)') || dueClose).focus();
  }, true);
  dueClose.addEventListener('click', snoozeAllDue);
  // On the document: a click on its text or backdrop leaves the focus on no button at all.
  document.addEventListener('keydown', (event) => {
    if (dueModal.classList.contains('hidden')) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!dueClose.disabled) snoozeAllDue(); return; }
    // Tab stays among the dialog's buttons while it is up.
    if (event.key !== 'Tab') return;
    const btns = [...dueModal.querySelectorAll('button:not(:disabled)')];
    if (!btns.length) return;
    const i = btns.indexOf(document.activeElement);
    const next = event.shiftKey ? (i <= 0 ? btns.length - 1 : i - 1) : (i < 0 || i === btns.length - 1 ? 0 : i + 1);
    event.preventDefault();
    btns[next].focus();
  }, true);

  function init() {
    window.api.onTasksRemindersChanged(() => loadReminders());
    window.api.onTasksReminderDue((list) => showDue(list));
    // A reminder's time passing turns its ⏰ to "due" without a list refresh.
    setInterval(() => { if (reminders.size) for (const p of panels.values()) render(p); }, 60 * 1000);
    window.api.onMenuToggleTaskPanels(toggleVisible);
    window.api.onMenuTaskSettings((provider) => openSettings(provider));
    // Re-fit on any change of the editor row's width: window resize, or the tree divider drag.
    let fitQueued = false;
    new ResizeObserver(() => {
      if (fitQueued) return;
      fitQueued = true;
      requestAnimationFrame(() => { fitQueued = false; layoutPanels(); });
    }).observe(row);
    window.api.onLangChanged(() => { for (const p of panels.values()) render(p); }); // runs after renderer's handler switched currentLang
    // Also while hidden (another tab of the window is in front, or the window is minimized): the
    // tab shows when one of its tasks is new or updated.
    setInterval(() => refreshAll(), REFRESH_MS);
    // Back from minimized: catch up if the last refresh is stale.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      const stale = shownPanels().some((p) => !p.state.at || Date.now() - p.state.at.getTime() >= REFRESH_MS);
      if (stale) refreshAll();
    });
  }

  init();
  window.taskPanels = { applyWorkspace, openSettings, refresh: refreshAll };
})();
