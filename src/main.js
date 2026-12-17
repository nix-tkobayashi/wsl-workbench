const { app, BrowserWindow, WebContentsView, ipcMain, dialog, shell, Menu, clipboard, nativeImage, safeStorage, Notification, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const pty = require('node-pty');
const i18n = require('./i18n');
const { imageMimeForPath, looksBinary } = require('./file-types');
const { normalizeVersion, isNewer } = require('./version');

const RELEASES_API = 'https://api.github.com/repos/nix-tkobayashi/wsl-workbench/releases/latest';
const RELEASES_PAGE = 'https://github.com/nix-tkobayashi/wsl-workbench/releases/latest';
const REPO_URL = 'https://github.com/nix-tkobayashi/wsl-workbench';

const DEFAULT_DISTRO = process.env.WSLWB_DISTRO || 'Ubuntu';
// WSLg with systemd sets XDG_RUNTIME_DIR to /run/user/<uid> but leaves the Wayland socket under
// /mnt/wslg/runtime-dir, so wl-copy/wl-paste (hence Claude Code's clipboard image paste) can't find
// it. When the default socket is missing but WSLg's exists, point WAYLAND_DISPLAY at the real one.
// Shared by the terminal's login shell (so CLIs inside inherit it) and the image-bridge command.
const WSLG_WAYLAND_FIX =
  'if [ -S /mnt/wslg/runtime-dir/wayland-0 ] && [ ! -S "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/wayland-0" ]; ' +
  'then export WAYLAND_DISPLAY=/mnt/wslg/runtime-dir/wayland-0; fi';
// Every prompt reports the shell's cwd via OSC 7, so the renderer can start splits/new tabs in the
// directory the user is actually in. Literal % in $PWD is sent as %25 so the renderer's
// percent-decode is lossless; a $PWD containing control characters is not reported at all (a BEL/ESC
// in the path would terminate the OSC early or inject an escape sequence — such a cwd just keeps the
// previous tracked value). A PROMPT_COMMAND inherited from the login profile is kept by appending
// it. A user bashrc that later overwrites PROMPT_COMMAND just disables the tracking — splits then
// fall back to the workspace root, the pre-tracking behavior.
const CWD_PROMPT_EXPORT =
  'export PROMPT_COMMAND=\'case "$PWD" in *[[:cntrl:]]*) ;; *) printf "\\033]7;file://%s\\007" "${PWD//%/%25}";; esac\'"${PROMPT_COMMAND:+; $PROMPT_COMMAND}"';
const DEFAULT_WSL_PATH = process.env.WSLWB_PATH || `/home/${os.userInfo().username}/projects`;
const DEFAULT_WSL_HOME_PATH = process.env.WSLWB_HOME_PATH || `/home/${os.userInfo().username}`;
const WSL_FS_TIMEOUT_MS = Math.max(1000, Number(process.env.WSLWB_FS_TIMEOUT_MS) || 5000);

const { WORKSPACE_EXT } = require('./workspace-args'); // single source for the extension + argv parsing
const { shellCdCommand } = require('./terminal-actions'); // inherited-cwd `cd` for terminal:start
const { findRemoteTerminal, remoteTerminalArgs } = require('./remote-terminal');
const { workspaceLabel } = require('./recent-filter');
const { remoteHostOf, isRemoteDistro, remoteDistro, parseRemoteSpec, agentSshArgs, RemoteAgentPool } = require('./remote-workspace');
const remoteFs = require('./remote-fs');
const { tabTitleForWorkspace, classifyTabDrop, nextActiveTab, shellWindowTitle } = require('./tab-shell');

// --- Tabbed windows: every BrowserWindow is a thin shell (its own webContents renders only the
// tab strip + window controls), and each open workspace is a WebContentsView child. A view keeps
// the same webContents for its whole life, so dragging a tab to another window (or tearing it off
// into a new one) re-parents the view without reloading — terminals (ptys), the editor, and all
// renderer state survive the move. ---
const TABSTRIP_H = 34; // must match the strip height in tabstrip.html
const windowState = new Map(); // BrowserWindow id -> { tabs: [view webContents id...], activeId }
const viewState = new Map();   // view webContents id -> { view, workspace, terminals, showLanding, winId }
// Most-recently-focused window ids, front first. Electron exposes no z-order, so this stands in
// for it when a tab drop lands where two windows' strips overlap (classifyTabDrop picks the first
// hit, which must be the front-most strip).
const windowFocusOrder = [];

// --- Language / settings persistence ---
let currentLang = 'en';

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}
function readSettings() {
  try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')); } catch { return {}; }
}
function writeSettings(patch) {
  try {
    const next = { ...readSettings(), ...patch };
    // Atomic write (temp file + rename): session saves hit this frequently, and a crash mid-write
    // must not leave settings.json truncated — readSettings() would silently reset to {} and the
    // next write would permanently drop everything else (language, recents, sessions).
    const target = settingsPath();
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    return true;
  } catch (error) {
    console.error('Failed to write settings:', error);
    return false;
  }
}
function initLanguage() {
  const saved = readSettings().lang;
  if (saved) { currentLang = i18n.normalizeLang(saved); return; }
  // First run: follow the OS/Electron locale, default to English.
  currentLang = String(app.getLocale() || '').toLowerCase().startsWith('ja') ? 'ja' : 'en';
}
function setLanguage(lang) {
  const next = i18n.normalizeLang(lang);
  if (next === currentLang) return;
  currentLang = next;
  writeSettings({ lang: currentLang });
  buildAppMenu();
  // Workspace views localize their whole UI; shells re-localize tab titles via tabs:state.
  for (const state of viewState.values()) {
    if (!state.view.webContents.isDestroyed()) state.view.webContents.send('lang:changed', currentLang);
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) { win.webContents.send('lang:changed', currentLang); pushTabsState(win); }
  }
}
const tr = (key) => i18n.t(currentLang, key);

function defaultWorkspace() {
  return { distro: DEFAULT_DISTRO, wslPath: DEFAULT_WSL_PATH };
}

// findWorkspaceArg comes from workspace-args.js too (unit-tested; it also parses the argv the
// 'second-instance' event forwards, which carries Chromium switches).
const { findWorkspaceArg } = require('./workspace-args');
const { initialWindowState } = require('./startup-workspace');
const { withTimeout } = require('./async-timeout');

function readWorkspaceFile(filePath, fallback = defaultWorkspace()) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const data = JSON.parse(raw);
  return normalizeWorkspace(data, fallback);
}

function normalizeWorkspace(next = {}, fallback = defaultWorkspace()) {
  return {
    distro: next.distro || fallback.distro || DEFAULT_DISTRO,
    wslPath: next.wslPath || fallback.wslPath || DEFAULT_WSL_PATH
  };
}

// --- Remote (ssh) workspaces: distro `ssh:<host>` (see remote-workspace.js). ssh runs inside a
// local distro — settings `remoteSshDistro`, else the default — so its ~/.ssh/config applies. ---
function remoteSshDistro() {
  const d = readSettings().remoteSshDistro;
  return typeof d === 'string' && d && !isRemoteDistro(d) ? d : DEFAULT_DISTRO;
}
// Each connection first waits for the startup restore of local secret copies: an ssh ProxyCommand
// may read one (e.g. AWS credentials for an SSM session). Bounded: every copy write has runWsl's
// own timeout, so the restore always settles.
const remoteAgents = new RemoteAgentPool((host) =>
  require('child_process').spawn('wsl.exe', agentSshArgs(remoteSshDistro(), host), { windowsHide: true }),
{ beforeStart: () => localSecretsReady });
// The agent for a remote workspace's distro, or null for a local one. A malformed `ssh:` distro is
// refused rather than treated as a (nonexistent) local distro.
function remoteAgentFor(distro) {
  if (!isRemoteDistro(distro)) return null;
  const host = remoteHostOf(distro);
  if (!host) throw new Error(`Invalid remote workspace: ${distro}`);
  return remoteAgents.get(host);
}
// The local distro whose Windows paths a dialog should start in (a remote workspace has none).
function localDistroOf(distro) { return isRemoteDistro(distro) ? DEFAULT_DISTRO : distro; }

// Per-view state for an IPC sender (a workspace view's webContents). `win` is the view's CURRENT
// owner window — resolved through our own registry, not BrowserWindow.fromWebContents, because a
// tear-off re-parents the view and the registry is what tracks that.
function getStateForWebContents(webContents) {
  const state = viewState.get(webContents.id);
  if (!state) throw new Error('View state not found.');
  const win = state.winId != null ? BrowserWindow.fromId(state.winId) : null;
  if (!win || win.isDestroyed()) throw new Error('Window not found.');
  return { win, state };
}

// The window an IPC sender belongs to: a shell strip sends from the window's own webContents,
// a workspace view resolves through the registry.
function windowForSender(sender) {
  const state = viewState.get(sender.id);
  if (state) return state.winId != null ? BrowserWindow.fromId(state.winId) : null;
  return BrowserWindow.fromWebContents(sender);
}

// The focused window plus its ACTIVE TAB's view state (menu actions target the visible workspace).
function getFocusedWindowAndState() {
  const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  if (!win) return { win: null, state: null };
  const ws = windowState.get(win.id);
  return { win, state: (ws && viewState.get(ws.activeId)) || null };
}

// Forward a menu action to the focused window's ACTIVE workspace view (the shell webContents
// only renders the tab strip and knows nothing about trees or terminals).
function sendToFocusedWindow(channel) {
  const { state } = getFocusedWindowAndState();
  if (state && !state.view.webContents.isDestroyed()) state.view.webContents.send(channel);
}

function getDefaultOpenWorkspacePath(distro = DEFAULT_DISTRO) {
  // Prefer the WSL user home in the Windows directory picker.
  // Example: \\wsl.localhost\Ubuntu\home\skype
  return wslPathToWindowsFsPath(distro, DEFAULT_WSL_HOME_PATH);
}

// Track opened workspaces in settings: `recentWorkspaces` feeds the landing screen's quick-open
// list, `lastWorkspace` lets the next launch restore where the user left off.
const RECENT_WORKSPACES_MAX = 100; // the landing list is filterable, so a long history stays usable
function rememberWorkspace(ws) {
  const workspace = normalizeWorkspace(ws);
  const key = `${workspace.distro}:${workspace.wslPath}`;
  const prev = readSettings().recentWorkspaces;
  const list = Array.isArray(prev) ? prev : [];
  const next = [workspace, ...list.filter((e) => e && `${e.distro}:${e.wslPath}` !== key)].slice(0, RECENT_WORKSPACES_MAX);
  writeSettings({ recentWorkspaces: next, lastWorkspace: workspace });
}

function setCurrentWorkspaceForView(state, next) {
  if (!state) return;
  state.workspace = normalizeWorkspace(next, state.workspace);
  state.showLanding = false;
  // NOT remembered here: the renderer may still reject this switch (dirty-tab discard prompt).
  // rememberWorkspace() runs on terminal:start, which only fires once a workspace is really applied.
  const wc = state.view.webContents;
  if (!wc.isDestroyed()) wc.send('workspace:changed', { ...state.workspace });
  const win = state.winId != null ? BrowserWindow.fromId(state.winId) : null;
  if (win) pushTabsState(win); // the tab label follows the workspace
}

const { wslPathToWindowsFsPath, parseSelectedPath, isNtfsAdsPath, isHiddenTreeName } = require('./wsl-paths');
const { copyFileContentsSync } = require('./fs-copy');


function safeStat(fullPath) {
  try { return fs.statSync(fullPath); } catch { return null; }
}

const SKIP_EXTERNAL_NAMES = new Set([
  'NTUSER.DAT',
  'ntuser.dat',
  'ntuser.ini',
  'UsrClass.dat',
  'pagefile.sys',
  'hiberfil.sys',
  'swapfile.sys'
]);

function shouldSkipExternalPath(source) {
  const base = path.basename(source);
  if (SKIP_EXTERNAL_NAMES.has(base)) return true;
  if (/^ntuser\.dat/i.test(base)) return true;
  if (/^UsrClass\.dat/i.test(base)) return true;
  return false;
}

function copyRecursiveSafeSync(source, destination, result) {
  if (shouldSkipExternalPath(source)) {
    result.skipped.push({ source, reason: 'system profile file' });
    return;
  }

  let stat;
  try {
    stat = fs.statSync(source);
  } catch (error) {
    result.skipped.push({ source, reason: error.code || error.message });
    return;
  }

  if (safeStat(destination)) {
    result.skipped.push({ source, reason: 'destination exists' });
    return;
  }

  if (stat.isDirectory()) {
    try {
      fs.mkdirSync(destination, { recursive: false });
    } catch (error) {
      result.skipped.push({ source, reason: error.code || error.message });
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(source, { withFileTypes: true });
    } catch (error) {
      result.skipped.push({ source, reason: error.code || error.message });
      return;
    }

    for (const entry of entries) {
      const childSource = path.join(source, entry.name);
      const childDestination = path.join(destination, entry.name);
      copyRecursiveSafeSync(childSource, childDestination, result);
    }
    result.copied.push(destination);
    return;
  }

  if (stat.isFile()) {
    try {
      // Not fs.copyFileSync: that maps to Win32 CopyFile, which drags NTFS alternate data streams
      // along, and WSL's 9P server materializes them as literal `name:stream` junk files on ext4
      // (Zone.Identifier on downloaded files, #47). Copy only the default stream instead.
      copyFileContentsSync(source, destination);
      result.copied.push(destination);
    } catch (error) {
      result.skipped.push({ source, reason: error.code || error.message });
    }
    return;
  }

  result.skipped.push({ source, reason: 'not a regular file or directory' });
}

// Entries the tree never shows: Git internals, plus the `name:Zone.Identifier` files Windows
// Explorer leaves in a WSL directory when it copies a downloaded file's Mark-of-the-Web stream
// onto ext4 (#57). They carry no content, cannot be created by this app (it strips ADS while
// copying, #47) and their name renders as garbled next to the real file. Also applied to the
// change signature below, so a stray one appearing does not trigger a tree refresh either.
// Only regular files are hidden: such a name on a directory is a real one the user made, since
// the stream residue is always a plain file.
function isHiddenTreeEntry(entry) {
  return isHiddenTreeName(entry.name, entry.isFile());
}

async function readDirTree({ distro = DEFAULT_DISTRO, wslPath = DEFAULT_WSL_PATH }) {
  const fullPath = wslPathToWindowsFsPath(distro, wslPath);
  let stat;
  try {
    stat = await withTimeout(
      fs.promises.stat(fullPath),
      WSL_FS_TIMEOUT_MS,
      `WSL path did not respond within ${WSL_FS_TIMEOUT_MS}ms: ${fullPath}`
    );
  } catch (error) {
    if (error && error.code === 'ETIMEDOUT') throw error;
    stat = null;
  }
  if (!stat) throw new Error(`Path not found: ${fullPath}`);
  const dirEntries = await withTimeout(
    fs.promises.readdir(fullPath, { withFileTypes: true }),
    WSL_FS_TIMEOUT_MS,
    `WSL directory did not respond within ${WSL_FS_TIMEOUT_MS}ms: ${fullPath}`
  );
  const entries = dirEntries
    .filter((entry) => !isHiddenTreeEntry(entry))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map((entry) => {
      const childWslPath = path.posix.join(wslPath, entry.name);
      return {
        name: entry.name,
        path: childWslPath,
        type: entry.isDirectory() ? 'directory' : 'file',
        hasChildren: entry.isDirectory()
      };
    });
  return { name: path.posix.basename(wslPath) || '/', path: wslPath, type: 'directory', children: entries };
}

// Security hardening shared by the shell and every workspace view: never let content (e.g. a link
// in the Markdown preview) open an Electron window or navigate away from our page. http(s) targets
// are handed to the OS browser; everything else is denied. This also backstops any click path
// (middle-click, window.open) that the renderer's own link handler doesn't intercept.
function hardenWebContents(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
}

// A shell window: frameless, its own webContents renders only the tab strip (drag region, tabs,
// window controls). Workspace views are attached below the strip by addTab().
function createShellWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 880,
    minHeight: 560,
    frame: false,
    autoHideMenuBar: true, // the real menu is kept for accelerators; the strip has no menu row
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  windowState.set(win.id, { tabs: [], activeId: null });
  windowFocusOrder.unshift(win.id); // a new window opens in front

  win.on('focus', () => {
    const i = windowFocusOrder.indexOf(win.id);
    if (i > 0) { windowFocusOrder.splice(i, 1); windowFocusOrder.unshift(win.id); }
  });

  win.on('closed', () => {
    // Destroy every view still parented here (a re-parented view has already changed winId).
    for (const [id, state] of viewState) {
      if (state.winId === win.id) destroyView(id);
    }
    windowState.delete(win.id);
    const i = windowFocusOrder.indexOf(win.id);
    if (i >= 0) windowFocusOrder.splice(i, 1);
  });

  const relayout = () => layoutViews(win);
  win.on('resize', relayout);
  win.on('maximize', () => { relayout(); sendMaximized(win); });
  win.on('unmaximize', () => { relayout(); sendMaximized(win); });

  hardenWebContents(win.webContents);
  win.loadFile(path.join(__dirname, 'tabstrip.html'));
  return win;
}

// Keep the strip's custom maximize/restore button glyph in sync with the actual window state.
function sendMaximized(win) {
  if (!win.isDestroyed()) win.webContents.send('window:maximized', win.isMaximized());
}

// A workspace view: the full existing single-page app (tree/editor/terminals) in a
// WebContentsView. Its webContents is the stable identity every per-workspace IPC keys on.
function createWorkspaceView(initialWorkspace = defaultWorkspace(), { showLanding = false } = {}) {
  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      plugins: true // Chromium's built-in PDF viewer (used by the editor's PDF preview iframe)
    }
  });
  const wc = view.webContents;
  viewState.set(wc.id, {
    view,
    workspace: normalizeWorkspace(initialWorkspace),
    terminals: new Map(), // terminal id -> pty (multiple terminal tabs per workspace)
    showLanding,
    winId: null
  });
  hardenWebContents(wc);
  // A reload drops any due reminder dialog it showed (and its registration for new ones).
  wc.on('did-navigate', () => {
    const state = viewState.get(wc.id);
    if (state) state.remindersWs = null;
    dropReminderPin(wc.id, true);
  });
  // Views created after the startup update check completed still get the notification (the
  // pre-load webContents.send from checkForUpdatesInBackground is lost if the page isn't ready).
  wc.on('did-finish-load', () => {
    if (startupUpdate && !wc.isDestroyed()) wc.send('update:available', { version: startupUpdate.version });
  });
  wc.loadFile(path.join(__dirname, 'index.html'));
  return view;
}

function destroyView(id) {
  const state = viewState.get(id);
  if (!state) return;
  for (const ptyProc of state.terminals.values()) {
    try { ptyProc.kill(); } catch {}
  }
  viewState.delete(id);
  try { state.view.webContents.close(); } catch {}
}

// Every view of a window shares the same bounds (the area under the strip); only the active one
// is visible. Sized on every window resize and on attach.
function layoutViews(win) {
  const ws = windowState.get(win.id);
  if (!ws || win.isDestroyed()) return;
  const [width, height] = win.getContentSize();
  const bounds = { x: 0, y: TABSTRIP_H, width, height: Math.max(0, height - TABSTRIP_H) };
  for (const id of ws.tabs) {
    const state = viewState.get(id);
    if (state) state.view.setBounds(bounds);
  }
}

// Push the full strip model to a shell (tabs, active tab) and the window title (Alt+Tab).
// One source of truth: main.
function pushTabsState(win) {
  const ws = windowState.get(win.id);
  if (!ws || win.isDestroyed()) return;
  syncReminderPins(); // a tab showing a due dialog may have moved to another window, or closed
  const tabs = ws.tabs.map((id) => {
    const state = viewState.get(id);
    const landing = !!(state && state.showLanding);
    return {
      id,
      title: tabTitleForWorkspace(
        { wslPath: state ? state.workspace.wslPath : '', showLanding: landing },
        tr('tabs.newTab')
      ),
      // Hover tooltip: the untruncated identity of the tab (full workspace path; ellipsized
      // labels and same-named leaf directories are both disambiguated by it).
      tooltip: landing || !state ? tr('tabs.newTab') : workspaceLabel(state.workspace),
      // New or updated tasks in the view's task panels (tasks:unread); none on the landing screen.
      unread: landing || !state ? 0 : state.taskUnread || 0
    };
  });
  const active = tabs.find((tab) => tab.id === ws.activeId);
  win.webContents.send('tabs:state', {
    tabs,
    activeId: ws.activeId,
    lang: currentLang,
    title: shellWindowTitle({ activeTitle: active ? active.title : '' })
  });
}

function addTab(win, viewId, { activate = true } = {}) {
  const ws = windowState.get(win.id);
  const state = viewState.get(viewId);
  if (!ws || !state || win.isDestroyed()) return;
  ws.tabs.push(viewId);
  state.winId = win.id;
  win.contentView.addChildView(state.view);
  layoutViews(win);
  if (activate || ws.tabs.length === 1) activateTab(win, viewId);
  else { state.view.setVisible(false); pushTabsState(win); }
}

function activateTab(win, viewId) {
  const ws = windowState.get(win.id);
  if (!ws || !ws.tabs.includes(viewId)) return;
  ws.activeId = viewId;
  for (const id of ws.tabs) {
    const state = viewState.get(id);
    if (state) state.view.setVisible(id === viewId);
  }
  const active = viewState.get(viewId);
  if (active && !active.view.webContents.isDestroyed()) active.view.webContents.focus();
  pushTabsState(win);
}

// Remove a tab from its window: destroy=true closes the workspace (tab ×, Ctrl+W), destroy=false
// keeps the view alive for re-parenting (tear-off / merge). Closing the last tab closes the window.
function removeTab(win, viewId, { destroy = true } = {}) {
  const ws = windowState.get(win.id);
  const state = viewState.get(viewId);
  if (!ws || !ws.tabs.includes(viewId)) return;
  const nextId = nextActiveTab(ws.tabs, viewId, ws.activeId);
  ws.tabs = ws.tabs.filter((id) => id !== viewId);
  if (state) {
    try { win.contentView.removeChildView(state.view); } catch {}
    state.winId = null;
  }
  if (destroy) destroyView(viewId);
  if (!ws.tabs.length) { win.close(); return; }
  if (nextId != null && nextId !== ws.activeId) activateTab(win, nextId);
  else pushTabsState(win);
}

// Public window factory (same signature as before the tab refactor): a shell with one workspace tab.
function createWindow(initialWorkspace = defaultWorkspace(), { showLanding = false } = {}) {
  const win = createShellWindow();
  const view = createWorkspaceView(initialWorkspace, { showLanding });
  addTab(win, view.webContents.id, { activate: true });
  buildAppMenu();
  return win;
}

async function openWorkspaceDialog(win, state) {
  if (!win || !state) return;
  const result = await dialog.showOpenDialog(win, {
    title: tr('dialog.openWorkspace'),
    defaultPath: getDefaultOpenWorkspacePath(localDistroOf(state.workspace.distro)),
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths[0]) return;
  const parsed = parseSelectedPath(result.filePaths[0]);
  setCurrentWorkspaceForView(state, {
    // Use the distro from the selected path (supports non-default distros like Ubuntu-22.04);
    // fall back to the current distro for drive (/mnt) selections.
    distro: parsed.distro || localDistroOf(state.workspace.distro),
    wslPath: parsed.wslPath
  });
}

async function openWorkspaceFileDialog(win, state) {
  if (!win || !state) return;
  const result = await dialog.showOpenDialog(win, {
    title: tr('dialog.openWorkspaceFile'),
    properties: ['openFile'],
    filters: [
      { name: tr('filter.workspace'), extensions: [WORKSPACE_EXT, 'json'] },
      { name: tr('filter.allFiles'), extensions: ['*'] }
    ]
  });
  if (result.canceled || !result.filePaths[0]) return;
  try {
    setCurrentWorkspaceForView(state, readWorkspaceFile(result.filePaths[0], state.workspace));
  } catch (error) {
    dialog.showErrorBox(tr('dialog.openFileFailed'), error.message || String(error));
  }
}

// Only trust https URLs on github.com (never trust an arbitrary URL from the API response).
function isGithubHttpsUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'github.com';
  } catch {
    return false;
  }
}

function safeReleaseUrl(url) {
  return isGithubHttpsUrl(url) ? url : RELEASES_PAGE;
}

// Pick the NSIS one-click installer asset (e.g. "WSL.Workbench.Setup.0.6.0.exe") — not the portable build.
function pickInstallerAsset(assets) {
  if (!Array.isArray(assets)) return null;
  const asset = assets.find((a) =>
    a && typeof a.name === 'string' &&
    /setup/i.test(a.name) && a.name.toLowerCase().endsWith('.exe') &&
    isGithubHttpsUrl(a.browser_download_url));
  return asset ? { name: path.basename(asset.name), url: asset.browser_download_url } : null;
}

// Fetch the latest release version from GitHub (best-effort, short timeout).
async function fetchLatestRelease() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'wsl-workbench' },
      signal: controller.signal
    });
    if (!res.ok) return null;
    const data = await res.json();
    return {
      version: normalizeVersion(data.tag_name),
      url: safeReleaseUrl(data.html_url),
      installer: pickInstallerAsset(data.assets)
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Refuse to execute an installer unless it is Authenticode-signed by the same publisher as the
// running app (matched on certificate subject so it survives a self-signed cert renewal). This
// guards against running arbitrary bytes if the release/GitHub account is ever compromised.
function verifyInstallerSignature(installerPath) {
  try {
    const script =
      "$ErrorActionPreference='Stop';" +
      '$a=Get-AuthenticodeSignature -LiteralPath $env:WB_INSTALLER;' +
      '$b=Get-AuthenticodeSignature -LiteralPath $env:WB_SELF;' +
      '[pscustomobject]@{it=$a.SignerCertificate.Subject;is=$a.Status.ToString();st=$b.SignerCertificate.Subject}|ConvertTo-Json -Compress';
    const ps = require('child_process').spawnSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, WB_INSTALLER: installerPath, WB_SELF: process.execPath }, timeout: 20000, encoding: 'utf8' });
    if (ps.status !== 0 || !ps.stdout) return { ok: false, reason: 'verification failed' };
    const info = JSON.parse(ps.stdout.trim());
    if (!info.it) return { ok: false, reason: 'installer is not signed' };
    // Require a trusted certificate chain — this is the real cryptographic guarantee (a tampered
    // installer is HashMismatch; a forged self-signed cert is untrusted). The chain is trusted only
    // if the user installed the publisher cert into their trust store (the documented install step).
    if (info.is !== 'Valid') return { ok: false, reason: `untrusted (${info.is})` };
    // Defense in depth: when the running app is itself signed, pin the installer to the same publisher
    // so a different, unrelated trusted cert cannot be substituted.
    if (info.st && String(info.it).toLowerCase() !== String(info.st).toLowerCase()) {
      return { ok: false, reason: 'publisher mismatch' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error.message || 'verification error' };
  }
}

// Spawn the installer detached, then quit so it can replace the running app. Quit only once spawn
// has actually started (a missing/quarantined file emits 'error' first).
function launchInstallerAndQuit(installerPath) {
  return new Promise((resolve, reject) => {
    const child = require('child_process').spawn(installerPath, [], { detached: true, stdio: 'ignore' });
    let settled = false;
    child.once('error', (error) => { if (!settled) { settled = true; reject(error); } });
    setTimeout(() => {
      if (settled) return;
      settled = true;
      child.unref();
      app.quit();
      resolve();
    }, 500);
  });
}

// Download the installer to a temp file (reporting progress to the window), verify its signature,
// launch it, and quit. The NSIS one-click installer relaunches the app when it finishes.
let updateInProgress = false;
async function downloadAndInstallUpdate(win, installer) {
  if (updateInProgress) return;
  updateInProgress = true;
  const { pipeline } = require('stream/promises');
  const { Readable } = require('stream');
  // Progress UI lives in the workspace renderer, so route to the window's active view (the shell
  // webContents only draws the tab strip).
  const send = (payload) => {
    const ws = win && !win.isDestroyed() ? windowState.get(win.id) : null;
    const state = ws ? viewState.get(ws.activeId) : null;
    if (state && !state.view.webContents.isDestroyed()) state.view.webContents.send('update:progress', payload);
  };
  const setBar = (frac) => { if (win && !win.isDestroyed()) win.setProgressBar(frac); };
  const dest = path.join(app.getPath('temp'), installer.name);
  const controller = new AbortController();
  let stallTimer = null;
  const armStall = () => { if (stallTimer) clearTimeout(stallTimer); stallTimer = setTimeout(() => controller.abort(), 60000); };
  try {
    send({ phase: 'download', received: 0, total: 0 });
    armStall();
    const res = await fetch(installer.url, { headers: { 'User-Agent': 'wsl-workbench' }, signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    let received = 0;
    const source = Readable.fromWeb(res.body);
    source.on('data', (chunk) => {
      received += chunk.length;
      armStall();
      send({ phase: 'download', received, total });
      setBar(total > 0 ? received / total : -1);
    });
    // pipeline cleans up both streams (and the dest file) on any error, including an abort.
    await pipeline(source, fs.createWriteStream(dest), { signal: controller.signal });
    clearTimeout(stallTimer);
    setBar(-1);

    const verdict = verifyInstallerSignature(dest);
    if (!verdict.ok) throw new Error(`${tr('update.untrusted')} (${verdict.reason})`);

    send({ phase: 'launching' });
    await launchInstallerAndQuit(dest);
  } catch (error) {
    updateInProgress = false;
    clearTimeout(stallTimer);
    setBar(-1);
    try { fs.unlinkSync(dest); } catch {}
    send({ phase: 'error', message: error.message || String(error) });
    dialog.showErrorBox(tr('update.failed'), error.message || String(error));
  }
}

// Startup update check: fetched once, cached, and pushed to every window so the menubar can show
// an "update available" button next to Help. Its click handler (update:install below) reuses the
// same one-click download/verify/install path as the About dialog.
let startupUpdate = null;
// Not only at startup: a running app re-checks hourly and when a window gains focus (throttled, see
// update-schedule.js), so windows that stay open still learn about a release published later.
const updateSchedule = require('./update-schedule');
let updateCheck = { lastCheckAt: null, inFlight: false };
async function checkForUpdatesInBackground(reason = 'startup') {
  if (!updateSchedule.shouldCheck({ now: Date.now(), ...updateCheck, reason })) return;
  updateCheck.inFlight = true;
  let latest = null;
  try { latest = await fetchLatestRelease(); } catch { latest = null; } finally {
    updateCheck = { lastCheckAt: Date.now(), inFlight: false };
  }
  announceUpdate(latest);
}

// Light the toolbar update button for a newer release, whoever found it (background check or the
// About dialog), unless that release was already announced.
function announceUpdate(latest) {
  if (!latest || !updateSchedule.shouldAnnounce({ latest: latest.version, current: app.getVersion(), announced: startupUpdate && startupUpdate.version })) return;
  startupUpdate = latest;
  // The update button lives in the workspace toolbar, so notify every open view (not shells).
  for (const state of viewState.values()) {
    if (!state.view.webContents.isDestroyed()) state.view.webContents.send('update:available', { version: latest.version });
  }
}

// --- CPU / memory meters (#69): the main process samples the Windows host every 2s and pushes
// the numbers to every shell window (the meters live in the tab strip, next to the window controls).
// One shared timer for the whole app — per-window sampling would just repeat the same os.cpus()
// walk. The math is in perf-stats.js (unit-tested); the first tick has no CPU delta and reports 0.
const PERF_INTERVAL_MS = 2000;
const { cpuTotals, cpuPercent, memPercent } = require('./perf-stats');
let lastCpuTotals = null;
let lastPerfPayload = null; // replayed to a strip that becomes ready between ticks
function samplePerf() {
  const now = cpuTotals(os.cpus());
  const cpu = cpuPercent(lastCpuTotals, now);
  lastCpuTotals = now;
  const memTotal = os.totalmem();
  const memUsed = memTotal - os.freemem();
  lastPerfPayload = { cpu, memUsed, memTotal, memPct: memPercent(memUsed, memTotal) };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('perf:stats', { ...lastPerfPayload, disk: diskFor(win) });
  }
}
// --- Disk meters: the Windows system drive (used / size) and the WSL distro's root filesystem
// (used / current size of its VHDX file, which grows on demand), riding on the same perf:stats push. Disk usage moves slowly and the WSL side costs wsl.exe
// spawns, so it is sampled every 30s on its own timer; a side that cannot be read is sent as null
// and its meter hides. Each window shows the distro of its own active workspace (a remote
// workspace has no local disk: the distro its ssh runs in). Only distros that are already running
// are asked, so the meter never restarts one the user stopped.
const DISK_INTERVAL_MS = 30000;
const diskStats = require('./disk-stats');
let lastWinDisk = null;
let lastWslDisks = new Map(); // distro -> entry
let diskSampling = false;
function diskEntry(usage, label) {
  if (!usage) return null;
  const entry = { pct: usage.pct, usedGB: diskStats.formatDiskGB(usage.used), totalGB: diskStats.formatDiskGB(usage.total), label };
  if (usage.max > 0) { // WSL measured against its VHDX: colors follow the real capacity
    entry.maxGB = diskStats.formatDiskGB(usage.max);
    entry.fullPct = usage.fullPct;
  }
  return entry;
}
// Current size of a distro's VHDX file, or null (WSL1, unreadable registry, missing file). The
// registry answer is kept for 5 minutes, misses included (a WSL1 distro must not cost a
// PowerShell spawn per sample); a distro registered, moved or re-imported shows up after that.
const VHDX_PATHS_TTL_MS = 5 * 60 * 1000;
let vhdxPaths = null; // lower-cased distro name -> path
let vhdxPathsAt = 0;
function runPowerShellQuick(args) {
  return new Promise((resolve) => {
    require('child_process').execFile('powershell.exe', args, { timeout: 15000, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => resolve(error ? null : stdout));
  });
}
async function vhdxSize(distro) {
  if (!vhdxPaths || Date.now() - vhdxPathsAt >= VHDX_PATHS_TTL_MS) {
    vhdxPaths = diskStats.parseLxssDistros(await runPowerShellQuick(diskStats.LXSS_ARGS));
    vhdxPathsAt = Date.now();
  }
  const file = vhdxPaths.get(String(distro).toLowerCase());
  return file ? fs.promises.stat(file).then((st) => st.size, () => null) : null;
}
function diskDistroFor(win) {
  const ws = windowState.get(win.id);
  const state = ws ? viewState.get(ws.activeId) : null;
  const wsDistro = (state && state.workspace && state.workspace.distro) || DEFAULT_DISTRO;
  return isRemoteDistro(wsDistro) ? remoteSshDistro() : wsDistro;
}
function diskFor(win) {
  const wsl = lastWslDisks.get(diskDistroFor(win)) || null;
  return lastWinDisk || wsl ? { win: lastWinDisk, wsl } : null;
}
function runWslQuick(args) { // stdout as a Buffer: `wsl.exe --list` is UTF-16LE, df is UTF-8
  return new Promise((resolve) => {
    require('child_process').execFile('wsl.exe', args, { timeout: 15000, windowsHide: true, maxBuffer: 64 * 1024, encoding: 'buffer' },
      (error, stdout) => resolve(error ? null : stdout));
  });
}
async function sampleDisk() {
  if (diskSampling) return; // a slow wsl.exe must not pile up
  diskSampling = true;
  try {
    const drive = process.env.SystemDrive || 'C:';
    lastWinDisk = diskEntry(await fs.promises.statfs(`${drive}\\`).then(diskStats.statfsUsage, () => null), drive);
    const wanted = new Set(BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map(diskDistroFor));
    // WSL resolves distro names case-insensitively, so compare them that way.
    const running = new Set(diskStats.parseRunningDistros(await runWslQuick(diskStats.RUNNING_ARGS)).map((d) => d.toLowerCase()));
    const next = new Map();
    for (const distro of wanted) {
      if (!running.has(String(distro).toLowerCase())) continue;
      const df = diskStats.parseDfOutput(String(await runWslQuick(diskStats.dfArgs(distro)) || ''));
      const entry = diskEntry(df && diskStats.wslImageUsage(df, await vhdxSize(distro)), distro);
      if (entry) next.set(distro, entry);
    }
    lastWslDisks = next;
  } catch (err) {
    console.warn('disk sample failed', err);
  } finally {
    diskSampling = false;
  }
}
// Windows taskbar identity: the same AppUserModelID electron-builder stamps on the installer's
// shortcuts, so dev runs and the installed app group under one pinned icon.
app.setAppUserModelId('com.wslworkbench.app');

app.whenReady().then(() => {
  lastCpuTotals = cpuTotals(os.cpus()); // baseline, so the first pushed sample is a real delta
  setInterval(samplePerf, PERF_INTERVAL_MS);
  sampleDisk();
  setInterval(sampleDisk, DISK_INTERVAL_MS);
});

// --- Free WSL memory (#125): drop the WSL VM's page cache so VmmemWSL shrinks, without stopping
// any process. Script/parsing live in wsl-memory.js. The VM is shared by all distros, so it runs in
// the active workspace's distro — or, for a remote (ssh) workspace, the local distro its ssh runs
// in. One run at a time; the result dialog notes that Windows reclaims with a delay.
const wslMemory = require('./wsl-memory');
let freeWslMemoryRunning = false;
async function freeWslMemory(win, state) {
  // Held from the confirm dialog to the result, so a second window can't queue another run.
  if (freeWslMemoryRunning) return;
  freeWslMemoryRunning = true;
  try {
    await runFreeWslMemory(win, state);
  } finally {
    freeWslMemoryRunning = false;
  }
}
async function runFreeWslMemory(win, state) {
  // Re-check the window on every dialog: it may close while the reclaim runs.
  const show = (opts) => (win && !win.isDestroyed() ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
  // A remote workspace's host isn't this VM: use the local distro its ssh already runs in.
  const wsDistro = (state && state.workspace && state.workspace.distro) || DEFAULT_DISTRO;
  const distro = isRemoteDistro(wsDistro) ? remoteSshDistro() : wsDistro;
  const { response } = await show({
    type: 'question',
    title: tr('wslMemory.title'),
    message: tr('wslMemory.confirm'),
    detail: tr('wslMemory.confirmDetail').replace('{distro}', distro),
    buttons: [tr('wslMemory.run'), tr('prompt.cancel')],
    defaultId: 0,
    cancelId: 1
  });
  if (response !== 0) return;
  const result = await new Promise((resolve) => {
    require('child_process').execFile('wsl.exe', wslMemory.reclaimArgs(distro),
      { timeout: 120000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  });
  const parsed = !result.error ? wslMemory.parseReclaimOutput(result.stdout) : null;
  if (!parsed) {
    const reason = result.error ? String(result.error.message || result.error) : 'unexpected output';
    await show({ type: 'error', title: tr('wslMemory.title'), message: tr('wslMemory.failed'), detail: reason.slice(0, 500), buttons: ['OK'] });
    return;
  }
  await show({
    type: 'info',
    title: tr('wslMemory.title'),
    message: tr('wslMemory.done').replace('{freed}', wslMemory.formatGB(parsed.freedBytes)),
    detail: tr('wslMemory.doneDetail')
      .replace('{available}', wslMemory.formatGB(parsed.availableAfter))
      .replace('{total}', wslMemory.formatGB(parsed.totalBytes)),
    buttons: ['OK']
  });
}
// The tab strip's MEM meter is a shortcut for the same action, scoped to that window's active tab.
ipcMain.on('wslMemory:free', (event) => {
  const win = windowForSender(event.sender);
  const ws = win ? windowState.get(win.id) : null;
  freeWslMemory(win, (ws && viewState.get(ws.activeId)) || null).catch((err) => console.warn('free WSL memory failed', err));
});

ipcMain.handle('update:install', (event) => {
  const latest = startupUpdate;
  if (!latest) return { ok: false };
  const win = windowForSender(event.sender);
  if (latest.installer) downloadAndInstallUpdate(win, latest.installer);
  else shell.openExternal(latest.url || RELEASES_PAGE).catch(() => {});
  return { ok: true };
});

// "About" dialog: shows the current version, checks GitHub for the latest, and offers to open the
// release page when a newer version exists.
async function showAboutDialog(win) {
  const current = app.getVersion();
  const latest = await fetchLatestRelease();
  announceUpdate(latest); // a newer release found here also shows the toolbar button right away

  const lines = [`${tr('about.currentVersion')}: ${current}`];
  // Buttons and a parallel list of click actions (null = just dismiss). Index 0 is the default.
  const buttons = [];
  const actions = [];
  const addButton = (label, fn) => { buttons.push(label); actions.push(fn || null); };

  if (latest && latest.version) {
    lines.push(`${tr('about.latestVersion')}: ${latest.version}`);
    if (isNewer(latest.version, current)) {
      lines.push('', tr('about.updateAvailable'));
      const target0 = win && !win.isDestroyed() ? win : null;
      if (latest.installer) addButton(tr('about.downloadInstall'), () => downloadAndInstallUpdate(target0, latest.installer));
      else addButton(tr('about.openReleasePage'), () => shell.openExternal(latest.url).catch(() => {}));
    } else {
      lines.push('', tr('about.upToDate'));
    }
  } else {
    lines.push('', tr('about.checkFailed'));
  }
  lines.push('', `GitHub: ${REPO_URL}`);
  addButton(tr('about.github'), () => shell.openExternal(REPO_URL).catch(() => {}));
  addButton(tr('about.close'), null);

  const target = win && !win.isDestroyed() ? win : null;
  const opts = {
    type: 'info',
    title: tr('menu.about'),
    message: 'WSL Workbench',
    detail: lines.join('\n'),
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1
  };
  const result = target ? await dialog.showMessageBox(target, opts) : await dialog.showMessageBox(opts);
  const fn = actions[result.response];
  if (fn) fn();
}

function buildAppMenu() {
  const template = [
    {
      label: tr('menu.workspace'),
      submenu: [
        {
          label: tr('menu.newWindow'),
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            createWindow(defaultWorkspace(), { showLanding: true });
          }
        },
        {
          label: tr('menu.newTab'),
          accelerator: 'CmdOrCtrl+T',
          click: () => {
            const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
            if (!win || !windowState.has(win.id)) return;
            const view = createWorkspaceView(defaultWorkspace(), { showLanding: true });
            addTab(win, view.webContents.id, { activate: true });
          }
        },
        {
          label: tr('menu.openWorkspace'),
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            const { win, state } = getFocusedWindowAndState();
            openWorkspaceDialog(win, state);
          }
        },
        {
          label: tr('menu.openRemoteWorkspace'),
          click: () => sendToFocusedWindow('menu:openRemote')
        },
        {
          label: tr('menu.openWorkspaceFile'),
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => {
            const { win, state } = getFocusedWindowAndState();
            openWorkspaceFileDialog(win, state);
          }
        },
        {
          label: tr('menu.saveWorkspace'),
          accelerator: 'CmdOrCtrl+Shift+S',
          click: async () => {
            const { win, state } = getFocusedWindowAndState();
            if (!win || !state) return;
            // Default the filename to the workspace directory name, e.g. test003.wslwb-workspace.
            const dirName = String(state.workspace.wslPath || '').split('/').filter(Boolean).pop() || 'workspace';
            const result = await dialog.showSaveDialog(win, {
              title: tr('dialog.saveWorkspace'),
              defaultPath: `${dirName}.${WORKSPACE_EXT}`,
              filters: [
                { name: tr('filter.workspace'), extensions: [WORKSPACE_EXT, 'json'] },
                { name: tr('filter.allFiles'), extensions: ['*'] }
              ]
            });
            if (result.canceled || !result.filePath) return;
            fs.writeFileSync(result.filePath, JSON.stringify({ ...state.workspace, app: 'WSL Workbench', version: 1 }, null, 2), 'utf8');
          }
        },
        { type: 'separator' },
        {
          label: tr('menu.refresh'),
          accelerator: 'F5',
          click: () => sendToFocusedWindow('menu:refreshTree')
        },
        {
          label: tr('menu.restartTerminal'),
          click: () => sendToFocusedWindow('menu:restartTerminal')
        },
        { type: 'separator' },
        {
          label: tr('menu.exit'),
          accelerator: 'CmdOrCtrl+W',
          // Close only the active TAB of the window this menu acted on (the window itself closes
          // with its last tab; window-all-closed then quits the app as before).
          click: (_item, focusedWindow) => {
            const win = focusedWindow || BrowserWindow.getFocusedWindow();
            if (!win || win.isDestroyed()) return;
            const ws = windowState.get(win.id);
            if (ws && ws.activeId != null) removeTab(win, ws.activeId, { destroy: true });
            else win.close();
          }
        }
      ]
    },
    {
      label: tr('menu.edit'),
      submenu: [
        { role: 'undo', label: tr('menu.undo') },
        { role: 'redo', label: tr('menu.redo') },
        { type: 'separator' },
        { role: 'cut', label: tr('menu.cut') },
        { role: 'copy', label: tr('menu.copy') },
        { role: 'paste', label: tr('menu.paste') },
        { role: 'selectAll', label: tr('menu.selectAll') }
      ]
    },
    {
      label: tr('menu.view'),
      submenu: [
        { label: tr('menu.toggleSecrets'), accelerator: 'CmdOrCtrl+Shift+K', click: () => sendToFocusedWindow('menu:toggleSecrets') },
        { label: tr('menu.toggleTaskPanels'), click: () => sendToFocusedWindow('menu:toggleTaskPanels') },
        { label: tr('menu.githubTasksSettings'), click: () => sendToFocusedWindow('menu:taskSettingsGithub') },
        { label: tr('menu.gitlabTasksSettings'), click: () => sendToFocusedWindow('menu:taskSettingsGitlab') },
        { label: tr('menu.backlogTasksSettings'), click: () => sendToFocusedWindow('menu:taskSettingsBacklog') },
        { label: tr('menu.slackTasksSettings'), click: () => sendToFocusedWindow('menu:taskSettingsSlack') },
        { type: 'separator' },
        { label: tr('menu.freeWslMemory'), click: () => { const { win, state } = getFocusedWindowAndState(); freeWslMemory(win, state).catch((err) => console.warn('free WSL memory failed', err)); } },
        { type: 'separator' },
        { role: 'reload', label: tr('menu.reload') },
        { role: 'forceReload', label: tr('menu.forceReload') },
        { role: 'toggleDevTools', label: tr('menu.toggleDevTools') },
        { type: 'separator' },
        { role: 'resetZoom', label: tr('menu.resetZoom') },
        { role: 'zoomIn', label: tr('menu.zoomIn') },
        { role: 'zoomOut', label: tr('menu.zoomOut') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: tr('menu.toggleFullscreen') }
      ]
    },
    {
      label: tr('menu.language'),
      submenu: [
        {
          label: tr('menu.english'),
          type: 'radio',
          checked: currentLang === 'en',
          click: () => setLanguage('en')
        },
        {
          label: tr('menu.japanese'),
          type: 'radio',
          checked: currentLang === 'ja',
          click: () => setLanguage('ja')
        }
      ]
    },
    {
      label: tr('menu.help'),
      submenu: [
        {
          label: tr('menu.about'),
          click: () => {
            const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
            showAboutDialog(win);
          }
        }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Single instance: launching the exe again (app icon, .wslwb-workspace double-click) must not boot
// a whole second Electron — main + GPU + utility processes cost hundreds of MB per instance. The
// second launch forwards its argv here and exits; this first instance opens the requested window
// (only a renderer process is added, everything else is shared).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const workspaceFile = findWorkspaceArg(argv);
    if (workspaceFile) {
      try {
        createWindow(readWorkspaceFile(workspaceFile), { showLanding: false });
        return;
      } catch (error) {
        dialog.showErrorBox(tr('dialog.openFileFailed'), error.message || String(error));
      }
    }
    // Plain re-launch: a fresh landing window (recents are one click away). Not the last workspace —
    // that's already open in this instance, so restoring it here would just duplicate the window.
    createWindow(defaultWorkspace(), { showLanding: true });
  });

  app.whenReady().then(() => {
    initLanguage();
    localSecretsReady = restoreLocalSecretCopies();
    checkForUpdatesInBackground('startup'); // fire-and-forget; windows are notified when a newer release exists
    const periodic = setInterval(() => checkForUpdatesInBackground('periodic'), updateSchedule.PERIOD_MS);
    if (periodic.unref) periodic.unref();
    app.on('browser-window-focus', () => { checkForUpdatesInBackground('focus'); });
    const workspaceFile = findWorkspaceArg(process.argv);
    if (workspaceFile) {
      try {
        // Launched via a workspace file (e.g. file association): open it directly.
        createWindow(readWorkspaceFile(workspaceFile), { showLanding: false });
        return;
      } catch (error) {
        dialog.showErrorBox(tr('dialog.openFileFailed'), error.message || String(error));
      }
    }
    // Never synchronously touch a WSL UNC path before the first BrowserWindow exists. A stopped or
    // wedged WSL provider can otherwise block the main process while it holds the single-instance
    // lock, making every later launch appear to do nothing. The renderer validates the restored
    // workspace through readDirTree(), which is asynchronous and time-limited.
    const initial = initialWindowState(readSettings(), defaultWorkspace());
    createWindow(normalizeWorkspace(initial.workspace), { showLanding: initial.showLanding });
  });
}
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(defaultWorkspace(), { showLanding: true }); });

ipcMain.handle('window:new', (_event, workspace) => {
  // Used by the tree's "Open in New Window": the directory is already chosen, so skip landing.
  createWindow(normalizeWorkspace(workspace), { showLanding: false });
  return { ok: true };
});

ipcMain.handle('config:get', (event) => {
  const { state } = getStateForWebContents(event.sender);
  return { ...normalizeWorkspace(state.workspace), showLanding: !!state.showLanding, lang: currentLang };
});

ipcMain.handle('workspace:openDirectory', (event) => {
  const { win, state } = getStateForWebContents(event.sender);
  return openWorkspaceDialog(win, state);
});

ipcMain.handle('workspace:openFile', (event) => {
  const { win, state } = getStateForWebContents(event.sender);
  return openWorkspaceFileDialog(win, state);
});

// The directory `git clone <url>` creates: the URL's last path segment without a trailing .git.
// Handles https URLs and scp-style (git@host:user/repo.git); returns '' if none can be derived.
function repoDirNameFromUrl(url) {
  const trimmed = String(url).trim().replace(/[/\\]+$/, '');
  const last = trimmed.split(/[/\\:]/).pop() || '';
  const name = last.replace(/\.git$/i, '');
  return (name === '.' || name === '..') ? '' : name;
}

// Run `git clone` inside the distro. url/name are passed as argv (never through a shell) so a hostile
// URL can't inject commands; `--` stops git from reading either as an option. GIT_TERMINAL_PROMPT=0 +
// GIT_ASKPASS=/bin/true make auth failures error out instead of hanging on a prompt with no TTY.
function runWslGitClone(distro, parentDirPath, url, name) {
  return new Promise((resolve) => {
    const args = ['-d', distro, '--cd', parentDirPath, '--',
      'env', 'GIT_TERMINAL_PROMPT=0', 'GIT_ASKPASS=/bin/true', 'git', 'clone', '--', url, name];
    const child = require('child_process').spawn('wsl.exe', args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => resolve({ ok: false, message: String(err.message || err) }));
    child.on('close', (code) => resolve({ ok: code === 0, message: stderr.trim() }));
  });
}

// Clone a repo into the chosen parent folder, then open the cloned directory as the workspace.
ipcMain.handle('workspace:clone', async (event, { distro = DEFAULT_DISTRO, parentDirPath, url } = {}) => {
  const { state } = getStateForWebContents(event.sender);
  if (!url || !url.trim()) throw new Error('Repository URL is required.');
  if (!parentDirPath) throw new Error('Destination folder is required.');
  const cleanUrl = url.trim();
  const name = repoDirNameFromUrl(cleanUrl);
  if (!name) throw new Error('Could not determine a folder name from the URL.');
  const targetWslPath = path.posix.join(parentDirPath, name);
  const targetFsPath = wslPathToWindowsFsPath(distro, targetWslPath);
  if (safeStat(targetFsPath)) throw new Error(`Already exists: ${name}`);

  const res = await runWslGitClone(distro, parentDirPath, cleanUrl, name);
  if (!res.ok) throw new Error(res.message || 'git clone failed.');
  if (!safeStat(targetFsPath)) throw new Error('Clone succeeded but the folder was not found.');

  setCurrentWorkspaceForView(state, { distro, wslPath: targetWslPath });
  return { ok: true, wslPath: targetWslPath, name };
});

// Recent workspaces for the landing screen, filtered to directories that still exist.
ipcMain.handle('workspace:recent', () => {
  const list = readSettings().recentWorkspaces;
  if (!Array.isArray(list)) return [];
  // Do not probe every \\wsl.localhost entry while rendering the landing screen. Stale entries are
  // harmless: selecting one goes through the asynchronous, time-limited tree load and rolls back.
  return list.filter((e) => e && e.wslPath)
    .map((e) => ({ distro: e.distro || DEFAULT_DISTRO, wslPath: e.wslPath }));
});

// Open one of the recent workspaces (clicked on the landing screen).
ipcMain.handle('workspace:openRecent', (event, { distro = DEFAULT_DISTRO, wslPath } = {}) => {
  const { state } = getStateForWebContents(event.sender);
  if (!wslPath) throw new Error('wslPath is required.');
  // applyWorkspace() validates this through readDirTree() and rolls back on failure. Doing a
  // synchronous stat here would freeze the Electron main process when WSL is unresponsive.
  setCurrentWorkspaceForView(state, { distro, wslPath });
  return { ok: true };
});

// Open a directory on an ssh host ("host:/path", "host:~/dir", or just "host" for its home) as the
// workspace. The agent resolves it (~, symlinks) and checks it is a directory before switching, so
// a typo or an unreachable host is reported here instead of as a failed tree load.
ipcMain.handle('workspace:openRemote', async (event, { spec } = {}) => {
  const { win, state } = getStateForWebContents(event.sender);
  const parsed = parseRemoteSpec(spec);
  if (!parsed) throw new Error(tr('remote.invalidSpec'));
  const agent = remoteAgents.get(parsed.host);
  agent.reconnect(); // an explicit open always tries to connect, even right after a failure
  const wslPath = await ensureRemoteDir(win, agent, parsed);
  if (!wslPath) return { ok: false };
  setCurrentWorkspaceForView(state, { distro: remoteDistro(parsed.host), wslPath });
  return { ok: true };
});

// Resolve a user-typed remote directory; a missing one is created (with its parents) after the user
// confirms. Returns the real path, or null when the user declined.
async function ensureRemoteDir(win, agent, parsed) {
  const dir = await agent.request('resolvedir', { path: parsed.path });
  if (dir.isDir) return dir.path;
  if (dir.exists) throw new Error(tr('remote.notDirectory').replace('{path}', dir.path));
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [tr('remote.createDir'), tr('prompt.cancel')],
    defaultId: 0,
    cancelId: 1,
    message: tr('remote.createDirPrompt').replace('{path}', `${parsed.host}:${dir.path}`)
  });
  if (response !== 0) return null;
  return agent.request('mkdirs', { path: dir.path });
}

// Clone a repo into a directory on an ssh host ("host:/parent"), then open it as the workspace.
const REMOTE_CLONE_TIMEOUT_MS = 15 * 60 * 1000;
ipcMain.handle('workspace:cloneRemote', async (event, { spec, url } = {}) => {
  const { win, state } = getStateForWebContents(event.sender);
  const parsed = parseRemoteSpec(spec);
  if (!parsed) throw new Error(tr('remote.invalidSpec'));
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl) throw new Error('Repository URL is required.');
  const name = repoDirNameFromUrl(cleanUrl);
  if (!name) throw new Error('Could not determine a folder name from the URL.');
  const agent = remoteAgents.get(parsed.host);
  agent.reconnect();
  const parent = await ensureRemoteDir(win, agent, parsed);
  if (!parent) return { ok: false };
  const wslPath = await agent.request('git_clone', { parent, url: cleanUrl, name, timeout: REMOTE_CLONE_TIMEOUT_MS / 1000 },
    { timeoutMs: REMOTE_CLONE_TIMEOUT_MS + 30000 });
  setCurrentWorkspaceForView(state, { distro: remoteDistro(parsed.host), wslPath });
  return { ok: true, wslPath, name };
});

// "Reconnect" on a disconnected remote workspace: skip the reconnect wait for its host.
ipcMain.handle('remote:reconnect', (_event, { distro } = {}) => {
  const host = remoteHostOf(distro);
  if (host) remoteAgents.get(host).reconnect();
  return { ok: !!host };
});

// --- Editor session persistence: which files were open per workspace, restored on reopen. ---
const SESSION_TABS_MAX = 15;
const SESSION_KEYS_MAX = 20;
ipcMain.on('session:save', (_event, { key, tabs, active, preview } = {}) => {
  if (typeof key !== 'string' || !key) return;
  const cleanTabs = (Array.isArray(tabs) ? tabs : []).filter((p) => typeof p === 'string').slice(0, SESSION_TABS_MAX);
  const sessions = { ...(readSettings().sessions || {}) };
  // `preview` = the one preview tab (issue #87), restored as such; only meaningful if still listed.
  sessions[key] = { tabs: cleanTabs, active: typeof active === 'string' ? active : null,
    preview: typeof preview === 'string' && cleanTabs.includes(preview) ? preview : null, ts: Date.now() };
  // Cap stored workspaces, dropping the least recently saved.
  const keys = Object.keys(sessions).sort((a, b) => (sessions[b].ts || 0) - (sessions[a].ts || 0));
  for (const k of keys.slice(SESSION_KEYS_MAX)) delete sessions[k];
  writeSettings({ sessions });
});
ipcMain.handle('session:get', (_event, { key } = {}) => {
  if (typeof key !== 'string' || !key) return null;
  return (readSettings().sessions || {})[key] || null;
});

// Re-assert renderer state as the source of truth (e.g. the user cancelled a discard prompt, or a
// workspace failed to load) without re-broadcasting or restarting the terminal.
ipcMain.handle('workspace:resync', (event, { workspace, showLanding = false } = {}) => {
  const { win, state } = getStateForWebContents(event.sender);
  if (workspace) state.workspace = normalizeWorkspace(workspace, state.workspace);
  state.showLanding = !!showLanding;
  pushTabsState(win); // the tab label follows the re-asserted workspace / landing state
  return { ok: true };
});

// Clipboard via the main process: the `clipboard` module is not available in a sandboxed preload,
// so the renderer reaches it through these IPC channels. sendSync keeps the renderer API synchronous.
ipcMain.on('clipboard:writeText', (event, text) => {
  clipboard.writeText(String(text ?? ''));
  event.returnValue = true;
});
ipcMain.on('clipboard:readText', (event) => {
  event.returnValue = clipboard.readText();
});
// True when the clipboard holds a bitmap image (e.g. a screenshot). Lets the renderer decide whether
// a paste in the tree/terminal should be handled as an image instead of text.
ipcMain.on('clipboard:hasImage', (event) => {
  event.returnValue = !clipboard.readImage().isEmpty();
});
// Put a bitmap on the clipboard from a data: URL (PNG/JPEG). The renderer rasterizes whatever the
// image viewer shows (any format Chromium decodes, SVG included) to PNG first, so one code path
// covers every viewable image (issue #81). Rejects anything nativeImage cannot decode.
ipcMain.handle('clipboard:writeImage', (_event, dataUrl) => {
  if (typeof dataUrl !== 'string' || !/^data:image\/(png|jpeg);base64,/i.test(dataUrl)) return { ok: false };
  const image = nativeImage.createFromDataURL(dataUrl);
  if (image.isEmpty()) return { ok: false };
  clipboard.writeImage(image);
  return { ok: true };
});

// Bridge the clipboard image into the WSL distro's own clipboard as PNG. Claude Code reads the OS
// clipboard on Ctrl+V (via wl-copy/xclip) and shows it as [Image #N]; a Windows-side clipboard image
// (BMP over WSLg) isn't visible to it, so we push a PNG in ourselves, then the renderer sends Ctrl+V.
// The PNG is staged to a temp file (not piped straight into a tool) so that if wl-copy is present but
// its Wayland server is unreachable, we can still fall through to xclip on the same bytes. stdout/
// stderr go to /dev/null so the daemon wl-copy/xclip forks doesn't hold spawnSync's pipes open.
// Returns { ok }; the renderer reports failure to the user (it does not write a file).
ipcMain.handle('clipboard:pushImageToWsl', async (_event, { distro = DEFAULT_DISTRO } = {}) => {
  const image = clipboard.readImage();
  if (image.isEmpty()) return { ok: false, reason: 'no-image' };
  // Remote workspace: the CLI runs on the host, where no clipboard is reachable. Upload the PNG to a
  // private file there instead; the renderer types its path (CLIs like Claude Code take image paths).
  const agent = remoteAgentFor(distro);
  if (agent) {
    try {
      const p = await agent.request('tempfile', { name: `pasted-image-${Date.now()}.png`, b64: image.toPNG().toString('base64') });
      return { ok: true, path: p };
    } catch (error) {
      return { ok: false, reason: String(error.message || error) };
    }
  }
  const script = `${WSLG_WAYLAND_FIX}; ` +
    'tmp=$(mktemp --suffix=.png) || exit 4; cat > "$tmp"; rc=3; ' +
    'if command -v wl-copy >/dev/null 2>&1; then wl-copy --type image/png < "$tmp" >/dev/null 2>&1 && rc=0; fi; ' +
    'if [ $rc -ne 0 ] && command -v xclip >/dev/null 2>&1; then xclip -selection clipboard -t image/png -i "$tmp" >/dev/null 2>&1 && rc=0; fi; ' +
    'rm -f "$tmp"; exit $rc';
  const res = require('child_process').spawnSync(
    'wsl.exe', ['-d', distro, '--exec', 'bash', '-lc', script],
    { input: image.toPNG(), timeout: 10000 }
  );
  if (res.error) return { ok: false, reason: String(res.error.message || res.error) };
  if (res.status !== 0) return { ok: false, reason: `exit-${res.status}` };
  return { ok: true };
});

// Custom window controls (frameless window): the tab strip's min/max/close buttons drive these.
ipcMain.on('window:minimize', (event) => {
  windowForSender(event.sender)?.minimize();
});
ipcMain.on('window:toggleMaximize', (event) => {
  const win = windowForSender(event.sender);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});
ipcMain.on('window:close', (event) => {
  windowForSender(event.sender)?.close();
});

// Pop a top-level application menu's submenu at a screen position, so the in-app toolbar buttons
// can show the real menus (the native menu bar itself is hidden via autoHideMenuBar). index maps
// to the application menu's top-level order: 0 Workspace, 1 Edit, 2 View, 3 Language, 4 Help.
// A workspace view's coordinates are view-relative, so its strip-height offset is added back.
ipcMain.on('menu:popup', (event, { index, x, y } = {}) => {
  const win = windowForSender(event.sender);
  const appMenu = Menu.getApplicationMenu();
  if (!win || !appMenu) return;
  const yOffset = viewState.has(event.sender.id) ? TABSTRIP_H : 0;
  const item = appMenu.items[index];
  if (item && item.submenu) {
    item.submenu.popup({ window: win, x: Math.round(x || 0), y: Math.round((y || 0) + yOffset) });
  }
});

// --- Tab strip IPC (sender = a shell window's own webContents) ---
ipcMain.on('tabs:ready', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  pushTabsState(win);
  sendMaximized(win);
  if (lastPerfPayload) win.webContents.send('perf:stats', { ...lastPerfPayload, disk: diskFor(win) }); // no 2s blank on a new window
});
ipcMain.on('tabs:activate', (event, { id } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) activateTab(win, id);
});
ipcMain.on('tabs:close', (event, { id } = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) removeTab(win, id, { destroy: true });
});
ipcMain.on('tabs:new', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  const view = createWorkspaceView(defaultWorkspace(), { showLanding: true });
  addTab(win, view.webContents.id, { activate: true });
});

// A tab was dropped after a drag: back on its own strip at toIndex (reorder), on another window's
// strip (merge: re-parent the view there), or anywhere else (tear off into a new window at the
// cursor). The drop point is classified in screen coordinates against every shell's strip rect.
ipcMain.on('tabs:drop', (event, { id, screenX = 0, screenY = 0, toIndex = -1 } = {}) => {
  const sourceWin = BrowserWindow.fromWebContents(event.sender);
  const ws = sourceWin && windowState.get(sourceWin.id);
  if (!ws || !ws.tabs.includes(id)) return;
  // Front-most first (see windowFocusOrder): classifyTabDrop picks the first strip hit, and where
  // strips overlap the visible one must win.
  const zIndex = new Map(windowFocusOrder.map((winId, i) => [winId, i]));
  const windows = BrowserWindow.getAllWindows()
    .filter((w) => !w.isDestroyed() && windowState.has(w.id))
    .sort((a, b) => (zIndex.get(a.id) ?? Infinity) - (zIndex.get(b.id) ?? Infinity))
    .map((w) => ({ id: w.id, ...w.getContentBounds(), stripHeight: TABSTRIP_H }));
  const verdict = classifyTabDrop({
    point: { x: Math.round(screenX), y: Math.round(screenY) },
    windows,
    sourceWinId: sourceWin.id
  });
  if (verdict.type === 'reorder') {
    if (toIndex < 0) return;
    const rest = ws.tabs.filter((t) => t !== id);
    rest.splice(Math.min(Math.max(0, toIndex), rest.length), 0, id);
    ws.tabs = rest;
    pushTabsState(sourceWin);
  } else if (verdict.type === 'merge') {
    const target = BrowserWindow.fromId(verdict.winId);
    if (!target || target.isDestroyed()) return;
    removeTab(sourceWin, id, { destroy: false });
    addTab(target, id, { activate: true });
    target.focus();
  } else {
    // Tear-off. A single-tab window is already its own window: dragging it out is a no-op.
    if (ws.tabs.length <= 1) return;
    removeTab(sourceWin, id, { destroy: false });
    const win = createShellWindow();
    win.setPosition(Math.max(0, Math.round(screenX - 120)), Math.max(0, Math.round(screenY - 10)));
    addTab(win, id, { activate: true });
    win.focus();
  }
});

ipcMain.handle('tree:read', (_event, args = {}) => {
  const agent = remoteAgentFor(args.distro);
  return agent ? remoteFs.readDirTree(agent, args.wslPath) : readDirTree(args);
});

// Cheap fingerprint of the given directories' entries, used by the renderer to detect
// changes made outside the app (e.g. files created from the terminal) and refresh the tree.
// fs.watch does not work over \\wsl.localhost UNC paths, so the renderer polls this instead.
ipcMain.handle('tree:signature', async (_event, { distro = DEFAULT_DISTRO, paths = [] }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.treeSignature(agent, paths);
  const parts = [];
  for (const wslPath of paths) {
    const fullPath = wslPathToWindowsFsPath(distro, wslPath);
    try {
      const entries = await fs.promises.readdir(fullPath, { withFileTypes: true });
      const names = entries
        .filter((entry) => !isHiddenTreeEntry(entry))
        .map((entry) => `${entry.isDirectory() ? 'd' : 'f'}:${entry.name}`)
        .sort();
      parts.push(`${wslPath}|${names.join(',')}`);
    } catch {
      parts.push(`${wslPath}|MISSING`);
    }
  }
  return parts.join('\n');
});

// Text for the editor: { text, unsupported, tooLarge }. A file that does not look like text
// (binary, or not UTF-8 — see looksBinary) comes back as `unsupported` with no text, so the
// renderer shows its guidance view instead of mojibake (issue #79); `force` (the user's "Open
// Anyway") skips the sniff and decodes the raw bytes as UTF-8 regardless. Files over 1MB are not
// read at all: `tooLarge` carries a placeholder the renderer shows read-only (never saveable).
ipcMain.handle('file:read', (_event, { distro = DEFAULT_DISTRO, wslPath, force = false }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.readText(agent, wslPath, force);
  const fullPath = wslPathToWindowsFsPath(distro, wslPath);
  const stat = safeStat(fullPath);
  if (!stat || !stat.isFile()) return { text: '', unsupported: false, tooLarge: false };
  if (stat.size > 1024 * 1024) return { text: '[File is larger than 1MB. Editor skipped.]', unsupported: false, tooLarge: true };
  const bytes = fs.readFileSync(fullPath);
  if (force !== true && looksBinary(bytes)) return { text: '', unsupported: true, tooLarge: false };
  return { text: bytes.toString('utf8'), unsupported: false, tooLarge: false };
});

// Modification fingerprint of a file (mtime + size), used by the renderer to notice when an open
// editor file was changed on disk (e.g. by an AI CLI in the terminal) so it can reload it.
ipcMain.handle('file:stat', (_event, { distro = DEFAULT_DISTRO, wslPath } = {}) => {
  if (!wslPath) return null;
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.statFile(agent, wslPath);
  const stat = safeStat(wslPathToWindowsFsPath(distro, wslPath));
  return stat && stat.isFile() ? { mtimeMs: stat.mtimeMs, size: stat.size } : null;
});

// Read an image file as a data: URL for the renderer's <img> preview.
ipcMain.handle('file:readImage', (_event, { distro = DEFAULT_DISTRO, wslPath }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.readDataUrl(agent, wslPath, 16 * 1024 * 1024, imageMimeForPath(wslPath), 'Image is larger than 16MB.');
  const fullPath = wslPathToWindowsFsPath(distro, wslPath);
  const stat = safeStat(fullPath);
  if (!stat || !stat.isFile()) throw new Error(`File not found: ${wslPath}`);
  if (stat.size > 16 * 1024 * 1024) throw new Error('Image is larger than 16MB.');
  const data = fs.readFileSync(fullPath).toString('base64');
  return `data:${imageMimeForPath(wslPath)};base64,${data}`;
});

// Read a PDF as a data: URL for the renderer's PDF preview iframe (Chromium's built-in viewer).
ipcMain.handle('file:readPdf', (_event, { distro = DEFAULT_DISTRO, wslPath }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.readDataUrl(agent, wslPath, 50 * 1024 * 1024, 'application/pdf', 'PDF is larger than 50MB.');
  const fullPath = wslPathToWindowsFsPath(distro, wslPath);
  const stat = safeStat(fullPath);
  if (!stat || !stat.isFile()) throw new Error(`File not found: ${wslPath}`);
  if (stat.size > 50 * 1024 * 1024) throw new Error('PDF is larger than 50MB.');
  const data = fs.readFileSync(fullPath).toString('base64');
  return `data:application/pdf;base64,${data}`;
});

ipcMain.handle('file:write', (_event, { distro = DEFAULT_DISTRO, wslPath, content }) => {
  if (!wslPath) throw new Error('wslPath is required.');
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.writeText(agent, wslPath, content);
  const fullPath = wslPathToWindowsFsPath(distro, wslPath);
  const stat = safeStat(fullPath);
  if (!stat || !stat.isFile()) throw new Error(`File not found: ${wslPath}`);
  fs.writeFileSync(fullPath, content ?? '', 'utf8');
  // Return the new fingerprint so the renderer can update its baseline and not mistake this very
  // save for an external change on the next poll.
  const after = safeStat(fullPath);
  return { ok: true, mtimeMs: after ? after.mtimeMs : null, size: after ? after.size : null };
});

// Open an http(s) link (e.g. clicked in the Markdown preview) in the user's default browser. Only
// web schemes are allowed so a document can't launch arbitrary local protocols.
ipcMain.handle('shell:openExternal', (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
  return { ok: true };
});

// Current git branch (or short SHA when detached) plus the working tree's porcelain status, for
// the tree-header badge AND the tree's per-file git coloring. One spawn serves both. Returns null
// when the workspace isn't a git repo or git is unavailable.
const { parseGitInfoOutput } = require('./git-status');
const GIT_INFO_SCRIPT =
    'b=$(git branch --show-current 2>/dev/null); ' +
    '[ -z "$b" ] && b=$(git rev-parse --short HEAD 2>/dev/null); ' +
    '[ -z "$b" ] && exit 0; ' +
    'echo "$b"; git rev-parse --show-toplevel 2>/dev/null; ' +
    // Remote URL (origin, else the first remote) for the repo-link icon; always exactly one line
    // (possibly empty) so the porcelain lines below stay at a fixed offset for the parser.
    'git remote get-url origin 2>/dev/null || git remote get-url "$(git remote 2>/dev/null | head -n1)" 2>/dev/null || echo; ' +
    // quotepath=false keeps UTF-8 names (e.g. Japanese) unescaped so tree paths match.
    'git -c core.quotepath=false status --porcelain 2>/dev/null';
ipcMain.handle('git:info', (_event, { distro = DEFAULT_DISTRO, wslPath } = {}) => {
  if (!wslPath) return null;
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.gitInfo(agent, wslPath, GIT_INFO_SCRIPT);
  const res = require('child_process').spawnSync(
    'wsl.exe', ['-d', distro, '--cd', wslPath, '--exec', 'bash', '-lc', GIT_INFO_SCRIPT],
    { encoding: 'utf8', timeout: 10000, maxBuffer: 10 * 1024 * 1024 }
  );
  if (res.error || res.status !== 0) return null;
  const parsed = parseGitInfoOutput(res.stdout);
  if (!parsed) return null;
  // dirty counts EVERY porcelain line (rawCount), including entries the parser skipped (C-quoted
  // control-char names) or capped — the badge must not claim clean when git said otherwise.
  return { branch: parsed.branch, dirty: parsed.rawCount > 0, statuses: parsed.statuses, remoteUrl: parsed.remoteUrl };
});

ipcMain.handle('fs:move', (_event, { distro = DEFAULT_DISTRO, sourcePath, targetDirPath }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.move(agent, sourcePath, targetDirPath);
  if (!sourcePath || !targetDirPath) throw new Error('sourcePath and targetDirPath are required.');
  if (sourcePath === targetDirPath || targetDirPath.startsWith(sourcePath + '/')) {
    throw new Error('Cannot move a directory into itself.');
  }
  const src = wslPathToWindowsFsPath(distro, sourcePath);
  const dst = wslPathToWindowsFsPath(distro, path.posix.join(targetDirPath, path.posix.basename(sourcePath)));
  if (!safeStat(src)) throw new Error(`Source not found: ${sourcePath}`);
  if (safeStat(dst)) throw new Error(`Destination already exists: ${path.posix.basename(dst)}`);
  fs.renameSync(src, dst);
  return { ok: true };
});

ipcMain.handle('fs:create', (_event, { distro = DEFAULT_DISTRO, parentDirPath, name, type = 'file' }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.create(agent, parentDirPath, name, type);
  if (!parentDirPath || !name) throw new Error('parentDirPath and name are required.');
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') throw new Error('Invalid name.');
  const target = wslPathToWindowsFsPath(distro, path.posix.join(parentDirPath, name));
  if (safeStat(target)) throw new Error(`Already exists: ${name}`);
  if (type === 'directory') {
    fs.mkdirSync(target);
  } else {
    fs.writeFileSync(target, '', { flag: 'wx' });
  }
  return { ok: true };
});

ipcMain.handle('fs:rename', (_event, { distro = DEFAULT_DISTRO, sourcePath, newName }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.rename(agent, sourcePath, newName);
  if (!sourcePath || !newName) throw new Error('sourcePath and newName are required.');
  if (newName.includes('/') || newName.includes('\\') || newName === '.' || newName === '..') throw new Error('Invalid name.');
  const src = wslPathToWindowsFsPath(distro, sourcePath);
  const dstPath = path.posix.join(path.posix.dirname(sourcePath), newName);
  const dst = wslPathToWindowsFsPath(distro, dstPath);
  if (!safeStat(src)) throw new Error(`Source not found: ${sourcePath}`);
  if (safeStat(dst)) throw new Error(`Already exists: ${newName}`);
  fs.renameSync(src, dst);
  return { ok: true, path: dstPath };
});

ipcMain.handle('fs:delete', (_event, { distro = DEFAULT_DISTRO, targetPath }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.remove(agent, targetPath);
  if (!targetPath) throw new Error('targetPath is required.');
  const target = wslPathToWindowsFsPath(distro, targetPath);
  if (!safeStat(target)) throw new Error(`Target not found: ${targetPath}`);
  fs.rmSync(target, { recursive: true, force: false });
  return { ok: true };
});

ipcMain.handle('fs:reveal', async (_event, { distro = DEFAULT_DISTRO, targetPath }) => {
  if (!targetPath) throw new Error('targetPath is required.');
  if (isRemoteDistro(distro)) throw new Error(tr('remote.revealUnsupported'));
  const target = wslPathToWindowsFsPath(distro, targetPath);
  if (!safeStat(target)) throw new Error(`Target not found: ${targetPath}`);
  shell.showItemInFolder(target);
  return { ok: true };
});

// Two-digit zero-pad for the timestamp used in pasted-image filenames.
function pad2(n) { return String(n).padStart(2, '0'); }

// Save the clipboard's bitmap image as a PNG into the given WSL directory. Used by both the tree
// (explicit paste-to-save) and the terminal (so an AI CLI can reference the saved path). Returns the
// created file's WSL path so the renderer can refresh/insert it.
ipcMain.handle('fs:saveClipboardImage', (_event, { distro = DEFAULT_DISTRO, targetDirPath } = {}) => {
  if (!targetDirPath) throw new Error('targetDirPath is required.');
  const image = clipboard.readImage();
  if (image.isEmpty()) throw new Error('No image in clipboard.');
  const now = new Date();
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
  const base = `pasted-image-${stamp}`;
  const png = image.toPNG();
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.saveImage(agent, targetDirPath, png, base);
  const targetDir = wslPathToWindowsFsPath(distro, targetDirPath);
  const targetStat = safeStat(targetDir);
  if (!targetStat || !targetStat.isDirectory()) throw new Error(`Target directory not found: ${targetDirPath}`);

  // Exclusive create ('wx') so a name collision (or a symlink planted between check and write) can't
  // clobber an existing file; on EEXIST, try the next suffix.
  let name = `${base}.png`;
  for (let i = 1; ; i++) {
    try {
      fs.writeFileSync(path.join(targetDir, name), png, { flag: 'wx' });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      name = `${base}-${i}.png`;
    }
  }
  return { ok: true, name, path: path.posix.join(targetDirPath, name) };
});

ipcMain.handle('fs:copyExternal', (_event, { distro = DEFAULT_DISTRO, sourcePaths = [], targetDirPath }) => {
  const agent = remoteAgentFor(distro);
  if (agent) return remoteFs.copyExternal(agent, sourcePaths, targetDirPath, { shouldSkip: shouldSkipExternalPath, isAds: isNtfsAdsPath });
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) throw new Error('sourcePaths are required.');
  if (!targetDirPath) throw new Error('targetDirPath is required.');
  const targetDir = wslPathToWindowsFsPath(distro, targetDirPath);
  const targetStat = safeStat(targetDir);
  if (!targetStat || !targetStat.isDirectory()) throw new Error(`Target directory not found: ${targetDirPath}`);

  const result = { copied: [], skipped: [] };
  for (const sourcePath of sourcePaths) {
    // Explorer drags of browser-downloaded files also enumerate the file's NTFS Zone.Identifier
    // stream (Mark of the Web) as its own `name:Zone.Identifier` entry; ext4 has no ADS concept,
    // so copying it would materialize a junk file next to the real one. Exclude silently rather
    // than record a skip, so a real copy failure stays first in the reported skip list.
    if (isNtfsAdsPath(sourcePath)) continue;
    const sourceStat = safeStat(sourcePath);
    if (!sourceStat) {
      result.skipped.push({ source: sourcePath, reason: 'source not found' });
      continue;
    }
    const destination = path.join(targetDir, path.basename(sourcePath));
    copyRecursiveSafeSync(sourcePath, destination, result);
  }

  if (result.copied.length === 0 && result.skipped.length > 0) {
    const first = result.skipped[0];
    throw new Error(`No files were copied. First skipped item: ${first.source} (${first.reason})`);
  }

  return { ok: true, copied: result.copied, skipped: result.skipped };
});

ipcMain.handle('folder:pick', async (event) => {
  const { win, state } = getStateForWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: tr('dialog.openWorkspace'),
    defaultPath: getDefaultOpenWorkspacePath(localDistroOf(state.workspace.distro)),
    properties: ['openDirectory']
  });
  if (result.canceled || !result.filePaths[0]) return null;
  const selected = result.filePaths[0];
  const parsed = parseSelectedPath(selected);
  return { windowsPath: selected, wslPath: parsed.wslPath, distro: parsed.distro || localDistroOf(state.workspace.distro) };
});

// Fire-and-forget terminal channels resolve their view state leniently: closing a window tears
// views down asynchronously (viewState is unregistered, then webContents.close() runs the page
// teardown), and the closing renderer can still emit a resize/write/close. Dropping such a
// message is correct — throwing would surface an uncaught-exception dialog per tab.
const pendingTerminalStarts = new Map(); // `${viewId}/${termId}` -> token of a start waiting on secrets
ipcMain.on('terminal:start', async (event, { id, distro, wslPath, command = '', cwd = '' }) => {
  const state = viewState.get(event.sender.id);
  const win = state && state.winId != null ? BrowserWindow.fromId(state.winId) : null;
  if (!state || !win || win.isDestroyed()) return;
  // pty output goes to the VIEW's webContents (event.sender): it is the stable endpoint that
  // survives the tab being re-parented to another window mid-session.
  const wc = event.sender;
  const workspace = normalizeWorkspace({ distro, wslPath }, state.workspace);
  state.workspace = workspace;
  pushTabsState(win); // the tab label follows the applied workspace
  // The renderer starts a terminal only after a workspace switch is really applied (a rejected
  // dirty-tab discard never gets here), so THIS is where recents/lastWorkspace are recorded.
  rememberWorkspace(workspace);
  const existing = state.terminals.get(id);
  if (existing) {
    try { existing.kill(); } catch {}
  }
  // Repair the Wayland env first so CLIs in the shell (e.g. Claude Code) can read clipboard images.
  // `cwd` (the source pane's tracked cwd for splits / new tabs / restarts) is applied as a
  // best-effort `cd` on top of the workspace-root --cd, so a bad path lands at the root, not in an
  // error. The workspace itself is NOT changed by an inherited cwd.
  const launch = command ? `${command}; exec bash` : 'exec bash';
  // A remote workspace (distro `ssh:<host>`) runs its shell on the host in the workspace directory.
  // A local workspace mapped in settings `remoteTerminals` also runs its shell over ssh (prototype;
  // see remote-terminal.js). The WSLg fix is local-only; cwd reporting and the inherited cd work the
  // same remotely (the tracked cwd is then a remote path).
  let remote = null;
  let sshDistro = workspace.distro;
  if (isRemoteDistro(workspace.distro)) {
    const host = remoteHostOf(workspace.distro);
    if (!host) return;
    remote = { host, dir: workspace.wslPath };
    sshDistro = remoteSshDistro();
  } else {
    remote = findRemoteTerminal(readSettings().remoteTerminals, workspace);
  }
  const parts = remote ? [CWD_PROMPT_EXPORT] : [WSLG_WAYLAND_FIX, CWD_PROMPT_EXPORT];
  const cd = shellCdCommand(cwd);
  if (cd) parts.push(cd);
  parts.push(launch);
  const args = remote
    ? remoteTerminalArgs(sshDistro, remote, parts.join('; '))
    : ['-d', workspace.distro, '--cd', workspace.wslPath, '--exec', 'bash', '-lc', parts.join('; ')];
  wc.send('terminal:remote', { id, remote: !!remote });
  if (remote) wc.send('terminal:data', { id, data: `\x1b[90m[remote] ssh ${remote.host}${remote.dir ? `:${remote.dir}` : ''}\x1b[0m\r\n` });
  // ssh may need a local secret copy (ProxyCommand); right after app start, wait for its restore.
  // A newer start of this pane, or the view going away, meanwhile supersedes this one.
  let size = { cols: 100, rows: 30 };
  if (remote) {
    const token = { size: null };
    state.terminals.delete(id); // the old pty was killed above; nothing may resize it meanwhile
    pendingTerminalStarts.set(`${wc.id}/${id}`, token);
    await localSecretsReady;
    if (pendingTerminalStarts.get(`${wc.id}/${id}`) !== token) return;
    pendingTerminalStarts.delete(`${wc.id}/${id}`);
    if (wc.isDestroyed() || viewState.get(wc.id) !== state) return;
    if (token.size) size = token.size;
  } else {
    pendingTerminalStarts.delete(`${wc.id}/${id}`);
  }
  const ptyProc = pty.spawn('wsl.exe', args, {
    name: 'xterm-256color',
    cols: size.cols,
    rows: size.rows,
    cwd: os.homedir(),
    env: process.env
  });
  state.terminals.set(id, ptyProc);
  ptyProc.onData((data) => {
    if (state.terminals.get(id) !== ptyProc) return; // ignore output from a superseded pty
    if (!wc.isDestroyed()) wc.send('terminal:data', { id, data });
  });
  ptyProc.onExit(() => {
    if (state.terminals.get(id) !== ptyProc) return; // superseded by a newer pty for this id; ignore its late exit
    state.terminals.delete(id);
    if (!wc.isDestroyed()) {
      wc.send('terminal:data', { id, data: `\r\n\x1b[90m${tr('terminal.exited')}\x1b[0m\r\n` });
      wc.send('terminal:exit', { id });
    }
  });
});

ipcMain.on('terminal:write', (event, { id, data }) => {
  const state = viewState.get(event.sender.id);
  const ptyProc = state && state.terminals.get(id);
  if (ptyProc) {
    ptyProc.write(data);
  }
});

ipcMain.on('terminal:resize', (event, { id, cols, rows }) => {
  // A pane whose start is still waiting on secrets keeps the latest size for its spawn.
  const pending = pendingTerminalStarts.get(`${event.sender.id}/${id}`);
  if (pending) { if (cols && rows) pending.size = { cols, rows }; return; }
  const state = viewState.get(event.sender.id);
  const ptyProc = state && state.terminals.get(id);
  if (ptyProc && cols && rows) ptyProc.resize(cols, rows);
});

ipcMain.on('terminal:close', (event, { id }) => {
  pendingTerminalStarts.delete(`${event.sender.id}/${id}`); // a start still waiting on secrets is dropped
  const state = viewState.get(event.sender.id);
  if (!state) return;
  const ptyProc = state.terminals.get(id);
  if (ptyProc) {
    try { ptyProc.kill(); } catch {}
  }
  state.terminals.delete(id);
});

// --- Workspace secrets (src/secrets.js): stored encrypted under userData, handed to the terminal
// as the path of a tmpfs copy in WSL. The renderer only ever names a key; the workspace is always
// the sender view's own, so one view can't reach another workspace's secrets. ---
const secretsLib = require('./secrets');
const totp = require('./totp');
let secretStore = null;
function getSecretStore() {
  if (!secretStore) {
    secretStore = new secretsLib.SecretStore({
      dir: path.join(app.getPath('userData'), 'secrets'),
      encrypt: (s) => safeStorage.encryptString(s),
      decrypt: (b) => safeStorage.decryptString(b),
      available: () => safeStorage.isEncryptionAvailable()
    });
  }
  return secretStore;
}
const secretDistros = new Set();      // distros holding copies written this session (removed at quit)
const secretPaths = new Map();        // `${workspaceId}/${key}` -> WSL path of its copy
const restoredSecretWorkspaces = new Set(); // workspace ids whose copies were re-created this session
const secretPathKey = (ws, key) => `${secretsLib.workspaceId(ws)}/${key}`;
const pendingSecretWrites = new Set(); // in-flight copy writes (quit waits for them before cleanup)
let secretsClosing = false;           // set at quit: no new copies are written after cleanup starts

function runWsl(args, input, timeout = 15000) {
  return new Promise((resolve) => {
    let stdout = '';
    let done = false;
    const finish = (res) => { if (!done) { done = true; clearTimeout(timer); resolve(res); } };
    const child = require('child_process').spawn('wsl.exe', args, { windowsHide: true });
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ code: -1, stdout, error: 'timeout' }); }, timeout);
    const decoder = new (require('string_decoder').StringDecoder)('utf8'); // a character may span two chunks
    child.stdout.on('data', (d) => { stdout += decoder.write(d); });
    child.stderr.on('data', () => {});
    child.on('error', (error) => finish({ code: -1, stdout, error: error.message || String(error) }));
    child.on('close', (code) => finish({ code, stdout }));
    child.stdin.on('error', () => {});
    child.stdin.end(input || '');
  });
}

// The sender view's workspace. When the renderer says which workspace an action was started in
// (`expected`, e.g. the edit dialog), a mismatch — the view switched workspaces meanwhile — is
// refused, so one workspace's value is never saved into another.
function secretsWorkspaceFor(sender, expected = null) {
  const state = viewState.get(sender.id);
  const ws = state && state.workspace ? state.workspace : null;
  if (!ws) return null;
  if (expected && (expected.distro !== ws.distro || expected.wslPath !== ws.wslPath)) return null;
  return ws;
}

// Secret operations on one workspace run one at a time: a delete or edit must not overtake a copy
// still being written into WSL (which would leave a stale or deleted value readable there).
const secretLocks = new Map(); // workspace id -> tail of its operation chain
function withSecretLock(ws, fn) {
  const id = secretsLib.workspaceId(ws);
  const run = (secretLocks.get(id) || Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  secretLocks.set(id, tail);
  tail.then(() => { if (secretLocks.get(id) === tail) secretLocks.delete(id); });
  return run;
}

// A remote (ssh) workspace keeps its copies in the host's tmpfs, written by its agent (same layout
// as in WSL); the result is shaped like runWsl's so both paths share the checks below.
function remoteSecretOp(ws, op, args, timeoutMs) {
  return Promise.resolve()
    .then(() => remoteAgentFor(ws.distro).request(op, args, timeoutMs ? { timeoutMs } : undefined))
    .then((p) => ({ code: 0, stdout: typeof p === 'string' ? p : '' }), (e) => ({ code: -1, stdout: '', error: e.message || String(e) }));
}

async function materializeSecret(ws, key) {
  const store = getSecretStore();
  let value;
  try { value = store.get(ws, key); } catch { return { ok: false, error: 'decrypt' }; }
  if (value == null) return { ok: false, error: 'not-found' };
  if (secretsClosing) return { ok: false, error: 'closing' };
  const slug = secretsLib.workspaceSlug(ws);
  secretDistros.add(ws.distro);
  const write = isRemoteDistro(ws.distro)
    ? remoteSecretOp(ws, 'secret_put', { slug, key, b64: Buffer.from(value, 'utf8').toString('base64') })
    : runWsl(secretsLib.materializeArgs(ws.distro, slug, key), value);
  pendingSecretWrites.add(write);
  const res = await write;
  pendingSecretWrites.delete(write);
  const p = res.code === 0 ? secretsLib.parseMaterializedPath(res.stdout, slug, key) : null;
  if (!p) return { ok: false, error: res.error || `exit-${res.code}` };
  store.setMaterialized(ws, key, true);
  secretPaths.set(secretPathKey(ws, key), p);
  return { ok: true, path: p };
}

// True once the copy is gone (or never existed); false when WSL couldn't confirm the removal.
async function removeSecretCopy(ws, key) {
  const slug = secretsLib.workspaceSlug(ws);
  const res = isRemoteDistro(ws.distro)
    ? await remoteSecretOp(ws, 'secret_remove', { slug, key })
    : await runWsl(secretsLib.removeArgs(ws.distro, slug, key), '');
  if (res.code !== 0) return false;
  secretPaths.delete(secretPathKey(ws, key));
  return true;
}

// Files in the workspace's legacy `.credentials/` directory that could be imported.
async function importableCredentials(ws, existingKeys) {
  if (isRemoteDistro(ws.distro)) return { dir: null, names: [] }; // .credentials/ import is local-only
  const dir = wslPathToWindowsFsPath(ws.distro, path.posix.join(ws.wslPath, '.credentials'));
  try {
    const entries = await withTimeout(fs.promises.readdir(dir, { withFileTypes: true }), WSL_FS_TIMEOUT_MS, 'timeout');
    const described = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const st = safeStat(path.join(dir, e.name));
      if (st) described.push({ name: e.name, isFile: st.isFile(), size: st.size });
    }
    return { dir, names: secretsLib.importableEntries(described, existingKeys) };
  } catch {
    return { dir, names: [] };
  }
}

ipcMain.handle('secrets:list', async (event) => {
  const ws = secretsWorkspaceFor(event.sender);
  if (!ws) return { available: false, items: [], importable: [] };
  return withSecretLock(ws, () => listSecrets(ws));
});

// Once per workspace per app session (callers hold its secret lock).
async function restoreSecretCopies(ws) {
  const id = secretsLib.workspaceId(ws);
  if (restoredSecretWorkspaces.has(id)) return;
  restoredSecretWorkspaces.add(id);
  for (const item of getSecretStore().list(ws)) {
    if (item.materialized) await materializeSecret(ws, item.key);
  }
}

async function listSecrets(ws) {
  const store = getSecretStore();
  // First open of this workspace in this app session: re-create the copies that were handed out
  // before, at the same fixed paths, so a path given to a CLI earlier keeps working.
  const share = await syncSecrets(ws);
  await restoreSecretCopies(ws);
  // `otp`: the value is an otpauth://totp URI, so the panel offers its current MFA code (src/totp.js).
  const otpKeys = store.keysWhere(ws, totp.isOtpauth);
  const items = store.list(ws).map((i) => ({ key: i.key, path: secretPaths.get(secretPathKey(ws, i.key)) || null, otp: otpKeys.has(i.key) }));
  const { names } = await importableCredentials(ws, items.map((i) => i.key));
  const cfg = readSettings().secretSync || {};
  return {
    available: safeStorage.isEncryptionAvailable(),
    items,
    importable: names,
    share,
    sync: { folder: typeof cfg.folder === 'string' ? cfg.folder : null, hasPassphrase: typeof cfg.passphrase === 'string' }
  };
}

// The current MFA code of a secret holding an otpauth://totp URI; the URI itself stays in main.
ipcMain.handle('secrets:otp', (event, { key, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(key)) return { ok: false, error: 'not-found' };
  let value;
  try { value = getSecretStore().get(ws, key); } catch { return { ok: false, error: 'decrypt' }; }
  if (value == null) return { ok: false, error: 'not-found' };
  const res = totp.totpCode(value);
  return res ? { ok: true, ...res } : { ok: false, error: 'not-otp' };
});

ipcMain.handle('secrets:get', (event, { key, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(key)) return { ok: false, error: 'not-found' };
  try {
    const value = getSecretStore().get(ws, key);
    return value == null ? { ok: false, error: 'not-found' } : { ok: true, value };
  } catch {
    return { ok: false, error: 'decrypt' };
  }
});

ipcMain.handle('secrets:set', async (event, { key, value, previousKey = null, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws) return { ok: false, error: 'no-workspace' };
  return withSecretLock(ws, async () => {
    const res = await setSecret(ws, { key, value, previousKey });
    if (res.ok) await syncSecrets(ws);
    return res;
  });
});

async function setSecret(ws, { key, value, previousKey }) {
  const store = getSecretStore();
  const prev = secretsLib.isValidKey(previousKey) ? previousKey : null;
  // A rename of a handed-out secret removes the old copy BEFORE the entry changes: if WSL can't
  // remove it, nothing is renamed, so no plaintext copy is left without an entry managing it.
  if (prev && prev !== key && store.list(ws).some((i) => i.key === prev && i.materialized)) {
    const check = store.validate(ws, { key, value, previousKey: prev });
    if (!check.ok) return check;
    if (!(await removeSecretCopy(ws, prev))) return { ok: false, error: 'remove-failed' };
  }
  const res = store.set(ws, { key, value, previousKey: prev });
  if (!res.ok) return res;
  // A copy already handed out follows the edit (a renamed one appears at its new path).
  if (res.materialized) {
    const m = await materializeSecret(ws, key);
    if (!m.ok) {
      queueCopyUpdate(ws, key); // retried on the next sync/list, so a stale copy doesn't stay readable
      return { ok: true, warning: m.error };
    }
  }
  return { ok: true };
}

ipcMain.handle('secrets:delete', async (event, { key, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(key)) return { ok: false };
  return withSecretLock(ws, async () => {
    // The copy goes first (a copy may exist from an earlier session too): if WSL can't remove it,
    // the entry is kept so the plaintext copy is never left behind unmanaged.
    if (!(await removeSecretCopy(ws, key))) return { ok: false, error: 'remove-failed' };
    getSecretStore().remove(ws, key);
    await syncSecrets(ws);
    return { ok: true };
  });
});

// A row dragged to another place in the panel: in front of `beforeKey`, or last when that is null.
ipcMain.handle('secrets:move', async (event, { key, beforeKey = null, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(key) || (beforeKey !== null && !secretsLib.isValidKey(beforeKey))) return { ok: false, error: 'not-found' };
  return withSecretLock(ws, () => {
    try {
      const keys = getSecretStore().move(ws, key, beforeKey);
      return keys ? { ok: true, keys } : { ok: false, error: 'not-found' };
    } catch (e) {
      return { ok: false, error: e.code || 'write-failed' };
    }
  });
});

// --- Sharing secrets between PCs through a synced folder (src/secret-sync.js) ---
// settings.json `secretSync`: { folder, passphrase } — the passphrase is kept DPAPI-encrypted.
// A workspace is shared under a name (kept in its local store); the file `<folder>/<name>.wbsecrets`
// is merged with the local entries on every list and after every change.
const secretSync = require('./secret-sync');
const shareStatus = new Map(); // workspace id -> last sync result, shown in the panel
const pendingCopyUpdates = new Map(); // workspace id -> keys whose copy a sync couldn't update yet

function secretSyncConfig() {
  const cfg = readSettings().secretSync || {};
  if (typeof cfg.folder !== 'string' || typeof cfg.passphrase !== 'string') return null;
  try {
    return { folder: cfg.folder, passphrase: safeStorage.decryptString(Buffer.from(cfg.passphrase, 'base64')) };
  } catch {
    return null;
  }
}

function readShareFile(file) {
  try { return { raw: fs.readFileSync(file, 'utf8') }; } catch (e) {
    return e && e.code === 'ENOENT' ? { raw: null } : { error: 'read-failed' };
  }
}

function queueCopyUpdate(ws, key) {
  const id = secretsLib.workspaceId(ws);
  pendingCopyUpdates.set(id, (pendingCopyUpdates.get(id) || new Set()).add(key));
}

// Bring handed-out copies in line with the store: rewrite those whose value changed (`changed`, plus
// any update that failed before) and remove those of keys deleted elsewhere. What fails now stays
// pending — updates in memory (copies are re-created from current values at the next start anyway),
// removals in the store (they must survive a restart). Returns whether anything is still pending.
async function flushSecretCopies(ws, changed = []) {
  const store = getSecretStore();
  const id = secretsLib.workspaceId(ws);
  const pending = pendingCopyUpdates.get(id) || new Set();
  for (const key of changed) pending.add(key);
  for (const key of [...pending]) {
    const item = store.list(ws).find((i) => i.key === key);
    if (!item || !item.materialized || (await materializeSecret(ws, key)).ok) pending.delete(key);
  }
  if (pending.size) pendingCopyUpdates.set(id, pending); else pendingCopyUpdates.delete(id);
  for (const key of store.pendingRemovals(ws)) {
    if (store.has(ws, key) || (await removeSecretCopy(ws, key))) store.clearPendingRemoval(ws, key);
  }
  return pending.size > 0 || store.pendingRemovals(ws).length > 0;
}

// Merge the workspace's local entries with its shared file and write back what changed on either
// side, then bring the handed-out copies in line. Callers hold the workspace's secret lock.
// Returns the status shown in the panel, or null when the workspace isn't shared. Never throws.
async function syncSecrets(ws) {
  const store = getSecretStore();
  const name = store.shareName(ws);
  const id = secretsLib.workspaceId(ws);
  if (!name) { shareStatus.delete(id); await flushSecretCopies(ws); return null; }
  const status = (extra) => { const s = { name, at: Date.now(), ...extra }; shareStatus.set(id, s); return s; };
  const cfg = secretSyncConfig();
  let res = { ok: false, error: 'not-configured' };
  if (cfg && !safeStorage.isEncryptionAvailable()) res = { ok: false, error: 'unavailable' };
  else if (cfg && !safeStat(cfg.folder)) res = { ok: false, error: 'folder-missing' };
  else if (cfg) {
    res = secretSync.syncWorkspaceFile({
      store, ws, name, passphrase: cfg.passphrase, file: path.join(cfg.folder, secretSync.shareFileName(name))
    });
  }
  // Even when only the write back failed: the local entries were already updated.
  const copiesPending = await flushSecretCopies(ws, res.changed || []);
  if (!res.ok) return status({ ok: false, error: res.error });
  if (copiesPending) return status({ ok: false, error: 'copy-failed' });
  return status({ ok: true, pulled: res.changed.length + res.removed.length });
}

ipcMain.handle('secrets:chooseSyncFolder', async (event) => {
  const win = windowForSender(event.sender);
  if (!win) return { ok: false };
  const cfg = readSettings().secretSync || {};
  const res = await dialog.showOpenDialog(win, {
    title: tr('secrets.syncFolderTitle'),
    defaultPath: typeof cfg.folder === 'string' ? cfg.folder : undefined,
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false };
  writeSettings({ secretSync: { ...cfg, folder: res.filePaths[0] } });
  return { ok: true, folder: res.filePaths[0] };
});

// Whether `<folder>/<name>.wbsecrets` exists: then the passphrase is checked against it, otherwise
// the renderer asks for it twice (it becomes the passphrase of a new shared file).
ipcMain.handle('secrets:shareExists', (event, { name } = {}) => {
  const cfg = readSettings().secretSync || {};
  if (!secretSync.isValidShareName(name) || typeof cfg.folder !== 'string') return { exists: false };
  return { exists: !!safeStat(path.join(cfg.folder, secretSync.shareFileName(name))) };
});

ipcMain.handle('secrets:setPassphrase', (event, { passphrase, name = null } = {}) => {
  if (typeof passphrase !== 'string' || passphrase.length < secretSync.MIN_PASSPHRASE) return { ok: false, error: 'weak-passphrase' };
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'unavailable' };
  const cfg = readSettings().secretSync || {};
  if (secretSync.isValidShareName(name) && typeof cfg.folder === 'string') {
    const read = readShareFile(path.join(cfg.folder, secretSync.shareFileName(name)));
    if (read.error) return { ok: false, error: read.error };
    if (read.raw != null) {
      try { secretSync.decryptBundle(passphrase, name, read.raw); } catch (e) { return { ok: false, error: e.code || 'bad-format' }; }
    }
  }
  writeSettings({ secretSync: { ...cfg, passphrase: safeStorage.encryptString(passphrase).toString('base64') } });
  return { ok: true };
});

ipcMain.handle('secrets:share', async (event, { name, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws) return { ok: false, error: 'no-workspace' };
  if (!secretSync.isValidShareName(name)) return { ok: false, error: 'invalid-share-name' };
  return withSecretLock(ws, async () => {
    const store = getSecretStore();
    const prev = store.shareName(ws);
    store.setShareName(ws, name);
    const res = await syncSecrets(ws);
    // A file this PC can't read (wrong passphrase, not ours) isn't joined: nothing was merged.
    if (!res.ok && ['bad-passphrase', 'bad-format', 'newer-format'].includes(res.error)) {
      store.setShareName(ws, prev);
      shareStatus.delete(secretsLib.workspaceId(ws));
      return { ok: false, error: res.error };
    }
    return res;
  });
});

ipcMain.handle('secrets:unshare', async (event, { workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws) return { ok: false };
  return withSecretLock(ws, () => {
    getSecretStore().setShareName(ws, null);
    shareStatus.delete(secretsLib.workspaceId(ws));
    return { ok: true };
  });
});

ipcMain.handle('secrets:syncNow', async (event, { workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws) return { ok: false, error: 'no-workspace' };
  return withSecretLock(ws, async () => (await syncSecrets(ws)) || { ok: false, error: 'not-shared' });
});

// The panel's ☁ button: a native menu; a click sends the action back to the renderer, which runs
// the prompts (folder, passphrase, name) and calls the handlers above.
ipcMain.on('secrets:shareMenu', (event, { x = 0, y = 0 } = {}) => {
  const win = windowForSender(event.sender);
  const ws = secretsWorkspaceFor(event.sender);
  if (!win || !ws) return;
  const wc = event.sender;
  const send = (action) => { if (!wc.isDestroyed()) wc.send('secrets:shareAction', { action }); };
  const name = getSecretStore().shareName(ws);
  const cfg = readSettings().secretSync || {};
  const items = name
    ? [
      { label: tr('secrets.sharedAs').replace('{name}', name), enabled: false },
      { label: tr('secrets.syncNow'), click: () => send('sync') },
      { label: tr('secrets.unshare'), click: () => send('unshare') }
    ]
    : [{ label: tr('secrets.share'), click: () => send('share') }];
  items.push(
    { type: 'separator' },
    { label: `${tr('secrets.syncFolder')}: ${typeof cfg.folder === 'string' ? cfg.folder : tr('secrets.syncFolderNone')}`, enabled: false },
    { label: tr('secrets.changeSyncFolder'), click: () => send('folder') },
    { label: tr('secrets.setPassphrase'), click: () => send('passphrase') }
  );
  Menu.buildFromTemplate(items).popup({ window: win, x: Math.round(x), y: Math.round(y) + TABSTRIP_H });
});

ipcMain.handle('secrets:insertPath', async (event, { key, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(key)) return { ok: false, error: 'not-found' };
  return withSecretLock(ws, () => materializeSecret(ws, key));
});

// Pasting the VALUE puts it into the terminal (and so into whatever the CLI sends on, plus the
// scrollback) — a deliberate, confirmed choice; the path is the default.
ipcMain.handle('secrets:pasteValue', async (event, { key, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  const win = windowForSender(event.sender);
  if (!ws || !win || !secretsLib.isValidKey(key)) return { ok: false };
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [tr('secrets.pasteValueConfirm'), tr('prompt.cancel')],
    defaultId: 1,
    cancelId: 1,
    message: tr('secrets.pasteValueTitle').replace('{key}', key),
    detail: tr('secrets.pasteValueDetail')
  });
  if (response !== 0) return { ok: false };
  try {
    const value = getSecretStore().get(ws, key);
    return value == null ? { ok: false } : { ok: true, value };
  } catch {
    return { ok: false };
  }
});

// Import the workspace's `.credentials/` files, then ask whether to delete the plaintext originals.
ipcMain.handle('secrets:import', async (event) => {
  const ws = secretsWorkspaceFor(event.sender);
  const win = windowForSender(event.sender);
  if (!ws || !win) return { ok: false };
  const store = getSecretStore();
  if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: 'unavailable' };
  const { dir, imported: importedItems } = await withSecretLock(ws, async () => {
    const found = await importableCredentials(ws, store.list(ws).map((i) => i.key));
    const done = [];
    for (const name of found.names) {
      try {
        // Text only: a file that isn't valid UTF-8 is skipped (decoding would alter its bytes).
        const bytes = fs.readFileSync(path.join(found.dir, name));
        const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const res = store.set(ws, { key: name, value });
        if (!res.ok) continue;
        done.push({ name, bytes });
        // It took over a copy still handed out (pending removal): rewrite it with the imported value.
        if (res.materialized && !(await materializeSecret(ws, name)).ok) queueCopyUpdate(ws, name);
      } catch {}
    }
    if (done.length) await syncSecrets(ws);
    return { dir: found.dir, imported: done };
  });
  const imported = importedItems.map((i) => i.name);
  if (!imported.length) return { ok: true, imported: [], deleted: false };
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    buttons: [tr('secrets.importDelete'), tr('secrets.importKeep')],
    defaultId: 0,
    cancelId: 1,
    message: tr('secrets.importDone').replace('{n}', String(imported.length)),
    detail: `${tr('secrets.importDeleteDetail')}\n\n${imported.map((n) => `.credentials/${n}`).join('\n')}`
  });
  let deleted = false;
  if (response === 0) {
    // Only an original that still holds exactly what was imported is deleted (one edited while the
    // dialog was open keeps its newer value on disk).
    for (const { name, bytes } of importedItems) {
      try {
        const file = path.join(dir, name);
        if (fs.readFileSync(file).equals(bytes)) fs.unlinkSync(file);
      } catch {}
    }
    try { fs.rmdirSync(dir); } catch {} // only when it is now empty
    deleted = true;
  }
  return { ok: true, imported, deleted };
});

// The terminal strip's key button: insert a secret's path (or, confirmed, its value) into the
// focused pane. Clicking sends the choice back; the renderer then calls insertPath / pasteValue.
// --- Task panels (src/tasks.js, issue #127): GitHub / GitLab / Backlog / Slack tasks of the user, beside
// the editor. Settings are per workspace (like its secrets); the token is a secret of that
// workspace, read here by key name — the renderer never sees its value. ---
const tasksLib = require('./tasks');
const slackTasksLib = require('./slack-tasks');
const taskView = require('./task-view');
const TASK_PROVIDERS = ['github', 'gitlab', 'backlog', 'slack'];
const tasksSettingsKey = (ws) => `${ws.distro}:${ws.wslPath}`;
function readTaskConfig(ws) {
  return tasksLib.normalizeConfig((readSettings().tasks || {})[tasksSettingsKey(ws)]);
}
function taskToken(ws, tokenKey) {
  let value;
  try { value = getSecretStore().get(ws, tokenKey); } catch { throw new tasksLib.TaskError('decrypt'); }
  if (value == null || !value.trim()) throw new tasksLib.TaskError('no-token');
  return value.trim();
}
const taskResult = (promise) => promise.then((data) => ({ ok: true, ...data }),
  (err) => ({ ok: false, error: (err && err.code) || 'network' }));

// The lists the panels show, as files an agent in the terminal can read (src/task-export.js).
// Best-effort and never awaited by a panel: a failure only leaves the previous file. A local distro
// that isn't running is left alone by a write (wsl.exe would start it, every 5 minutes), and one
// workspace's writes and removals run one at a time, in the order asked.
const taskExport = require('./task-export');
const taskExportQueues = new Map(); // workspace id -> tail of its operation chain
const taskConfigGen = new Map();    // `${workspace id}/${panel id}` -> count of that panel's settings changes this session
let taskFetchSeq = 0;               // order in which the fetches were started
const taskExported = new Map();     // `${workspace id}/${file}` -> seq of the fetch last written
const taskExportPaths = new Map();  // `${workspace id}/${file}` -> the file's path in the distro, as the write printed it
function queueTaskExport(ws, argsFor, { onlyRunning = true } = {}) {
  if (!ws || isRemoteDistro(ws.distro) || secretsClosing) return;
  const id = secretsLib.workspaceId(ws);
  const run = async () => {
    // At quit only the removals still queued run (the quit waits for them): a write can wait
    // for the next start, a removal skipped would leave its file there for good.
    if (onlyRunning && secretsClosing) return;
    if (onlyRunning) {
      const running = diskStats.parseRunningDistros(await runWslQuick(diskStats.RUNNING_ARGS)).map((d) => d.toLowerCase());
      if (!running.includes(String(ws.distro).toLowerCase())) return;
    }
    const made = argsFor();
    if (!made) return;
    const { args, input = '', onWritten = null } = made;
    const res = await runWsl(args, input);
    if (res.code === 0 && onWritten) onWritten(res.stdout);
  };
  const tail = (taskExportQueues.get(id) || Promise.resolve()).then(run).catch(() => {});
  taskExportQueues.set(id, tail);
  tail.then(() => { if (taskExportQueues.get(id) === tail) taskExportQueues.delete(id); });
}
// `started`: { gen, seq } taken when the fetch began. A list is written only for the settings it
// was fetched with (a change since — even to the same values again — means the renderer dropped
// it), and never over the list of a fetch started after it.
function exportTaskList(ws, panel, data, started) {
  const file = taskExport.exportFileName(panel.id);
  if (!file) return;
  const id = secretsLib.workspaceId(ws);
  const current = () => (taskConfigGen.get(`${id}/${panel.id}`) || 0) === started.gen && !((taskExported.get(`${id}/${file}`) || 0) > started.seq);
  if (!current()) return;
  const input = taskExport.snapshot({ ws, panel, items: data.items, truncated: data.truncated });
  queueTaskExport(ws, () => {
    if (!current()) return null;
    // Counted as written only once it is: after a failed write an older list may still land.
    const slug = secretsLib.workspaceSlug(ws);
    const onWritten = (stdout) => {
      taskExported.set(`${id}/${file}`, started.seq);
      const written = taskExport.parseWrittenPath(stdout, slug, file);
      if (written) taskExportPaths.set(`${id}/${file}`, written); else taskExportPaths.delete(`${id}/${file}`);
    };
    return { args: taskExport.writeArgs(ws.distro, slug, file), input, onWritten };
  });
}
// After a settings change: the file of a panel that is gone, or whose settings changed (its list
// belongs to the old ones), must not stay behind as if current. `before`: the settings replaced.
// This one starts a stopped distro: it follows a change the user just made, and a removal that
// was skipped would leave the file there for good.
function pruneTaskExports(ws, before, provider) {
  const id = secretsLib.workspaceId(ws);
  const old = new Map(taskView.panelList(before).map((p) => [p.id, JSON.stringify(p.cfg)]));
  // The panels this change touched — gone, other settings, or of the provider just saved (saved
  // again as they were, their lists are still loaded anew): a fetch of theirs still under way is
  // not written. The other panels' fetches are.
  const same = new Set(taskView.panelList(readTaskConfig(ws)).filter((p) => old.get(p.id) === JSON.stringify(p.cfg)).map((p) => p.id));
  for (const p of taskView.panelList(before)) {
    if (!same.has(p.id) || p.provider === provider) taskConfigGen.set(`${id}/${p.id}`, (taskConfigGen.get(`${id}/${p.id}`) || 0) + 1);
  }
  queueTaskExport(ws, () => {
    const keep = taskView.panelList(readTaskConfig(ws))
      .filter((p) => old.get(p.id) === JSON.stringify(p.cfg))
      .map((p) => taskExport.exportFileName(p.id)).filter(Boolean);
    // The files about to go are no longer "written" (tasks:exportPath hands out only those that are).
    for (const key of [...taskExportPaths.keys()]) {
      if (key.startsWith(`${id}/`) && !keep.includes(key.slice(id.length + 1))) taskExportPaths.delete(key);
    }
    return { args: taskExport.pruneArgs(ws.distro, secretsLib.workspaceSlug(ws), keep) };
  }, { onlyRunning: false });
}

ipcMain.handle('tasks:getConfig', (event) => {
  const ws = secretsWorkspaceFor(event.sender);
  if (!ws) return { config: tasksLib.normalizeConfig(null), secretKeys: [] };
  return { config: readTaskConfig(ws), secretKeys: getSecretStore().list(ws).map((i) => i.key) };
});

// `target` (Backlog only): the panel id of the space being edited or removed; none = add a space.
ipcMain.handle('tasks:setConfig', async (event, { provider, value = null, workspace = null, target = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !TASK_PROVIDERS.includes(provider)) return { ok: false, error: 'workspace' };
  let before = readTaskConfig(ws);
  let res = tasksLib.applyConfigChange(before, provider, value, target);
  if (res.error) return { ok: false, error: res.error };
  // A self-managed GitLab: the secret would go to a host typed in the dialog. Asked here, in a
  // dialog of main's own, whenever that secret and host were not already saved together.
  if (provider === 'gitlab' && tasksLib.gitlabNeedsConfirm(before.gitlab, res.config.gitlab)) {
    const asked = res.config.gitlab;
    const win = windowForSender(event.sender);
    const opts = {
      type: 'warning',
      buttons: [tr('tasks.gitlabConfirmSend'), tr('prompt.cancel')],
      defaultId: 1,
      cancelId: 1,
      message: tr('tasks.gitlabConfirmTitle').replace('{host}', asked.host),
      detail: tr('tasks.gitlabConfirmDetail').replace('{key}', asked.tokenKey).replace('{host}', asked.host)
    };
    const { response } = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (response !== 0) return { ok: false, error: 'cancelled' };
    // The settings may have changed while the question was up: apply to what they are now, and
    // save only what was agreed to.
    before = readTaskConfig(ws);
    res = tasksLib.applyConfigChange(before, provider, value, target);
    if (res.error) return { ok: false, error: res.error };
    if (!res.config.gitlab || res.config.gitlab.host !== asked.host || res.config.gitlab.tokenKey !== asked.tokenKey) return { ok: false, error: 'invalid' };
  }
  const all = { ...(readSettings().tasks || {}) };
  const entry = {};
  if (res.config.github) entry.github = res.config.github;
  if (res.config.gitlab) entry.gitlab = res.config.gitlab;
  if (res.config.backlog.length) entry.backlog = res.config.backlog;
  if (res.config.slack) entry.slack = res.config.slack;
  if (Object.keys(entry).length) all[tasksSettingsKey(ws)] = entry; else delete all[tasksSettingsKey(ws)];
  if (!writeSettings({ tasks: all })) return { ok: false, error: 'save-failed' };
  pruneTaskExports(ws, before, provider);
  return { ok: true, config: readTaskConfig(ws) };
});

// A view's count of new or updated tasks, shown on its tab.
ipcMain.on('tasks:unread', (event, { count } = {}) => {
  const state = viewState.get(event.sender.id);
  if (!state) return;
  const n = Number.isFinite(count) ? Math.max(0, Math.min(9999, Math.floor(count))) : 0;
  if ((state.taskUnread || 0) === n) return;
  state.taskUnread = n;
  const win = state.winId != null ? BrowserWindow.fromId(state.winId) : null;
  if (win) pushTabsState(win);
});

// `panel`: a panel id of task-view's panelList ('github', 'gitlab', 'backlog:<space>.<domain>', 'slack').
ipcMain.handle('tasks:list', (event, { panel, workspace = null, fresh = false } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || typeof panel !== 'string') return { ok: false, error: 'workspace' };
  const found = taskView.panelList(readTaskConfig(ws)).find((p) => p.id === panel);
  if (!found) return { ok: false, error: 'not-configured' };
  const { provider, cfg } = found;
  const started = { gen: taskConfigGen.get(`${secretsLib.workspaceId(ws)}/${panel}`) || 0, seq: ++taskFetchSeq };
  return taskResult((async () => {
    const token = taskToken(ws, cfg.tokenKey);
    const data = await (provider === 'github' ? tasksLib.fetchGithubTasks({ token, repos: cfg.repos, issues: cfg.issues !== false, drafts: cfg.drafts !== false })
      : provider === 'gitlab' ? tasksLib.fetchGitlabTasks({ token, host: cfg.host, hideReviewed: cfg.hideReviewed === true })
        : provider === 'slack' ? slackTasksLib.fetchSlackTasks({ secret: token, channels: cfg.channels, fresh: fresh === true })
          : tasksLib.fetchBacklogTasks({ apiKey: token, space: cfg.space, domain: cfg.domain, projects: cfg.projects, watching: cfg.watching !== false, fresh: fresh === true }));
    exportTaskList(ws, found, data, started);
    return data;
  })());
});

// The panel header's →: where the panel's list is written (src/task-export.js), once the writes
// under way are done — so the path handed to an agent names a file that is there.
ipcMain.handle('tasks:exportPath', async (event, { panel, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || typeof panel !== 'string') return { ok: false, error: 'workspace' };
  if (isRemoteDistro(ws.distro)) return { ok: false, error: 'export-remote' };
  const id = secretsLib.workspaceId(ws);
  const file = taskExport.exportFileName(panel);
  if (!file) return { ok: false, error: 'invalid' };
  // Whatever was queued meanwhile too (a settings change in another window removes files).
  for (let i = 0; i < 20 && taskExportQueues.has(id); i++) await taskExportQueues.get(id);
  if (taskExportQueues.has(id)) return { ok: false, error: 'export-missing' };
  if (!taskView.panelList(readTaskConfig(ws)).some((p) => p.id === panel)) return { ok: false, error: 'not-configured' };
  // Written this session, and not removed since by a settings change (pruneTaskExports).
  const filePath = taskExportPaths.get(`${id}/${file}`);
  return filePath ? { ok: true, path: filePath } : { ok: false, error: 'export-missing' };
});

// Settings dialog: the owners (account + organizations) and an owner's repositories for a token
// the user picked but hasn't saved yet.
ipcMain.handle('tasks:githubOwners', (event, { tokenKey, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(tokenKey)) return { ok: false, error: 'workspace' };
  return taskResult((async () => tasksLib.fetchGithubOwners({ token: taskToken(ws, tokenKey) }))());
});

// Settings dialog: a Backlog space's projects, for a key and space picked but not saved yet.
ipcMain.handle('tasks:backlogProjects', (event, { tokenKey, space, domain, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(tokenKey)) return { ok: false, error: 'workspace' };
  return taskResult((async () => ({ projects: await tasksLib.fetchBacklogProjects({ apiKey: taskToken(ws, tokenKey), space, domain }) }))());
});

// Settings dialog: the channels the user is in, for a Slack secret picked but not saved yet.
ipcMain.handle('tasks:slackChannels', (event, { tokenKey, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(tokenKey)) return { ok: false, error: 'workspace' };
  return taskResult((async () => slackTasksLib.fetchSlackChannels({ secret: taskToken(ws, tokenKey) }))());
});

ipcMain.handle('tasks:githubRepos', (event, { tokenKey, owner, login, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || !secretsLib.isValidKey(tokenKey)) return { ok: false, error: 'workspace' };
  return taskResult((async () => ({ repos: await tasksLib.fetchGithubRepos({ token: taskToken(ws, tokenKey), owner, login }) }))());
});

// --- Task reminders: a time set on a task; when it comes, the window of that workspace comes to
// the front (kept on top until the reminder is dealt with) and its view shows what is due. ---
const taskRemindersLib = require('./task-reminders');
const { randomUUID } = require('crypto');
const reminderAlerted = new Set(); // alertKeys alerted this session (a restart alerts what is still due)
const reminderPins = new Map();    // view id showing a due dialog -> the alertKeys it shows
const reminderSent = new Map();    // alertKey -> when it was sent to a view, until that view shows it
const readReminders = () => taskRemindersLib.normalize(readSettings().taskReminders);

// The views of a workspace (settings key) whose panels are up (they asked for its reminders),
// front-most window first and its active tab first.
function reminderViewsFor(wsKey) {
  const out = [];
  for (const winId of windowFocusOrder) {
    const ws = windowState.get(winId);
    if (!ws) continue;
    const ids = [...ws.tabs].sort((a, b) => (b === ws.activeId) - (a === ws.activeId));
    for (const id of ids) {
      const state = viewState.get(id);
      if (!state || !state.workspace || state.view.webContents.isDestroyed() || state.view.webContents.isCrashed()) continue;
      const key = tasksSettingsKey(state.workspace);
      if (key === wsKey && state.remindersWs === key) out.push({ id, state });
    }
  }
  return out;
}

function sendRemindersChanged(wsKey) {
  for (const state of viewState.values()) {
    if (state.workspace && tasksSettingsKey(state.workspace) === wsKey && !state.view.webContents.isDestroyed()) state.view.webContents.send('tasks:remindersChanged');
  }
}

// The view no longer shows a due dialog; `rearm`: what it showed alerts again.
function dropReminderPin(viewId, rearm = false) {
  const keys = reminderPins.get(viewId);
  if (!keys) return;
  reminderPins.delete(viewId);
  if (rearm) for (const k of keys) reminderAlerted.delete(k);
  syncReminderPins();
}

// A window stays on top while one of its tabs shows a due dialog (tabs closed or moved meanwhile
// are accounted for on every check).
function syncReminderPins() {
  // A view gone, or whose page crashed, no longer shows its dialog.
  // Its tab closed or its page crashed before the user acted: what it showed alerts again.
  for (const [id, keys] of [...reminderPins]) {
    const state = viewState.get(id);
    const wc = state && state.view.webContents;
    if (wc && !wc.isDestroyed() && !wc.isCrashed()) continue;
    reminderPins.delete(id);
    for (const k of keys) reminderAlerted.delete(k);
  }
  for (const win of BrowserWindow.getAllWindows()) {
    const ws = windowState.get(win.id);
    if (!ws || win.isDestroyed()) continue;
    // Only while that tab is in front: the dialog (and its Close) are out of sight otherwise.
    const pinned = reminderPins.has(ws.activeId);
    if (win.isAlwaysOnTop() !== pinned) win.setAlwaysOnTop(pinned);
    if (!pinned) win.flashFrame(false);
  }
}

function checkReminders() {
  syncReminderPins();
  const list = readReminders();
  const now = Date.now();
  // Sent and not answered within a minute (the view went away, or couldn't show it): send again.
  for (const [k, at] of [...reminderSent]) if (now - at > 60 * 1000) reminderSent.delete(k);
  const skip = new Set([...reminderAlerted, ...reminderSent.keys()]);
  const due = taskRemindersLib.dueToAlert(list, now, skip);
  for (const wsKey of new Set(due.map((r) => r.ws))) {
    // No view of that workspace with its panels up: it alerts once there is one. A view already
    // showing a due dialog gets it; the view raises its window only once it shows the dialog
    // (tasks:reminderShown).
    const views = reminderViewsFor(wsKey);
    const target = views.find((v) => reminderPins.has(v.id)) || views[0];
    if (!target) continue;
    // What is newly due; the view adds it to a dialog already open.
    const items = due.filter((r) => r.ws === wsKey);
    for (const r of items) reminderSent.set(taskRemindersLib.alertKey(r), now);
    target.state.view.webContents.send('tasks:reminderDue', items);
  }
}
app.whenReady().then(() => {
  const timer = setInterval(checkReminders, 15 * 1000);
  if (timer.unref) timer.unref();
  powerMonitor.on('resume', checkReminders);
});

// `applied`: asked as the view's workspace is (re)applied, a reload included — no due dialog is up
// there then.
ipcMain.handle('tasks:reminders', (event, { applied = false, workspace = null } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws) return null; // another workspace than the one asked about: nothing to go by
  const state = viewState.get(event.sender.id);
  if (applied === true && state) {
    state.remindersWs = tasksSettingsKey(ws); // its panels are up: it can show what is due
    // A dialog it showed is gone with the reload: what it showed unanswered alerts again.
    dropReminderPin(event.sender.id, true);
  }
  setImmediate(checkReminders);
  return taskRemindersLib.forWorkspace(readReminders(), tasksSettingsKey(ws));
});

// `at`: epoch ms, or null to remove the task's reminder. `expectRid`: act only while the reminder
// is still the one shown (a due dialog may be stale: set anew in another view meanwhile).
ipcMain.handle('tasks:setReminder', (event, { workspace = null, panel, panelTitle, id, title, url, at = null, expectRid } = {}) => {
  const ws = secretsWorkspaceFor(event.sender, workspace);
  if (!ws || typeof panel !== 'string' || id == null) return { ok: false, error: 'workspace' };
  const wsKey = tasksSettingsKey(ws);
  const list = readReminders();
  const sameTask = (r) => r.ws === wsKey && r.panel === panel && r.id === String(id);
  const current = list.find(sameTask);
  // `expectRid` null: the dialog was opened on a task without a reminder.
  if (expectRid !== undefined && (current ? current.rid : null) !== expectRid) return { ok: true, stale: true, reminders: taskRemindersLib.forWorkspace(list, wsKey) };
  if (at != null && !current && list.length >= taskRemindersLib.MAX) return { ok: false, error: 'reminder-full' };
  const next = taskRemindersLib.setReminder(list, { ws: wsKey, panel, panelTitle, id, title, url, at, rid: randomUUID() });
  if (at != null && !next.some(sameTask)) return { ok: false, error: 'invalid' };
  if (!writeSettings({ taskReminders: next })) return { ok: false, error: 'save-failed' };
  // Set anew (even to a time it had before): it alerts again.
  const taskPrefix = `${taskRemindersLib.key({ ws: wsKey, panel, id: String(id) })}\n`;
  for (const k of [...reminderAlerted]) if (k.startsWith(taskPrefix)) reminderAlerted.delete(k);
  sendRemindersChanged(wsKey);
  setImmediate(checkReminders); // a time already past alerts now
  return { ok: true, reminders: taskRemindersLib.forWorkspace(next, wsKey) };
});

// The view shows the due dialog for these reminders: they count as alerted, and its window comes
// to the front and stays on top until the dialog is dealt with.
ipcMain.on('tasks:reminderShown', (event, { alertKeys = [] } = {}) => {
  const state = viewState.get(event.sender.id);
  const win = windowForSender(event.sender);
  if (!state || !win || win.isDestroyed()) return;
  const asked = (Array.isArray(alertKeys) ? alertKeys : []).filter((k) => typeof k === 'string');
  for (const k of asked) reminderSent.delete(k);
  // Only those still set as shown: one removed or snoozed elsewhere meanwhile raises nothing (the
  // view drops its row on the change it is told about).
  const current = new Set(readReminders().map((r) => taskRemindersLib.alertKey(r)));
  // Already up in another view (a retry reached it while this one was stuck): not raised twice.
  const elsewhere = (k) => [...reminderPins].some(([id, ks]) => id !== event.sender.id && ks.has(k));
  const keys = asked.filter((k) => current.has(k) && !elsewhere(k));
  if (!keys.length) return;
  const fresh = keys.filter((k) => !reminderAlerted.has(k));
  for (const k of keys) reminderAlerted.add(k);
  reminderPins.set(event.sender.id, new Set([...(reminderPins.get(event.sender.id) || []), ...keys]));
  activateTab(win, event.sender.id);
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  syncReminderPins();
  win.moveTop();
  win.focus();
  win.flashFrame(true);
  if (fresh.length && Notification.isSupported()) {
    const shown = readReminders().filter((r) => fresh.includes(taskRemindersLib.alertKey(r)));
    if (!shown.length) return;
    const n = new Notification({
      title: tr('tasks.reminder.notifyTitle'),
      body: shown.length === 1 ? shown[0].title || shown[0].url : tr('tasks.reminder.notifyMany').replace('{n}', String(fresh.length))
    });
    // To the tab showing it now, wherever that is (moved to another window, or another tab took it
    // over); none any more: nothing to bring forward.
    n.on('click', () => {
      const viewId = [...reminderPins].find(([, ks]) => fresh.some((k) => ks.has(k)));
      const state = viewId ? viewState.get(viewId[0]) : null;
      const w = state && state.winId != null ? BrowserWindow.fromId(state.winId) : null;
      if (!w || w.isDestroyed()) return;
      activateTab(w, viewId[0]);
      if (w.isMinimized()) w.restore();
      w.focus();
    });
    n.show();
  }
});

// The due dialog was dealt with or closed: its window stops staying on top (unless another tab
// of it still shows one). `rearm`: the alertKeys of rows it closed unanswered because its
// workspace changed — they alert again.
ipcMain.on('tasks:reminderAck', (event, { rearm = [] } = {}) => {
  if (Array.isArray(rearm)) for (const k of rearm) if (typeof k === 'string') reminderAlerted.delete(k);
  reminderPins.delete(event.sender.id);
  // Another tab of this window still shows a due dialog (one that came after switched away from
  // it): bring it back to the front.
  const win = windowForSender(event.sender);
  const ws = win && !win.isDestroyed() ? windowState.get(win.id) : null;
  const waiting = ws && ws.activeId === event.sender.id ? ws.tabs.find((id) => reminderPins.has(id)) : null;
  if (waiting != null) activateTab(win, waiting);
  syncReminderPins();
});

ipcMain.on('secrets:terminalMenu', (event, { x = 0, y = 0 } = {}) => {
  const win = windowForSender(event.sender);
  const ws = secretsWorkspaceFor(event.sender);
  if (!win || !ws) return;
  const wc = event.sender;
  const send = (payload) => { if (!wc.isDestroyed()) wc.send('secrets:insert', payload); };
  const keys = getSecretStore().list(ws).map((i) => i.key);
  const items = [{ label: tr('secrets.menuInsertPath'), enabled: false }];
  if (keys.length) {
    for (const key of keys) items.push({ label: `  ${key}`, click: () => send({ key, mode: 'path' }) });
    items.push({ type: 'separator' }, {
      label: tr('secrets.menuPasteValue'),
      submenu: keys.map((key) => ({ label: key, click: () => send({ key, mode: 'value' }) }))
    });
  } else {
    items.push({ label: `  ${tr('secrets.empty')}`, enabled: false });
  }
  items.push({ type: 'separator' }, { label: tr('menu.toggleSecrets'), accelerator: 'CmdOrCtrl+Shift+K', click: () => { if (!wc.isDestroyed()) wc.send('menu:toggleSecrets'); } });
  Menu.buildFromTemplate(items).popup({ window: win, x: Math.round(x), y: Math.round(y + TABSTRIP_H) });
});

// Remove every tmpfs copy this session wrote (the encrypted store itself stays). Local distros only;
// remote hosts are cleaned (asynchronously) by removeRemoteSecretCopies before this runs.
function removeAllSecretCopies() {
  for (const distro of secretDistros) {
    if (isRemoteDistro(distro)) continue;
    try {
      require('child_process').spawnSync('wsl.exe', secretsLib.removeAllArgs(distro), { timeout: 5000, windowsHide: true });
    } catch {}
  }
}

// Bounded: a host that can't be reached within the timeout keeps its copies until its tmpfs is
// cleared (logout / reboot).
const REMOTE_SECRET_CLEANUP_MS = 5000;
function removeRemoteSecretCopies() {
  const hosts = [...secretDistros].filter((d) => isRemoteDistro(d) && remoteHostOf(d));
  return Promise.allSettled(hosts.map((distro) => Promise.race([
    remoteSecretOp({ distro }, 'secret_remove_all', {}, REMOTE_SECRET_CLEANUP_MS),
    new Promise((resolve) => setTimeout(resolve, REMOTE_SECRET_CLEANUP_MS))
  ])));
}

// At startup, re-create the copies handed out before for every local recent workspace (not only when
// that workspace is opened), so a path another program reads — e.g. an ssh ProxyCommand sourcing
// AWS credentials for a remote workspace — works right after a restart. Remote hosts' copies are
// re-created when their workspace is opened (that needs the connection).
let localSecretsReady = Promise.resolve();
function restoreLocalSecretCopies() {
  if (!safeStorage.isEncryptionAvailable()) return Promise.resolve();
  const recents = readSettings().recentWorkspaces;
  const seen = new Set();
  const jobs = [];
  for (const e of Array.isArray(recents) ? recents : []) {
    if (!e || !e.wslPath || isRemoteDistro(e.distro)) continue;
    const ws = normalizeWorkspace(e);
    const id = secretsLib.workspaceId(ws);
    if (seen.has(id)) continue;
    seen.add(id);
    if (!getSecretStore().list(ws).some((i) => i.materialized)) continue;
    jobs.push(withSecretLock(ws, () => restoreSecretCopies(ws)));
  }
  return Promise.allSettled(jobs);
}

let appQuitting = false;
let remoteSecretsCleaned = false;
app.on('will-quit', (event) => {
  // Secret copies still being written must finish before the cleanup, or a late writer would
  // leave a plaintext copy behind after exit: hold the quit until they settle, then quit again
  // (this handler re-runs with nothing pending and cleans up below).
  secretsClosing = true;
  if (pendingSecretWrites.size || taskExportQueues.size) {
    // Each write settles within runWsl's own timeout, so this wait is bounded. The same goes for
    // the task list files (queueTaskExport): what is under way ends, a queued removal runs, and
    // the writes behind it are skipped.
    event.preventDefault();
    Promise.allSettled([...pendingSecretWrites, ...taskExportQueues.values()]).then(() => app.quit());
    return;
  }
  // Copies on ssh hosts go through their agents, which must still be connected: clean them first,
  // then quit again (remoteSecretsCleaned keeps this from repeating).
  if (!remoteSecretsCleaned && [...secretDistros].some(isRemoteDistro)) {
    event.preventDefault();
    remoteSecretsCleaned = true;
    removeRemoteSecretCopies().then(() => app.quit());
    return;
  }
  appQuitting = true;
  remoteAgents.disposeAll();
  removeAllSecretCopies();
});
