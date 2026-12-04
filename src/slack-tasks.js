// Slack To-dos for the task panels (issue #133). Slack has no public API for a user's To-dos
// (formerly "Later"), so this uses what the web client itself uses: the session token (xoxc-…)
// together with the `d` cookie (xoxd-…) and the `saved.list` method. Both values live in one
// workspace secret, read in the main process only.
//
// It is an unofficial API: every failure surfaces as a panel error and nothing else depends on it.
// Kept free of Electron so it can be unit-tested: `fetch` is injected.
const crypto = require('crypto');

const SLACK_API = 'https://slack.com/api';
const REQUEST_TIMEOUT_MS = 20000;
const SAVED_PAGE_SIZE = 50;
const SAVED_PAGES_MAX = 20;  // 1000 records (to-dos and plain saved items share the list); beyond: truncated
const ITEMS_MAX = 100;       // each new item costs a lookup or two; more than this is cut (truncated)
const TITLE_MAX = 200;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_ENTRIES_MAX = 2000;
const CACHE_ACCOUNTS_MAX = 4;

class SlackError extends Error {
  constructor(code) { super(code); this.code = code; }
}

// The secret holds both values, in any layout (two lines, `key=value`, JSON…): they are found by
// their prefixes. The cookie is used as copied from the browser (already percent-encoded).
//
// Some workspaces answer 403 unless the session's other cookies come along with `d` (`dbd`, `d-s`,
// `x`, `ec`…): when the secret holds the browser's whole Cookie header (`d=xoxd-…; dbd=…; …`, with
// or without the `Cookie:` in front), all of it is sent. Otherwise `d` alone, as before.
const COOKIE_HEADER_MAX = 8192;
// A value may be quoted, as RFC 6265 allows.
const COOKIE_VALUE = "[\\x21\\x23-\\x2B\\x2D-\\x3A\\x3C-\\x5B\\x5D-\\x7E]*";
const COOKIE_PAIR_RE = new RegExp(`^([!#$%&'*+\\-.^_\`|~0-9A-Za-z]+)=(${COOKIE_VALUE}|"${COOKIE_VALUE}")$`);
const D_VALUE_RE = /^xoxd-[A-Za-z0-9%+/=_.~-]+$/;

// The first line that is a cookie header with a `d` pair of its own (not `xoxd=xoxd-…`, not JSON's
// `"d":"…"`, not a `d=` inside another cookie's value) → { d, header }, or null.
function cookieLine(text) {
  for (const line of text.split(/[\r\n]+/)) {
    const pairs = [];
    let d = null;
    for (const piece of line.replace(/^\s*cookie\s*:/i, '').split(';')) {
      const m = COOKIE_PAIR_RE.exec(piece.trim());
      // Never the token: it goes in the request body only.
      if (!m || /^"?xoxc-/.test(m[2])) continue;
      if (m[1] === 'd') {
        // One `d`, the first; quoted or not. Other names may repeat (same name, different paths).
        const bare = m[2].replace(/^"(.*)"$/, '$1');
        if (d || !D_VALUE_RE.test(bare)) continue;
        d = bare;
      }
      pairs.push(`${m[1]}=${m[2]}`);
    }
    const header = pairs.join('; ');
    // An absurdly long one: `d` alone (the line is still the cookie line, for the token search).
    if (d) return { d, header: header.length <= COOKIE_HEADER_MAX ? header : `d=${d}`, line };
  }
  return null;
}

function parseSlackSecret(value) {
  const text = String(value || '');
  const line = cookieLine(text);
  // The token is looked for outside the cookie line first: a cookie's value may happen to hold
  // an `xoxc-` of its own. (All on one line — `token=xoxc-…; d=xoxd-…` — still works.)
  const TOKEN_RE = /xoxc-[A-Za-z0-9-]+/;
  const token = (line && TOKEN_RE.exec(text.split(/[\r\n]+/).filter((l) => l !== line.line).join('\n'))) || TOKEN_RE.exec(text);
  // The `d` of a cookie line goes with the cookies beside it; otherwise it is found by its prefix.
  const cookie = line ? [line.d] : /xoxd-[A-Za-z0-9%+/=_.~-]+/.exec(text);
  if (!token || !cookie) throw new SlackError('slack-secret');
  return { token: token[0], cookie: cookie[0], cookieHeader: line ? line.header : `d=${cookie[0]}` };
}

const isTimeout = (err) => !!err && (err.name === 'TimeoutError' || err.name === 'AbortError');
const AUTH_ERRORS = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'user_removed_from_team', 'two_factor_setup_required']);

async function slackCall(fetchImpl, creds, method, params = {}) {
  const body = new URLSearchParams({ token: creds.token, ...params }).toString();
  let res;
  try {
    res = await fetchImpl(`${SLACK_API}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', Cookie: creds.cookieHeader, 'User-Agent': 'wsl-workbench' },
      body,
      redirect: 'error', // never re-send the session token to wherever a redirect points
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (err) {
    throw new SlackError(isTimeout(err) ? 'timeout' : 'network');
  }
  if (res.status === 429) throw new SlackError('rate-limit');
  if (res.status === 401 || res.status === 403) throw new SlackError('auth');
  if (!res.ok) throw new SlackError(`http-${res.status}`);
  let data;
  // The time limit also covers reading the body.
  try { data = await res.json(); } catch (err) { throw new SlackError(isTimeout(err) ? 'timeout' : 'bad-response'); }
  if (!data || typeof data !== 'object') throw new SlackError('bad-response');
  if (!data.ok) {
    const error = typeof data.error === 'string' ? data.error : 'unknown';
    if (AUTH_ERRORS.has(error)) throw new SlackError('auth');
    if (error === 'ratelimited') throw new SlackError('rate-limit');
    // An error name from Slack, shown as a code: letters, digits and _ only.
    throw new SlackError(`slack-${error.replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'unknown'}`);
  }
  return data;
}

// Slack's message markup → one line of plain text for a list row.
function slackPlainText(text, max = TITLE_MAX) {
  const s = String(text || '')
    .replace(/<([^<>]*)>/g, (_all, inner) => {
      const bar = inner.indexOf('|');
      const target = bar < 0 ? inner : inner.slice(0, bar);
      const label = bar < 0 ? '' : inner.slice(bar + 1);
      if (target.startsWith('#')) return label ? `#${label}` : '#channel';
      if (target.startsWith('@')) return label ? `@${label}` : '@user';
      if (target.startsWith('!')) return label || `@${target.slice(1).split('^')[0]}`;
      return label || target;
    })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return oneLine(s, max);
}

// Plain text (a file's title or name: no markup in it) → one line for a list row.
function oneLine(text, max = TITLE_MAX) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

// --- A row's text for a message whose `text` is empty (issue #150): apps (Amazon Q's
// notifications, most bots) put what they say in Block Kit blocks or in attachments instead. ---
const PARTS_MAX = 20;  // blocks / attachments / fields looked at per message
const RICH_DEPTH_MAX = 6;

// A Block Kit text object ({ type: 'plain_text' | 'mrkdwn', text }) → one line.
function textObject(o) {
  if (!o || typeof o !== 'object' || typeof o.text !== 'string') return '';
  return o.type === 'plain_text' ? oneLine(o.text) : slackPlainText(o.text);
}

// A rich_text element (and what it holds), as the text it shows.
function richText(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > RICH_DEPTH_MAX) return '';
  if (Array.isArray(node.elements)) return node.elements.slice(0, 200).map((e) => richText(e, depth + 1)).join(node.type === 'rich_text' || node.type === 'rich_text_list' ? ' ' : '');
  if (node.type === 'link') return typeof node.text === 'string' && node.text ? node.text : typeof node.url === 'string' ? node.url : '';
  if (node.type === 'emoji') return typeof node.name === 'string' ? `:${node.name}:` : '';
  if (node.type === 'user') return '@user';
  if (node.type === 'usergroup') return '@group';
  if (node.type === 'channel') return '#channel';
  if (node.type === 'broadcast') return typeof node.range === 'string' ? `@${node.range}` : '';
  return typeof node.text === 'string' ? node.text : '';
}

// The first block that says something (a header, a section's text or first field, rich text,
// a context line) → one line, or ''.
function blocksText(blocks) {
  for (const b of Array.isArray(blocks) ? blocks.slice(0, PARTS_MAX) : []) {
    if (!b || typeof b !== 'object') continue;
    let text = '';
    if (b.type === 'rich_text') text = oneLine(richText(b));
    else if (b.type === 'context') text = oneLine((Array.isArray(b.elements) ? b.elements.slice(0, PARTS_MAX) : []).map(textObject).filter(Boolean).join(' '));
    else text = textObject(b.text) || (Array.isArray(b.fields) ? b.fields.slice(0, PARTS_MAX).map(textObject).find(Boolean) : '') || '';
    if (text) return text;
  }
  return '';
}

// The first attachment that says something: its title, else the line above it, its text, its
// blocks, its first field, and last the fallback (what Slack shows where attachments can't be).
function attachmentsText(attachments) {
  for (const a of Array.isArray(attachments) ? attachments.slice(0, PARTS_MAX) : []) {
    if (!a || typeof a !== 'object') continue;
    // The first field that says something ("title: value", either part alone when the other is empty).
    const fieldText = (f) => (f && typeof f === 'object' ? [f.title, f.value].map((v) => (typeof v === 'string' ? slackPlainText(v) : '')).filter(Boolean).join(': ') : '');
    const field = (Array.isArray(a.fields) ? a.fields.slice(0, PARTS_MAX) : []).map(fieldText).find(Boolean);
    const markup = (v) => (typeof v === 'string' ? slackPlainText(v) : '');
    const text = markup(a.title) || markup(a.pretext) || markup(a.text) || blocksText(a.blocks)
      || (field ? oneLine(field) : '')
      || markup(a.fallback);
    if (text) return text;
  }
  return '';
}

// What a message's row shows: its text; without one, what its blocks say, then its attachments,
// then its first file's title or name.
function messageTitle(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const file = Array.isArray(msg.files) && msg.files[0] && typeof msg.files[0] === 'object' ? msg.files[0] : null;
  return slackPlainText(msg.text) || blocksText(msg.blocks) || attachmentsText(msg.attachments) || (file ? oneLine(file.title || file.name) : '');
}

// The workspace's own address from auth.test, the only host links are built on.
function slackBaseUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { throw new SlackError('bad-response'); }
  if (u.protocol !== 'https:' || !/^[a-z0-9][a-z0-9.-]*\.slack\.com$/i.test(u.hostname)) throw new SlackError('bad-response');
  return `https://${u.hostname.toLowerCase()}`;
}

const CHANNEL_RE = /^[CDG][A-Z0-9]{2,20}$/;
const TS_RE = /^\d{1,12}\.\d{1,9}$/;

// The message's permalink, as Slack builds it (no request needed). A thread reply carries its thread.
function slackMessageUrl(base, channel, ts, threadTs = null) {
  const link = `${base}/archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs && TS_RE.test(threadTs) && threadTs !== ts ? `${link}?thread_ts=${threadTs}&cid=${channel}` : link;
}

// A file's own permalink, when it is a one-line link on the workspace's address; else the workspace.
function slackFileUrl(base, permalink) {
  if (typeof permalink !== 'string' || /[\s\u0000-\u001f\u007f-\u009f]/.test(permalink)) return base;
  let u;
  try { u = new URL(permalink); } catch { return base; }
  // https on the same host and port (a blob: URL would share the origin).
  return u.protocol === 'https:' && u.origin === base && !u.username && !u.password ? u.href : base;
}

// Unix seconds → local "YYYY-MM-DD" (0 / missing = no due date).
function dueDate(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const d = new Date(seconds * 1000);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// An open to-do: not completed, not archived, and not merely "saved" (the bookmark half of the
// former Later list). `todo_state` is absent on older records, which were all to-dos.
function isOpenTodo(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.item_id !== 'string') return false;
  if (raw.is_archived || raw.state !== 'in_progress') return false;
  return raw.todo_state == null || raw.todo_state === 'to_do';
}

// Due date first (soonest on top, undated last), then newest.
function sortTodos(items) {
  return items.sort((a, b) => {
    if (a.due !== b.due) { if (!a.due) return 1; if (!b.due) return -1; return a.due < b.due ? -1 : 1; }
    return (b.created || 0) - (a.created || 0);
  });
}

// Per credentials: message texts and channel names, so the 5-minute refresh costs one or two
// requests instead of two per item. A manual refresh (`fresh`) re-reads everything.
const slackCache = new Map(); // sha256(token) -> Map(key -> { value, at })
function cacheFor(creds, cache) {
  const key = crypto.createHash('sha256').update(creds.token).digest('hex');
  let m = cache.get(key);
  // Most recently used last; the oldest goes when there are too many (a renewed session token
  // would otherwise leave its predecessors' message texts in memory for good).
  if (m) cache.delete(key); else m = new Map();
  cache.set(key, m);
  while (cache.size > CACHE_ACCOUNTS_MAX) cache.delete(cache.keys().next().value);
  return m;
}
// `run`: { seq, fresh } of the refresh asking. A manual refresh (`fresh`) reuses only what it
// loaded itself (or a later refresh did), so a channel shared by several to-dos is still looked up
// once; otherwise anything younger than the TTL will do.
let refreshSeq = 0;
async function cached(store, key, run, load) {
  const hit = store.get(key);
  if (hit && (run.fresh ? hit.seq >= run.seq : Date.now() - hit.at < CACHE_TTL_MS)) return hit.value;
  // Stamped with when the lookup started: an answer is as old as its question. A slower lookup of
  // an older refresh never replaces a newer one's answer.
  const at = Date.now();
  const value = await load();
  const now = store.get(key);
  if (!now || now.seq <= run.seq) {
    store.delete(key); // re-inserted as the newest
    while (store.size >= CACHE_ENTRIES_MAX) store.delete(store.keys().next().value); // the oldest go, one by one
    store.set(key, { value, at, seq: run.seq });
  }
  return value;
}

// → { label, direct }: `direct` for a DM or group DM (not a channel one can pick in the settings).
async function channelInfo(fetchImpl, creds, channel) {
  const data = await slackCall(fetchImpl, creds, 'conversations.info', { channel });
  const c = data.channel || {};
  if (c.is_im) return { label: 'DM', direct: true };
  if (c.is_mpim) return { label: 'Group DM', direct: true };
  return { label: typeof c.name === 'string' && c.name ? `#${c.name}` : '', direct: false };
}

// The saved message itself: a channel message comes from the history; a thread reply (which the
// history does not list) from its thread.
async function messageInfo(fetchImpl, creds, channel, ts) {
  const pick = (data) => (Array.isArray(data.messages) ? data.messages : []).find((m) => m && m.ts === ts) || null;
  // (Given a reply's own ts, conversations.replies returns that reply — checked against Slack.)
  let msg = pick(await slackCall(fetchImpl, creds, 'conversations.history', { channel, latest: ts, oldest: ts, inclusive: 'true', limit: '1' }));
  if (!msg) msg = pick(await slackCall(fetchImpl, creds, 'conversations.replies', { channel, ts, latest: ts, oldest: ts, inclusive: 'true', limit: '1' }));
  if (!msg) return { title: '', threadTs: null };
  return { title: messageTitle(msg), threadTs: typeof msg.thread_ts === 'string' ? msg.thread_ts : null };
}

// One list row for a saved record. A lookup that fails (a channel left, a message deleted) still
// gives a row — the to-do exists — except for errors that fail every request (auth, rate limit,
// no network), which fail the refresh.
const FATAL = new Set(['auth', 'rate-limit', 'network', 'timeout']);
const soft = async (fn, fallback) => {
  try { return await fn(); } catch (err) { if (err && FATAL.has(err.code)) throw err; return fallback; }
};
const isMessage = (raw) => raw.item_type === 'message' && CHANNEL_RE.test(raw.item_id) && typeof raw.ts === 'string' && TS_RE.test(raw.ts);
const cachedChannel = (fetchImpl, creds, store, run, id) => cached(store, `c:${id}`, run, () => channelInfo(fetchImpl, creds, id));

// With channels picked in the settings (issue #136): a message shows when it is in one of them.
// What isn't in a channel always shows — DMs and group DMs, files, anything else. Group DMs are
// told from channels by the user's own list of them (one request, cached), not by a lookup per
// message: nothing is spent on the channels left out, however many to-dos they hold.
function passesFilter(only, groupDms, raw) {
  return !isMessage(raw) || only.has(raw.item_id) || raw.item_id.startsWith('D') || groupDms.has(raw.item_id);
}

async function todoItem(fetchImpl, creds, base, store, run, raw) {
  const common = { due: dueDate(raw.date_due), created: Number.isFinite(raw.date_created) ? raw.date_created : 0, status: '' };
  if (isMessage(raw)) {
    const ref = (await soft(() => cachedChannel(fetchImpl, creds, store, run, raw.item_id), { label: '' })).label;
    const info = await soft(() => cached(store, `m:${raw.item_id}:${raw.ts}`, run, () => messageInfo(fetchImpl, creds, raw.item_id, raw.ts)), { title: '', threadTs: null });
    return { ...common, id: `${raw.item_id}:${raw.ts}`, ref, title: info.title, url: slackMessageUrl(base, raw.item_id, raw.ts, info.threadTs) };
  }
  if (raw.item_type === 'file' && /^F[A-Z0-9]{2,20}$/.test(raw.item_id)) {
    const info = await soft(() => cached(store, `f:${raw.item_id}`, run, async () => {
      const file = (await slackCall(fetchImpl, creds, 'files.info', { file: raw.item_id })).file || {};
      return { title: oneLine(file.title || file.name), permalink: file.permalink };
    }), { title: '', permalink: null });
    // Checked against the workspace's address of this refresh, not the one when it was cached.
    return { ...common, id: raw.item_id, ref: 'File', title: info.title, url: slackFileUrl(base, info.permalink) };
  }
  if (raw.item_type === 'reminder' && /^Rm[A-Z0-9]{2,20}$/.test(raw.item_id)) {
    const title = await soft(() => cached(store, `r:${raw.item_id}`, run, async () => {
      const data = await slackCall(fetchImpl, creds, 'reminders.info', { reminder: raw.item_id });
      return slackPlainText((data.reminder || {}).text);
    }), '');
    return { ...common, id: raw.item_id, ref: 'To-do', title, url: base };
  }
  return { ...common, id: `${String(raw.item_type || 'item').slice(0, 20)}:${raw.item_id.slice(0, 40)}`, ref: '', title: '', url: base };
}

// → { items, truncated, team }: the user's open to-dos, soonest due first.
// `channels`: ids of the channels picked in the settings (none = every to-do).
async function fetchSlackTasks({ secret, channels = [], fresh = false, fetchImpl = fetch, cache = slackCache }) {
  const creds = parseSlackSecret(secret);
  const auth = await slackCall(fetchImpl, creds, 'auth.test');
  const base = slackBaseUrl(auth.url);
  const store = cacheFor(creds, cache);
  const run = { seq: ++refreshSeq, fresh: !!fresh };
  const open = [];
  let truncated = false;
  let cursor = '';
  for (let page = 0; page < SAVED_PAGES_MAX; page++) {
    const data = await slackCall(fetchImpl, creds, 'saved.list', { limit: String(SAVED_PAGE_SIZE), ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(data.saved_items)) throw new SlackError('bad-response');
    open.push(...data.saved_items.filter(isOpenTodo));
    cursor = data.response_metadata && typeof data.response_metadata.next_cursor === 'string' ? data.response_metadata.next_cursor : '';
    if (!cursor) break;
    if (page === SAVED_PAGES_MAX - 1) truncated = true;
  }
  // Each record once, in list order (soonest due first), and only then the cap: what is cut is the
  // far end of the list, not whatever Slack happened to return last.
  const seen = new Set();
  let wanted = open.filter((raw) => {
    const key = `${raw.item_type}:${raw.item_id}:${raw.ts || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  wanted = sortTodos(wanted.map((raw) => ({ raw, due: dueDate(raw.date_due), created: Number.isFinite(raw.date_created) ? raw.date_created : 0 }))).map((x) => x.raw);
  // The channel filter comes before the cap and before any text lookup: nothing is spent on
  // messages that won't be shown, and they don't count toward the cap.
  const only = new Set(Array.isArray(channels) ? channels : []);
  if (only.size) {
    // Asked only when some message is neither in a picked channel nor in a DM: the rest is told
    // apart without it.
    const none = new Set();
    const groupDms = wanted.every((raw) => passesFilter(only, none, raw)) ? none
      : new Set(await cached(store, 'mpims', run, async () => (await listConversations(fetchImpl, creds, 'mpim')).list.map((c) => c.id)));
    wanted = wanted.filter((raw) => passesFilter(only, groupDms, raw));
  }
  if (wanted.length > ITEMS_MAX) { wanted.length = ITEMS_MAX; truncated = true; }
  const items = [];
  for (const raw of wanted) items.push(await todoItem(fetchImpl, creds, base, store, run, raw)); // one request at a time: Slack rate-limits per method
  return { items: sortTodos(items), truncated, team: typeof auth.team === 'string' ? auth.team.slice(0, 80) : '' };
}

// The user's conversations of the given types (not archived), across pages → { list, truncated }.
const CONVERSATION_PAGES_MAX = 10; // × 200
async function listConversations(fetchImpl, creds, types) {
  const list = [];
  let truncated = false;
  let cursor = '';
  for (let page = 0; page < CONVERSATION_PAGES_MAX; page++) {
    const data = await slackCall(fetchImpl, creds, 'users.conversations', { types, exclude_archived: 'true', limit: '200', ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(data.channels)) throw new SlackError('bad-response');
    for (const c of data.channels) if (c && typeof c.id === 'string' && CHANNEL_RE.test(c.id) && !c.is_archived) list.push(c);
    cursor = data.response_metadata && typeof data.response_metadata.next_cursor === 'string' ? data.response_metadata.next_cursor : '';
    if (!cursor) break;
    if (page === CONVERSATION_PAGES_MAX - 1) truncated = true;
  }
  return { list, truncated };
}

// The channels the user is in (public and private, not archived), by name, for the settings
// dialog → { channels: [{ id, name }], truncated }.
async function fetchSlackChannels({ secret, fetchImpl = fetch }) {
  const creds = parseSlackSecret(secret);
  const { list, truncated } = await listConversations(fetchImpl, creds, 'public_channel,private_channel');
  const out = new Map();
  for (const c of list) {
    if (!/^[CG]/.test(c.id) || typeof c.name !== 'string' || c.is_mpim || c.is_im) continue;
    out.set(c.id, { id: c.id, name: oneLine(c.name, 80) });
  }
  return { channels: [...out.values()].sort((a, b) => a.name.localeCompare(b.name)), truncated };
}

module.exports = { messageTitle, fetchSlackChannels, SAVED_PAGES_MAX, SlackError, parseSlackSecret, slackPlainText, slackBaseUrl, slackMessageUrl, slackFileUrl, dueDate, isOpenTodo, sortTodos, fetchSlackTasks, ITEMS_MAX };
