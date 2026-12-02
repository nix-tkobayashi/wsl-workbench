// Tab strip renderer: draws the tabs pushed by the main process (tabs:state is the single source
// of truth) and reports user intent back (activate/close/new/drop). All drag geometry decisions
// that involve OTHER windows happen in main — this script only knows its own strip.
(function () {
  const tabsEl = document.getElementById('tabs');
  const newTabBtn = document.getElementById('newTab');
  const winMax = document.getElementById('winMax');

  let lang = 'en';
  let lastState = { tabs: [], activeId: null };
  let dragging = null; // { id, el, startX, startY, moved } while a tab drag is in progress
  let pendingState = null; // a tabs:state that arrived mid-drag; applied on drag end

  const t = (key) => window.i18n.t(lang, key);

  function render(state) {
    if (dragging) { pendingState = state; return; } // never rebuild under an active drag
    lastState = state;
    lang = window.i18n.normalizeLang(state.lang);
    document.title = state.title || 'WSL Workbench';
    newTabBtn.title = t('menu.newTab');
    refreshPerfTitle(); // the tooltip interpolates the latest sample in the (possibly new) language
    tabsEl.textContent = '';
    for (const tab of state.tabs) {
      const el = document.createElement('div');
      el.className = 'wtab' + (tab.id === state.activeId ? ' active' : '');
      el.dataset.id = String(tab.id);
      el.title = tab.tooltip || tab.title; // hover shows the full text even when the tab is ellipsized
      const unread = window.taskView.unreadLabel(tab.unread);
      if (unread) el.title += `\n${t('tabs.taskUpdates').replace('{n}', String(tab.unread))}`;
      const title = document.createElement('span');
      title.className = 'wtab-title';
      title.textContent = tab.title;
      const close = document.createElement('span');
      close.className = 'wtab-close';
      close.textContent = '×';
      close.addEventListener('click', (event) => {
        event.stopPropagation();
        window.api.tabsClose(tab.id);
      });
      el.append(title);
      if (unread) {
        const badge = document.createElement('span');
        badge.className = 'wtab-badge';
        badge.textContent = unread;
        el.append(badge);
      }
      el.append(close);
      el.addEventListener('pointerdown', (event) => onTabPointerDown(event, tab.id, el));
      // Middle-click closes, like every tabbed UI.
      el.addEventListener('auxclick', (event) => {
        if (event.button === 1) window.api.tabsClose(tab.id);
      });
      tabsEl.appendChild(el);
    }
  }

  // Drag lifecycle on one tab. Activation happens on pointerdown (like Chrome); a real drag starts
  // once the pointer moves past a small threshold. Pointer capture keeps move/up events flowing to
  // the tab even outside the window, and pointerup's screen coordinates are what main classifies.
  function onTabPointerDown(event, id, el) {
    if (!window.tabShell.startsTabDrag({ button: event.button, onCloseButton: !!event.target.closest('.wtab-close') })) return;
    window.api.tabsActivate(id);
    dragging = { id, el, startX: event.clientX, startY: event.clientY, moved: false };
    el.setPointerCapture(event.pointerId);

    const onMove = (move) => {
      if (!dragging) return;
      const dx = move.clientX - dragging.startX;
      const dy = move.clientY - dragging.startY;
      if (!dragging.moved && Math.hypot(dx, dy) < 5) return;
      dragging.moved = true;
      el.classList.add('dragging');
      el.style.transform = `translateX(${dx}px)`;
      // Outside the strip band = tear-off intent; dim the tab as feedback.
      const outside = move.clientY < -8 || move.clientY > 42 || move.clientX < 0 || move.clientX > window.innerWidth;
      el.classList.toggle('tearing', outside);
    };

    const finish = (up, cancelled) => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onCancel);
      const wasDrag = dragging && dragging.moved;
      dragging = null;
      el.classList.remove('dragging', 'tearing');
      el.style.transform = '';
      if (wasDrag && !cancelled) {
        // Insertion index among the OTHER tabs, from their centers vs. the pointer (strip-local).
        const centers = [...tabsEl.querySelectorAll('.wtab')]
          .filter((node) => node !== el)
          .map((node) => { const r = node.getBoundingClientRect(); return r.left + r.width / 2; });
        window.api.tabsDrop({
          id,
          screenX: up.screenX,
          screenY: up.screenY,
          toIndex: window.tabShell.insertionIndex(centers, up.clientX)
        });
      }
      if (pendingState) { const s = pendingState; pendingState = null; render(s); }
    };
    const onUp = (up) => finish(up, false);
    const onCancel = (up) => finish(up, true);

    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onCancel);
  }

  // CPU / memory meters (#69): main samples the host every 2s and pushes perf:stats to every
  // shell. Hidden until the first sample lands; the tooltip carries the absolute memory numbers.
  const perfStats = document.getElementById('perfStats');
  const perfCpuFill = document.getElementById('perfCpuFill');
  const perfCpuText = document.getElementById('perfCpuText');
  const perfMemFill = document.getElementById('perfMemFill');
  const perfMemText = document.getElementById('perfMemText');
  const toGB = (bytes) => (bytes / (1024 * 1024 * 1024)).toFixed(1);
  let lastPerf = null;
  function setPerfMeter(fill, textEl, pct, colorPct = pct) {
    fill.style.width = `${pct}%`;
    fill.classList.toggle('warn', colorPct >= 70 && colorPct < 90);
    fill.classList.toggle('crit', colorPct >= 90);
    textEl.textContent = `${pct}%`;
  }
  function refreshPerfTitle() {
    if (!lastPerf) return;
    perfStats.title = t('perf.tooltip')
      .replace('{cpu}', String(lastPerf.cpu))
      .replace('{used}', toGB(lastPerf.memUsed))
      .replace('{total}', toGB(lastPerf.memTotal));
    const disk = lastPerf.disk || {};
    for (const [key, d] of [['perf.diskWsl', disk.wsl], ['perf.diskWin', disk.win]]) {
      if (!d) continue;
      // The label (a distro name) goes in last and as a function, so nothing in it is read as
      // a placeholder or a replacement pattern. A WSL entry with maxGB is measured against the
      // distro's VHDX file: total is the image's current size, max what it can grow to.
      perfStats.title += '\n' + t(d.maxGB ? 'perf.diskWslImage' : key).replace('{used}', d.usedGB).replace('{total}', d.totalGB)
        .replace('{max}', d.maxGB || '').replace('{pct}', String(d.pct)).replace('{label}', () => d.label);
    }
    document.getElementById('perfMemSeg').title = `${perfStats.title}\n${t('perf.memClickHint')}`;
  }
  // Clicking the MEM meter offers to free the WSL VM's page cache (#125; main confirms first).
  const perfMemSeg = document.getElementById('perfMemSeg');
  perfMemSeg.addEventListener('click', () => window.api.freeWslMemory());
  perfMemSeg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); window.api.freeWslMemory(); }
  });
  // Disk meters: the bar is the usage share, the text "used/total" in GB — for WSL, total is the
  // current size of the VHDX file, so the bar shows how close the image is to growing again, and
  // the warning colors follow fullPct (how full the virtual disk really is) instead. A side main
  // could not read arrives as null and hides; the DISK label hides with both.
  function setDiskMeter(prefix, d) {
    document.getElementById(prefix).classList.toggle('hidden', !d);
    if (!d) return;
    const textEl = document.getElementById(`${prefix}Text`);
    setPerfMeter(document.getElementById(`${prefix}Fill`), textEl, d.pct, typeof d.fullPct === 'number' ? d.fullPct : d.pct);
    textEl.textContent = `${d.usedGB}/${d.totalGB}G`;
  }
  window.api.onPerfStats((p) => {
    if (!p || typeof p.cpu !== 'number') return;
    const disk = p.disk || {};
    setDiskMeter('perfDiskWsl', disk.wsl);
    setDiskMeter('perfDiskWin', disk.win);
    document.getElementById('perfDiskSeg').classList.toggle('hidden', !disk.wsl && !disk.win);
    lastPerf = p;
    setPerfMeter(perfCpuFill, perfCpuText, p.cpu);
    setPerfMeter(perfMemFill, perfMemText, p.memPct);
    refreshPerfTitle();
    perfStats.classList.remove('hidden');
  });

  newTabBtn.addEventListener('click', () => window.api.tabsNew());

  // Custom window controls (frameless window), same wiring the workspace toolbar used to have.
  document.getElementById('winMin').addEventListener('click', () => window.api.windowMinimize());
  winMax.addEventListener('click', () => window.api.windowToggleMaximize());
  document.getElementById('winClose').addEventListener('click', () => window.api.windowClose());
  window.api.onWindowMaximized((isMax) => { winMax.innerHTML = isMax ? '&#xE923;' : '&#xE922;'; });
  // Double-click on the empty drag area toggles maximize (standard title-bar behavior).
  document.getElementById('dragSpace').addEventListener('dblclick', () => window.api.windowToggleMaximize());

  window.api.onTabsState((state) => render(state));
  window.api.onLangChanged(() => { /* strings arrive re-localized in the next tabs:state */ });
  window.api.tabsReady();
})();
