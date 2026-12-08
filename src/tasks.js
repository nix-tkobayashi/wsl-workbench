// Task panels (issue #127): open GitHub issues/PRs, GitLab issues/merge requests and Backlog issues assigned to the user, shown
// to the right of the editor (Slack To-dos: src/slack-tasks.js). Runs in the main process only — the token is a workspace secret read
// here by key name and never crosses to the renderer.
//
// Kept free of Electron so it can be unit-tested: `fetch` is injected.
const crypto = require('crypto');
const { isValidKey } = require('./secret-keys');
const { backlogPanelId, BACKLOG_SPACES_MAX, BACKLOG_PROJECTS_MAX, SLACK_CHANNELS_MAX } = require('./task-view');

const GITHUB_API = 'https://api.github.com';
const REQUEST_TIMEOUT_MS = 20000;
const GITHUB_SEARCH_MAX_QUERY = 256;   // GitHub rejects longer search queries
const GITHUB_REPO_PAGES_MAX = 10;      // 1000 repos per owner is plenty for a picker
const GITHUB_SEARCH_PAGES_MAX = 10;    // the search API returns at most 1000 results per query
const GITHUB_SEARCH_REQUESTS_MAX = 20; // per refresh: stays under the 30 searches/minute limit
const BACKLOG_ISSUE_PAGES_MAX = 10;
const BACKLOG_WATCH_PAGES_MAX = 10;     // × 100 watched issues, closed ones included (they are dropped here)
const BACKLOG_CLOSED_STATUS_ID = 4;    // Backlog's built-in "Closed" (完了) status; it can't be deleted
const BACKLOG_DEFAULT_OPEN_STATUSES = [1, 2, 3];
const GITLAB_PAGES_MAX = 5;            // × 100 per list (issues, MRs assigned, MRs to review)
const GITLAB_DEFAULT_HOST = 'gitlab.com';
const GITLAB_REVIEW_LOOKUPS_MAX = 50;  // merge requests whose review state is asked for, per list
// A reviewer's states that mean "my review is in": the merge request waits for its author.
const GITLAB_REVIEWED_STATES = ['reviewed', 'requested_changes', 'approved'];
const REPOS_MAX = 200; // the settings dialog refuses more, so nothing checked is dropped silently

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const SPACE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})$/;
const BACKLOG_DOMAINS = ['com', 'jp'];
const SLACK_CHANNEL_RE = /^[CG][A-Z0-9]{2,20}$/;
// A GitLab host name, with an optional port: gitlab.com or a self-managed instance. Always https.
const GITLAB_HOST_RE = /^(?=.{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[1-9]\d{0,4})?$/;

// Only well-formed settings survive; anything else is dropped (= that provider is "not set").
function normalizeGithub(raw) {
  if (!raw || typeof raw !== 'object' || !isValidKey(raw.tokenKey)) return null;
  const repos = [...new Set((Array.isArray(raw.repos) ? raw.repos : []).filter((r) => typeof r === 'string' && REPO_RE.test(r)))];
  if (repos.length > REPOS_MAX) return null;
  // Issues and draft pull requests are listed too — unless switched off: only then is `issues` /
  // `drafts` (false) kept. Settings saved before the options existed stay exactly as they were,
  // and with them the record of read tasks, which belongs to a panel's settings (task-panels.js).
  const out = { tokenKey: raw.tokenKey, repos };
  if (raw.issues === false) out.issues = false;
  if (raw.drafts === false) out.drafts = false;
  return out;
}

function normalizeBacklog(raw) {
  if (!raw || typeof raw !== 'object' || !isValidKey(raw.tokenKey)) return null;
  const space = typeof raw.space === 'string' ? raw.space.trim() : '';
  if (!SPACE_RE.test(space)) return null;
  const domain = BACKLOG_DOMAINS.includes(raw.domain) ? raw.domain : 'com';
  // The projects whose issues are shown (issue #138), by id; none = all of the space's.
  const projects = [...new Set((Array.isArray(raw.projects) ? raw.projects : []).filter((p) => Number.isSafeInteger(p) && p > 0))];
  if (projects.length > BACKLOG_PROJECTS_MAX) return null;
  // Issues the user watches are listed too, apart from the assigned ones — unless switched off.
  // (Settings saved before that existed have no such field: on.)
  return { tokenKey: raw.tokenKey, space, domain, projects, watching: raw.watching !== false };
}

// The host as typed or pasted (a URL's host is taken; case is dropped) → 'host[:port]', or null.
// Empty = gitlab.com.
function gitlabHost(raw) {
  let s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return GITLAB_DEFAULT_HOST;
  s = s.replace(/^https:\/\//, '').replace(/\/.*$/, '');
  if (!GITLAB_HOST_RE.test(s)) return null;
  const port = s.includes(':') ? Number(s.split(':')[1]) : null;
  if (port != null && port > 65535) return null;
  return port === 443 ? s.split(':')[0] : s;
}

// GitLab (gitlab.com or a self-managed instance): the token's secret and the host.
function normalizeGitlab(raw) {
  if (!raw || typeof raw !== 'object' || !isValidKey(raw.tokenKey)) return null;
  if (raw.host != null && typeof raw.host !== 'string') return null;
  const host = gitlabHost(raw.host || '');
  if (!host) return null;
  // Merge requests the user has already reviewed are listed too — unless switched off: only then
  // is `hideReviewed` (true) kept, so settings saved before the option existed stay as they were.
  return raw.hideReviewed === true ? { tokenKey: raw.tokenKey, host, hideReviewed: true } : { tokenKey: raw.tokenKey, host };
}

// A token is about to be sent to a host other than gitlab.com (any host can be typed): whether
// that pairing of secret and host is new, so main asks the user before saving it. The renderer
// only names both — the question is main's own.
function gitlabNeedsConfirm(prev, next) {
  if (!next || next.host === GITLAB_DEFAULT_HOST) return false;
  return !prev || prev.host !== next.host || prev.tokenKey !== next.tokenKey;
}

// Several Backlog spaces, each shown in its own panel (issue #134). Settings saved before that
// held one space as an object. A space listed twice is kept once.
function normalizeBacklogList(raw) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const b = normalizeBacklog(item);
    if (!b || seen.has(backlogPanelId(b))) continue;
    seen.add(backlogPanelId(b));
    out.push(b);
    if (out.length === BACKLOG_SPACES_MAX) break;
  }
  return out;
}

// Slack To-dos (issue #133): the secret that holds the session token and cookie.
function normalizeSlack(raw) {
  if (!raw || typeof raw !== 'object' || !isValidKey(raw.tokenKey)) return null;
  // The channels whose to-dos are shown (issue #136); none = all of them.
  const channels = [...new Set((Array.isArray(raw.channels) ? raw.channels : []).filter((c) => typeof c === 'string' && SLACK_CHANNEL_RE.test(c)))];
  if (channels.length > SLACK_CHANNELS_MAX) return null;
  return { tokenKey: raw.tokenKey, channels };
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return { github: normalizeGithub(src.github), gitlab: normalizeGitlab(src.gitlab), backlog: normalizeBacklogList(src.backlog), slack: normalizeSlack(src.slack) };
}

// A provider is shown only once it has everything needed to list tasks.
function isConfigured(provider, cfg) {
  if (!cfg) return false;
  if (provider === 'github') return !!cfg.tokenKey && Array.isArray(cfg.repos) && cfg.repos.length > 0;
  if (provider === 'gitlab') return !!cfg.tokenKey && !!cfg.host;
  if (provider === 'backlog') return !!cfg.tokenKey && !!cfg.space;
  if (provider === 'slack') return !!cfg.tokenKey;
  return false;
}

// The settings dialog's Save / Remove applied to a workspace's (normalized) settings →
// { config } or { error }. GitHub, GitLab and Slack have one entry each. Backlog has a list: `target` is
// the panel id of the space being edited (null = a space being added); a `value` of null removes it.
function applyConfigChange(config, provider, value, target = null) {
  const cur = normalizeConfig(config);
  if (provider === 'github' || provider === 'gitlab' || provider === 'slack') {
    const next = provider === 'github' ? normalizeGithub(value) : provider === 'gitlab' ? normalizeGitlab(value) : normalizeSlack(value);
    if (value != null && !next) return { error: 'invalid' };
    return { config: { ...cur, [provider]: next } };
  }
  if (provider !== 'backlog') return { error: 'invalid' };
  const list = [...cur.backlog];
  const idx = typeof target === 'string' ? list.findIndex((b) => backlogPanelId(b) === target) : -1;
  if (value == null) {
    if (idx >= 0) list.splice(idx, 1); // already gone (removed in another window): nothing to do
    return { config: { ...cur, backlog: list } };
  }
  const next = normalizeBacklog(value);
  if (!next) return { error: 'invalid' };
  // The space being edited was removed or renamed in another window meanwhile: saving would bring
  // it back beside whatever replaced it.
  if (typeof target === 'string' && idx < 0) return { error: 'stale' };
  if (list.some((b, i) => i !== idx && backlogPanelId(b) === backlogPanelId(next))) return { error: 'duplicate' };
  if (idx >= 0) list[idx] = next;
  else if (list.length >= BACKLOG_SPACES_MAX) return { error: 'too-many' };
  else list.push(next);
  return { config: { ...cur, backlog: list } };
}

// --- HTTP ---

class TaskError extends Error {
  constructor(code, detail = '') { super(detail || code); this.code = code; }
}

function httpErrorCode(provider, status, headers) {
  if (status === 401) return 'auth';
  if (status === 429) return 'rate-limit';
  if (status === 403 && provider === 'github' && headers && headers.get && headers.get('x-ratelimit-remaining') === '0') return 'rate-limit';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  return `http-${status}`;
}

// `extra`: more fetch options (GitLab: `redirect: 'error'`).
async function getJson(fetchImpl, provider, url, headers = {}, extra = {}) {
  let res;
  try {
    res = await fetchImpl(url, { headers, ...extra, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw new TaskError(err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'network');
  }
  if (!res.ok) throw new TaskError(httpErrorCode(provider, res.status, res.headers));
  try { return await res.json(); } catch { throw new TaskError('bad-response'); }
}

function githubHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'wsl-workbench'
  };
}

// --- GitHub ---

// The checked repos are named in the query (`repo:`) while they fit in a few queries. Beyond that,
// or when GitHub refuses a named repo (422: deleted, or no longer visible to the token), the search
// covers everything assigned to / awaiting review from the user — two queries however many repos or
// owners are checked, far below the search API's 30 requests/minute. Either way the results are
// narrowed to the checked repos. Each query set asks twice: assigned to me, and open PRs awaiting
// my review.
const GITHUB_ROLE_QUERIES = [
  { role: 'assignee', base: 'is:open archived:false assignee:@me' },
  { role: 'reviewer', base: 'is:open is:pr archived:false user-review-requested:@me' } // me, not my teams
];
const GITHUB_REPO_CHUNKS_MAX = 3;

function chunkTerms(terms, budget) {
  const chunks = [];
  let cur = [];
  let len = 0;
  for (const term of terms) {
    const part = ` ${term}`.length;
    if (cur.length && len + part > budget) { chunks.push(cur); cur = []; len = 0; }
    cur.push(term);
    len += part;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

// `all`: skip the repo: qualifiers (the fallback described above). `prsOnly`: ask for pull requests
// only (issues are switched off), so that issues take no room in GitHub's capped results.
function githubSearchQueries(repos, { all = false, prsOnly = false } = {}) {
  const longestBase = Math.max(...GITHUB_ROLE_QUERIES.map((q) => q.base.length));
  // Several repo: qualifiers are ORed by the search API.
  let chunks = all ? [] : chunkTerms([...repos].sort().map((r) => `repo:${r}`), GITHUB_SEARCH_MAX_QUERY - longestBase);
  if (all || chunks.length > GITHUB_REPO_CHUNKS_MAX) chunks = [[]];
  const out = [];
  for (const chunk of chunks) {
    for (const { role, base } of GITHUB_ROLE_QUERIES) {
      // No longer than the longest base (the reviewers' query has `is:pr` already).
      const head = prsOnly && !/(^| )is:pr( |$)/.test(base) ? `${base} is:pr` : base;
      out.push({ role, q: [head, ...chunk].join(' ') });
    }
  }
  return out;
}

function repoFromApiUrl(url) {
  const m = /\/repos\/([^/]+\/[^/]+)$/.exec(String(url || ''));
  return m ? m[1] : '';
}

function githubItem(raw, role) {
  const repo = repoFromApiUrl(raw.repository_url);
  return {
    id: raw.html_url,
    url: raw.html_url,
    ref: `${repo}#${raw.number}`,
    title: String(raw.title || ''),
    kind: raw.pull_request ? 'pr' : 'issue',
    draft: !!raw.draft,
    roles: [role],
    updated: raw.updated_at || null
  };
}

// Merge results of all queries: one entry per issue/PR, with every role it matched.
// Only items of the checked repos (`repos`) are kept.
function mergeGithubResults(results, repos) {
  const wanted = new Set(repos.map((r) => r.toLowerCase()));
  const byUrl = new Map();
  for (const { role, items } of results) {
    for (const raw of items || []) {
      if (!raw || typeof raw.html_url !== 'string') continue;
      if (!wanted.has(repoFromApiUrl(raw.repository_url).toLowerCase())) continue;
      const existing = byUrl.get(raw.html_url);
      if (existing) { if (!existing.roles.includes(role)) existing.roles.push(role); continue; }
      byUrl.set(raw.html_url, githubItem(raw, role));
    }
  }
  return sortByUpdated([...byUrl.values()]);
}

// → { items, truncated }: `truncated` when GitHub couldn't return every match (its 1000-result
// cap, or incomplete_results), so the panel can say the list may be partial.
// `issues`: false leaves issues out of the list, `drafts`: false draft pull requests (only a real
// `false` does).
async function fetchGithubTasks({ token, repos, issues = true, drafts = true, fetchImpl = fetch }) {
  if (!repos.length) return { items: [], truncated: false };
  const prsOnly = issues === false;
  let data;
  try {
    data = await runGithubSearch(fetchImpl, githubHeaders(token), repos, githubSearchQueries(repos, { prsOnly }));
  } catch (err) {
    if (!err || err.code !== 'http-422') throw err;
    data = await runGithubSearch(fetchImpl, githubHeaders(token), repos, githubSearchQueries(repos, { all: true, prsOnly }));
  }
  if (issues !== false && drafts !== false) return data;
  const hidden = (i) => (issues === false && i.kind === 'issue') || (drafts === false && i.kind === 'pr' && i.draft);
  return { ...data, items: data.items.filter((i) => !hidden(i)) };
}

async function runGithubSearch(fetchImpl, headers, repos, queries) {
  const results = [];
  let truncated = false;
  let requests = 0;
  // Page by page across all queries (every query's newest page first), one request at a time: the
  // request budget is never spent on one query's old results while another's new ones go unasked.
  let pending = queries.map((query) => ({ ...query, page: 1 }));
  while (pending.length) {
    const next = [];
    for (const query of pending) {
      if (requests >= GITHUB_SEARCH_REQUESTS_MAX) { truncated = true; break; }
      requests++;
      const url = `${GITHUB_API}/search/issues?q=${encodeURIComponent(query.q)}&sort=updated&order=desc&per_page=100&page=${query.page}`;
      const data = await getJson(fetchImpl, 'github', url, headers);
      const items = Array.isArray(data.items) ? data.items : [];
      results.push({ role: query.role, items });
      if (data.incomplete_results) truncated = true;
      if (items.length < 100 || data.total_count <= query.page * 100) continue; // all fetched
      if (query.page === GITHUB_SEARCH_PAGES_MAX) { if (!(data.total_count <= query.page * 100)) truncated = true; continue; }
      next.push({ ...query, page: query.page + 1 });
    }
    if (requests >= GITHUB_SEARCH_REQUESTS_MAX && next.length) { truncated = true; break; }
    pending = next;
  }
  return { items: mergeGithubResults(results, repos), truncated };
}

// The account itself first, then its organizations.
async function fetchGithubOwners({ token, fetchImpl = fetch }) {
  const headers = githubHeaders(token);
  const me = await getJson(fetchImpl, 'github', `${GITHUB_API}/user`, headers);
  let orgs = [];
  try {
    const data = await getJson(fetchImpl, 'github', `${GITHUB_API}/user/orgs?per_page=100`, headers);
    orgs = Array.isArray(data) ? data.map((o) => o && o.login).filter((l) => typeof l === 'string') : [];
  } catch { /* a token without org read access still lists the user's own repos */ }
  const login = me && typeof me.login === 'string' ? me.login : null;
  if (!login) throw new TaskError('bad-response');
  return { login, owners: [login, ...orgs.filter((o) => o !== login).sort((a, b) => a.localeCompare(b))] };
}

// GitHub logins are case-insensitive.
const sameLogin = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

async function fetchGithubRepos({ token, owner, login, fetchImpl = fetch }) {
  if (!OWNER_RE.test(String(owner || ''))) throw new TaskError('bad-owner');
  const headers = githubHeaders(token);
  // Own account: its private repos too. An organization: every repo the token can see. Another
  // user's handle (not an organization → 404): their public repos.
  let base = sameLogin(owner, login)
    ? `${GITHUB_API}/user/repos?affiliation=owner&sort=full_name`
    : `${GITHUB_API}/orgs/${encodeURIComponent(owner)}/repos?type=all&sort=full_name`;
  const repos = [];
  for (let page = 1; page <= GITHUB_REPO_PAGES_MAX; page++) {
    let data;
    try {
      data = await getJson(fetchImpl, 'github', `${base}&per_page=100&page=${page}`, headers);
    } catch (err) {
      if (page !== 1 || sameLogin(owner, login) || !err || err.code !== 'not-found' || base.includes('/users/')) throw err;
      base = `${GITHUB_API}/users/${encodeURIComponent(owner)}/repos?type=owner&sort=full_name`;
      data = await getJson(fetchImpl, 'github', `${base}&per_page=100&page=${page}`, headers);
    }
    if (!Array.isArray(data)) throw new TaskError('bad-response');
    for (const r of data) {
      if (r && typeof r.full_name === 'string' && REPO_RE.test(r.full_name) && !r.archived) repos.push(r.full_name);
    }
    if (data.length < 100) break;
  }
  return [...new Set(repos)].sort((a, b) => a.localeCompare(b));
}

// --- GitLab ---

function gitlabBase(host) {
  const h = gitlabHost(typeof host === 'string' ? host : null);
  if (!h || h !== host) throw new TaskError('bad-host');
  return `https://${h}`;
}

// A redirect is an error: `PRIVATE-TOKEN` is a header of ours, which fetch would send on to
// wherever the redirect points.
function gitlabGet(fetchImpl, base, token, apiPath) {
  return getJson(fetchImpl, 'gitlab', `${base}/api/v4${apiPath}`, { 'PRIVATE-TOKEN': token, 'User-Agent': 'wsl-workbench' }, { redirect: 'error' });
}

// An item's own page, as GitLab reports it: an http(s) address on one line, without credentials.
function gitlabWebUrl(url) {
  if (typeof url !== 'string' || /[\s\u0000-\u001f\u007f-\u009f]/.test(url)) return '';
  let u;
  try { u = new URL(url); } catch { return ''; }
  return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.href : '';
}

function gitlabItem(raw, kind, role) {
  const url = gitlabWebUrl(raw && raw.web_url);
  if (!url) return null;
  const full = raw.references && typeof raw.references.full === 'string' ? raw.references.full : '';
  return {
    id: url,
    url,
    ref: (full || `${kind === 'mr' ? '!' : '#'}${raw.iid}`).slice(0, 200),
    title: String(raw.title || ''),
    kind,
    draft: kind === 'mr' && !!(raw.draft || raw.work_in_progress),
    roles: [role],
    updated: raw.updated_at || null
  };
}

// One list (issues, or merge requests), newest update first, across pages → { items, truncated }.
// `onItem(item, raw)`: called for every item kept, with what GitLab sent for it.
async function gitlabList(fetchImpl, base, token, apiPath, kind, role, onItem = null) {
  const items = [];
  for (let page = 1; page <= GITLAB_PAGES_MAX; page++) {
    const data = await gitlabGet(fetchImpl, base, token, `${apiPath}&state=opened&order_by=updated_at&sort=desc&per_page=100&page=${page}`);
    if (!Array.isArray(data)) throw new TaskError('bad-response');
    for (const raw of data) { const item = gitlabItem(raw, kind, role); if (item) { items.push(item); if (onItem) onItem(item, raw); } }
    if (data.length < 100) return { items, truncated: false };
  }
  return { items, truncated: true }; // a full last page: there may be more
}

// Whether the user's review of a merge request is in (reviewed, changes requested, approved), so
// that it waits for its author — GitLab keeps a reviewer on the merge request all the same, until
// the author asks for the review again (the state is "unreviewed" then). Anything not known to
// mean that — another state, no entry for the user, a merge request that can't be read — is "no":
// the merge request stays listed.
async function gitlabReviewDone(fetchImpl, base, token, userId, { projectId, iid }) {
  let data;
  try {
    data = await gitlabGet(fetchImpl, base, token, `/projects/${projectId}/merge_requests/${iid}/reviewers`);
  } catch (err) {
    if (err && (err.code === 'not-found' || err.code === 'forbidden')) return false;
    // Anything passing (rate limit, network, a server error) fails the whole list, as for the lists
    // themselves: the panel keeps what it showed and says so. Listing the merge request meanwhile
    // would bring a reviewed one back as new, and drop it again on the next refresh.
    throw err;
  }
  if (!Array.isArray(data)) return false;
  const mine = data.find((r) => r && r.user && r.user.id === userId);
  return !!mine && GITLAB_REVIEWED_STATES.includes(mine.state);
}

// → { items, truncated }: open issues and merge requests assigned to the user, and open merge
// requests awaiting the user's review, across every project of the host the token can see.
// `hideReviewed`: leave out the merge requests the user is only a reviewer of and has reviewed
// (only a real `true` does).
async function fetchGitlabTasks({ token, host, hideReviewed = false, fetchImpl = fetch }) {
  const base = gitlabBase(host);
  const me = await gitlabGet(fetchImpl, base, token, '/user');
  if (!me || !Number.isSafeInteger(me.id) || me.id <= 0) throw new TaskError('bad-response');
  const toReview = new Map(); // id → { projectId, iid } of the merge requests to review
  // One request at a time, as for the other providers.
  const lists = [
    await gitlabList(fetchImpl, base, token, '/issues?scope=assigned_to_me', 'issue', 'assignee'),
    await gitlabList(fetchImpl, base, token, '/merge_requests?scope=assigned_to_me', 'mr', 'assignee'),
    await gitlabList(fetchImpl, base, token, `/merge_requests?scope=all&reviewer_id=${me.id}`, 'mr', 'reviewer', (item, raw) => {
      // Assigned to the user as well (also when the list of assigned ones was cut short before
      // reaching it): the user's own task, never left out.
      const assignees = [...(Array.isArray(raw.assignees) ? raw.assignees : []), raw.assignee];
      if (assignees.some((a) => a && a.id === me.id)) return;
      if (Number.isSafeInteger(raw.project_id) && raw.project_id > 0 && Number.isSafeInteger(raw.iid) && raw.iid > 0) toReview.set(item.id, { projectId: raw.project_id, iid: raw.iid });
    })
  ];
  // One entry per issue / merge request, with every role it matched.
  const byUrl = new Map();
  for (const item of lists.flatMap((l) => l.items)) {
    const existing = byUrl.get(item.id);
    if (existing) { if (!existing.roles.includes(item.roles[0])) existing.roles.push(item.roles[0]); continue; }
    byUrl.set(item.id, item);
  }
  const items = sortByUpdated([...byUrl.values()]);
  if (hideReviewed !== true) return { items, truncated: lists.some((l) => l.truncated) };
  // One request per merge request the user only reviews (one assigned to the user too is the
  // user's own task), newest first, up to a cap: those beyond it stay listed unasked.
  const done = new Set();
  let asked = 0;
  for (const item of items) {
    if (item.roles.length !== 1 || item.roles[0] !== 'reviewer' || !toReview.has(item.id)) continue;
    if (asked++ >= GITLAB_REVIEW_LOOKUPS_MAX) break;
    if (await gitlabReviewDone(fetchImpl, base, token, me.id, toReview.get(item.id))) done.add(item.id);
  }
  return { items: items.filter((i) => !done.has(i.id)), truncated: lists.some((l) => l.truncated) };
}

// --- Backlog ---

function backlogBase(space, domain) {
  if (!SPACE_RE.test(String(space || '')) || !BACKLOG_DOMAINS.includes(domain)) throw new TaskError('bad-space');
  return `https://${space}.backlog.${domain}`;
}

// The API key goes in the query string — that is how Backlog's API authenticates with one.
function backlogUrl(base, apiPath, apiKey, params = []) {
  const qs = [['apiKey', apiKey], ...params].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${base}/api/v2${apiPath}?${qs}`;
}

// Every status id that isn't "Closed", across the projects the user can see (projects may add
// custom statuses) — or, with projects picked in the settings (`picked`, issue #138), across those
// of them the user can still see. One request at a time (Backlog rate-limits per user), and a
// failure fails the refresh: guessing would silently hide issues sitting in an unlisted custom status.
// Cached per space, key and picked projects for an hour: the per-project calls would otherwise
// spend the user's rate limit on every refresh.
// → { ids, projectIds }: `projectIds` is what to ask issues of (empty = no filter: every project).
const BACKLOG_STATUS_TTL_MS = 60 * 60 * 1000;
const backlogStatusCache = new Map(); // `${base}\n${sha256(apiKey)}\n${picked}` -> { value, at }
// `fresh` (a manual refresh) skips the cache, so a just-added custom status shows up on ⟳.
async function backlogOpenStatuses(fetchImpl, base, apiKey, picked = [], cache = backlogStatusCache, fresh = false) {
  const key = `${base}\n${crypto.createHash('sha256').update(apiKey).digest('hex')}\n${[...picked].sort((a, b) => a - b).join(',')}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < BACKLOG_STATUS_TTL_MS) return hit.value;
  const value = await listBacklogOpenStatuses(fetchImpl, base, apiKey, picked);
  cache.set(key, { value, at: Date.now() });
  return value;
}

async function listBacklogProjects(fetchImpl, base, apiKey) {
  const projects = await getJson(fetchImpl, 'backlog', backlogUrl(base, '/projects', apiKey, [['archived', 'false']]));
  if (!Array.isArray(projects)) throw new TaskError('bad-response');
  return projects.filter((p) => p && Number.isInteger(p.id));
}

async function listBacklogOpenStatuses(fetchImpl, base, apiKey, picked = []) {
  const visible = await listBacklogProjects(fetchImpl, base, apiKey);
  // A picked project that is gone (deleted, archived, access lost) is skipped, not an error.
  const wanted = picked.length ? visible.filter((p) => picked.includes(p.id)) : visible;
  const ids = new Set(BACKLOG_DEFAULT_OPEN_STATUSES);
  for (const p of wanted) {
    const list = await getJson(fetchImpl, 'backlog', backlogUrl(base, `/projects/${p.id}/statuses`, apiKey));
    for (const st of Array.isArray(list) ? list : []) {
      if (st && Number.isInteger(st.id) && st.id !== BACKLOG_CLOSED_STATUS_ID) ids.add(st.id);
    }
  }
  return { ids: [...ids].sort((a, b) => a - b), projectIds: picked.length ? wanted.map((p) => p.id) : [], none: picked.length > 0 && !wanted.length };
}

// The space's projects (not archived), by key, for the settings dialog → [{ id, key, name }].
async function fetchBacklogProjects({ apiKey, space, domain, fetchImpl = fetch }) {
  const base = backlogBase(space, domain);
  return (await listBacklogProjects(fetchImpl, base, apiKey))
    .map((p) => ({ id: p.id, key: String(p.projectKey || '').slice(0, 60), name: String(p.name || '').replace(/\s+/g, ' ').trim().slice(0, 120) }))
    .sort((a, b) => a.key.localeCompare(b.key) || a.id - b.id);
}

// `role`: 'assignee' (assigned to the user) or 'watcher' (on the user's watch list).
function backlogItem(base, raw, role) {
  const key = String(raw.issueKey || '');
  return {
    id: key,
    url: `${base}/view/${encodeURIComponent(key)}`,
    ref: key,
    title: String(raw.summary || ''),
    roles: [role],
    status: raw.status && typeof raw.status.name === 'string' ? raw.status.name : '',
    due: typeof raw.dueDate === 'string' ? raw.dueDate.slice(0, 10) : null,
    updated: raw.updated || null
  };
}

// The issues on the user's watch list, most recently updated first → { issues, truncated }.
// The list has no status or project filter of its own: closed issues and those of other projects
// come along and are dropped by the caller.
async function listBacklogWatched(fetchImpl, base, apiKey, userId) {
  const params = [['sort', 'issueUpdated'], ['order', 'desc']];
  const watchUrl = (count, offset) => backlogUrl(base, `/users/${userId}/watchings`, apiKey, [...params, ['count', count], ['offset', offset]]);
  const issues = [];
  let truncated = false;
  for (let page = 0; page < BACKLOG_WATCH_PAGES_MAX; page++) {
    const batch = await getJson(fetchImpl, 'backlog', watchUrl(100, page * 100));
    if (!Array.isArray(batch)) throw new TaskError('bad-response');
    for (const w of batch) if (w && w.issue && typeof w.issue === 'object') issues.push(w.issue);
    if (batch.length < 100) break;
    if (page === BACKLOG_WATCH_PAGES_MAX - 1) {
      // A full last page: only "more" if one more entry exists past it.
      const probe = await getJson(fetchImpl, 'backlog', watchUrl(1, (page + 1) * 100));
      if (!Array.isArray(probe)) throw new TaskError('bad-response');
      truncated = probe.length > 0;
    }
  }
  return { issues, truncated };
}

// → { items, truncated } (truncated: more than the 1000 issues fetched).
// `projects`: ids of the projects picked in the settings (none = every project).
// `watching`: also list the open issues the user watches. Every item says what it is to the user
// (`roles`: 'assignee', 'watcher', or both); the assigned ones come first, then those only
// watched — the two groups the panel shows apart — each newest update first.
async function fetchBacklogTasks({ apiKey, space, domain, projects = [], watching = false, fresh = false, fetchImpl = fetch, statusCache = backlogStatusCache }) {
  const base = backlogBase(space, domain);
  const me = await getJson(fetchImpl, 'backlog', backlogUrl(base, '/users/myself', apiKey));
  if (!me || !Number.isInteger(me.id)) throw new TaskError('bad-response');
  const picked = Array.isArray(projects) ? projects : [];
  const { ids: statusIds, projectIds, none } = await backlogOpenStatuses(fetchImpl, base, apiKey, picked, statusCache, fresh);
  if (none) return { items: [], truncated: false }; // every picked project is gone: nothing to list
  const params = [['assigneeId[]', me.id], ...projectIds.map((id) => ['projectId[]', id]), ...statusIds.map((id) => ['statusId[]', id]),
    ['sort', 'updated'], ['order', 'desc'], ['count', 100]];
  const issues = [];
  let truncated = false;
  for (let page = 0; page < BACKLOG_ISSUE_PAGES_MAX; page++) {
    const batch = await getJson(fetchImpl, 'backlog', backlogUrl(base, '/issues', apiKey, [...params, ['offset', page * 100]]));
    if (!Array.isArray(batch)) throw new TaskError('bad-response');
    issues.push(...batch);
    if (batch.length < 100) break;
    if (page === BACKLOG_ISSUE_PAGES_MAX - 1) {
      // A full last page: only "more" if one more issue exists past it.
      const probe = await getJson(fetchImpl, 'backlog', backlogUrl(base, '/issues', apiKey,
        [...params.filter(([k]) => k !== 'count'), ['count', 1], ['offset', (page + 1) * 100]]));
      truncated = Array.isArray(probe) && probe.length > 0;
    }
  }
  const open = (i) => i && i.issueKey && !(i.status && i.status.id === BACKLOG_CLOSED_STATUS_ID);
  const items = sortByUpdated(issues.filter(open).map((i) => backlogItem(base, i, 'assignee')));
  if (watching !== true) return { items, truncated };
  const watched = await listBacklogWatched(fetchImpl, base, apiKey, me.id);
  const byKey = new Map(items.map((i) => [i.id, i]));
  const wanted = new Set(projectIds);
  const onlyWatched = [];
  for (const raw of watched.issues) {
    if (!open(raw) || (wanted.size && !wanted.has(raw.projectId))) continue;
    const item = backlogItem(base, raw, 'watcher');
    const mine = byKey.get(item.id);
    if (mine) { if (!mine.roles.includes('watcher')) mine.roles.push('watcher'); continue; }
    byKey.set(item.id, item); // a key listed twice is kept once
    // Assigned to the user but not on the list above (it was cut at its cap): still one of theirs.
    if (raw.assignee && raw.assignee.id === me.id) { item.roles = ['assignee', 'watcher']; items.push(item); } else onlyWatched.push(item);
  }
  return { items: [...sortByUpdated(items), ...sortByUpdated(onlyWatched)], truncated: truncated || watched.truncated };
}

// --- shared ---

function sortByUpdated(items) {
  const ts = (v) => { const n = Date.parse(v || ''); return Number.isNaN(n) ? 0 : n; };
  return items.sort((a, b) => ts(b.updated) - ts(a.updated));
}

module.exports = {
  TaskError,
  normalizeConfig,
  normalizeGithub,
  normalizeGitlab,
  gitlabNeedsConfirm,
  gitlabHost,
  fetchGitlabTasks,
  GITLAB_PAGES_MAX,
  GITLAB_REVIEW_LOOKUPS_MAX,
  normalizeBacklog,
  normalizeBacklogList,
  normalizeSlack,
  applyConfigChange,
  isConfigured,
  githubSearchQueries,
  mergeGithubResults,
  fetchGithubTasks,
  fetchGithubOwners,
  fetchGithubRepos,
  backlogBase,
  fetchBacklogTasks,
  fetchBacklogProjects,
  sortByUpdated,
  GITHUB_SEARCH_MAX_QUERY,
  GITHUB_SEARCH_REQUESTS_MAX,
  REPOS_MAX
};
