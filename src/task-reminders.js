// Pure helpers for task reminders, shared by main (which stores them and raises the window when
// one is due), the renderer (task-panels.js: setting one, the "due" dialog) and the unit tests.
// A reminder: { ws, panel, panelTitle, id, title, url, at, rid } — `ws` the workspace's settings key
// (`<distro>:<wslPath>`), `panel` / `id` the task's panel and id there, `at` epoch milliseconds,
// `rid` this setting's own id (set anew each time, so a stale dialog can't act on a newer one).
// Title and URL are kept so a reminder still says what it is about once the task left the list.
(function () {
  const MAX = 500;
  const TEXT_MAX = 500;
  const URL_MAX = 8000;

  const KEY_MAX = 4000;
  const str = (v, max) => (typeof v === 'string' && v.trim() ? v.slice(0, max) : null);
  // What identifies the task is kept whole: too long = not kept at all (never cut to match another).
  const keyStr = (v) => (typeof v === 'string' && v.trim() && v.length <= KEY_MAX ? v : null);
  const key = (r) => `${r.ws}\n${r.panel}\n${r.id}`;
  // One alert per setting of a reminder: setting it again (snoozing) arms it again.
  const alertKey = (r) => `${key(r)}\n${r.rid}\n${r.at}`;

  function clean(r) {
    if (!r || typeof r !== 'object') return null;
    const ws = keyStr(r.ws);
    const panel = keyStr(r.panel);
    const id = r.id == null ? null : keyStr(String(r.id));
    const at = Number(r.at);
    if (!ws || !panel || !id || !Number.isFinite(at) || at <= 0) return null;
    const url = typeof r.url === 'string' && r.url.length <= URL_MAX ? r.url.trim() : null; // never cut short
    return {
      ws, panel, id,
      panelTitle: str(r.panelTitle, TEXT_MAX) || '',
      title: str(r.title, TEXT_MAX) || '',
      url: url && /^https?:\/\//i.test(url) ? url : '',
      at: Math.floor(at),
      rid: str(r.rid, 100) || ''
    };
  }

  // A stored list as a clean array: invalid entries dropped, one per task (the last wins), soonest
  // first, at most MAX.
  function normalize(list) {
    if (!Array.isArray(list)) return [];
    const byKey = new Map();
    for (const raw of list) {
      const r = clean(raw);
      if (!r) continue;
      byKey.delete(key(r));
      byKey.set(key(r), r);
    }
    return [...byKey.values()].sort((a, b) => a.at - b.at).slice(0, MAX);
  }

  // `list` with the task's reminder set to `entry` (`entry.at` null/invalid = removed).
  function setReminder(list, entry) {
    const target = { ws: entry && entry.ws, panel: entry && entry.panel, id: entry && entry.id != null ? String(entry.id) : entry && entry.id };
    const rest = normalize(list).filter((r) => key(r) !== key(target));
    const r = clean(entry);
    return normalize(r ? [...rest, r] : rest);
  }

  const forWorkspace = (list, ws) => normalize(list).filter((r) => r.ws === ws);

  // Due and not yet alerted (`alerted`: a Set of alertKey).
  function dueToAlert(list, now, alerted) {
    return normalize(list).filter((r) => r.at <= now && !(alerted && alerted.has(alertKey(r))));
  }

  // The quick choices of the "set a reminder" dialog, from `now` (a Date): in 1 hour, in 3 hours,
  // today 17:00 (while it is still ahead), tomorrow 9:00.
  function presets(now) {
    const n = now instanceof Date ? now : new Date(now);
    const out = [
      { key: 'in1h', at: n.getTime() + 60 * 60 * 1000 },
      { key: 'in3h', at: n.getTime() + 3 * 60 * 60 * 1000 }
    ];
    const evening = new Date(n.getFullYear(), n.getMonth(), n.getDate(), 17, 0, 0, 0);
    if (evening.getTime() > n.getTime()) out.push({ key: 'today17', at: evening.getTime() });
    out.push({ key: 'tomorrow9', at: new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1, 9, 0, 0, 0).getTime() });
    return out;
  }

  const pad = (n) => String(n).padStart(2, '0');
  // Epoch ms <-> the value of an <input type="datetime-local"> (local time, minutes).
  function toLocalInput(ms) {
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime())) return '';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function fromLocalInput(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || ''));
    if (!m) return null;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0, 0);
    // Reject what Date rolled over (Feb 30 -> Mar 2).
    if (d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[3] || d.getHours() !== +m[4]) return null;
    return d.getTime();
  }

  // Short label of a reminder's time: "14:30" today, "12/24 09:00" another day, with the year when
  // it is not this year's.
  function atLabel(at, now) {
    const d = new Date(at);
    const n = now instanceof Date ? now : new Date(now);
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return time;
    const day = `${d.getMonth() + 1}/${d.getDate()}`;
    return d.getFullYear() === n.getFullYear() ? `${day} ${time}` : `${d.getFullYear()}/${day} ${time}`;
  }

  // Shorter still, for a task row: "14:30" today, "12/24" another day (the full time is in its tooltip).
  function shortLabel(at, now) {
    const label = atLabel(at, now);
    return label.includes(' ') ? label.split(' ')[0].replace(/^\d{4}\//, '') : label;
  }

  const taskReminders = { MAX, key, alertKey, normalize, setReminder, forWorkspace, dueToAlert, presets, toLocalInput, fromLocalInput, atLabel, shortLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = taskReminders;
  if (typeof window !== 'undefined') window.taskReminders = taskReminders;
})();
