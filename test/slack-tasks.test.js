const { test } = require('node:test');
const assert = require('node:assert/strict');
const slack = require('../src/slack-tasks');

const SECRET = 'xoxc = xoxc-111-222-abc\nxoxd = xoxd-AbC%2Bdef%3D';

// A fake fetch for the Slack Web API: one handler per method, given the form parameters.
function fakeSlack(handlers) {
  const calls = [];
  const impl = async (url, opts) => {
    const method = url.split('/api/')[1];
    const params = Object.fromEntries(new URLSearchParams(opts.body));
    calls.push({ method, params, headers: opts.headers, http: opts.method, redirect: opts.redirect });
    const h = handlers[method];
    if (!h) throw new Error(`unexpected ${method}`);
    const out = typeof h === 'function' ? h(params) : h;
    if (out && out.throws) throw out.throws;
    const status = (out && out.status) || 200;
    return { ok: status >= 200 && status < 300, status, json: async () => { if (out && out.jsonThrows) throw out.jsonThrows; return out && out.body !== undefined ? out.body : out; } };
  };
  impl.calls = calls;
  impl.count = (method) => calls.filter((c) => c.method === method).length;
  return impl;
}

const AUTH = { ok: true, url: 'https://Example.slack.com/', team: 'Example' };
const saved = (items, cursor = '') => ({ ok: true, saved_items: items, response_metadata: { next_cursor: cursor } });
const todo = (over = {}) => ({ item_id: 'C0AAA', item_type: 'message', ts: '1700000000.000100', state: 'in_progress', todo_state: 'to_do', is_archived: false, date_due: 0, date_created: 100, ...over });

test('parseSlackSecret finds the token and the cookie in any layout, and needs both', () => {
  assert.deepEqual(slack.parseSlackSecret(SECRET), { token: 'xoxc-111-222-abc', cookie: 'xoxd-AbC%2Bdef%3D', cookieHeader: 'd=xoxd-AbC%2Bdef%3D' });
  assert.deepEqual(slack.parseSlackSecret('{"d":"xoxd-zz%2F1","token":"xoxc-9-8"}'), { token: 'xoxc-9-8', cookie: 'xoxd-zz%2F1', cookieHeader: 'd=xoxd-zz%2F1' });
  for (const bad of ['', 'xoxc-1-2', 'xoxd-abc', 'xoxp-1-2 xoxd-abc', null]) {
    assert.throws(() => slack.parseSlackSecret(bad), (err) => err.code === 'slack-secret');
  }
  // Nothing after the cookie value (a line break, a quote, a `;`) leaks into the Cookie header.
  assert.equal(slack.parseSlackSecret('xoxc-1-2\r\nxoxd-abc;\r\nX-Evil: 1').cookie, 'xoxd-abc');
  assert.equal(slack.parseSlackSecret('xoxc-1-2\r\nxoxd-abc;\r\nX-Evil: 1').cookieHeader, 'd=xoxd-abc');
});

test('parseSlackSecret sends the whole Cookie header when the secret holds one', () => {
  const header = (secret) => slack.parseSlackSecret(secret).cookieHeader;
  // As copied from the browser's request headers, with or without the name in front.
  assert.equal(header('xoxc-1-2\nCookie: b=.abc; d=xoxd-AbC%2B; dbd=eyJ.x_y-z==; d-s=1700000000; x=abc.123; ec=v1:a/b'),
    'b=.abc; d=xoxd-AbC%2B; dbd=eyJ.x_y-z==; d-s=1700000000; x=abc.123; ec=v1:a/b');
  assert.equal(header('d=xoxd-abc; dbd=one\ntoken: xoxc-1-2'), 'd=xoxd-abc; dbd=one');
  // Only that line; the token is never a cookie; what isn't a pair is dropped. A name may repeat
  // (cookies of different paths), but there is one `d`. Quoted values are sent as they are.
  assert.equal(header('xoxc-1-2\nother=line\ncookie: token=xoxc-1-2; d=xoxd-abc; dbd=one; dbd=two; d=xoxd-second; junk; sp ace=1; q="x; =v; r="y"'), 'd=xoxd-abc; dbd=one; dbd=two; r="y"');
  assert.deepEqual(slack.parseSlackSecret('xoxc-1-2\nCookie: d="xoxd-abc"; dbd=one'), { token: 'xoxc-1-2', cookie: 'xoxd-abc', cookieHeader: 'd="xoxd-abc"; dbd=one' });
  // A `d=` inside another cookie's value is not the d cookie: the real one is, wherever it is.
  assert.deepEqual(slack.parseSlackSecret('xoxc-1-2\na=prefix:d=xoxd-old; dbd=stale\nd=xoxd-real; dbd=one'), { token: 'xoxc-1-2', cookie: 'xoxd-real', cookieHeader: 'd=xoxd-real; dbd=one' });
  // The token is the one outside the cookie line, when there is one; else the one on it.
  assert.equal(slack.parseSlackSecret('Cookie: d=xoxd-abc; ref=xoxc-not-the-token\nxoxc-1-2').token, 'xoxc-1-2');
  assert.deepEqual(slack.parseSlackSecret('token=xoxc-1-2; d=xoxd-abc; dbd=one'), { token: 'xoxc-1-2', cookie: 'xoxd-abc', cookieHeader: 'd=xoxd-abc; dbd=one' });
  // Layouts without a cookie line: `d` alone, as before.
  assert.equal(header('xoxd=xoxd-abc; dbd=one xoxc-1-2'), 'd=xoxd-abc');
  assert.equal(header('{"d":"xoxd-abc","dbd":"one","token":"xoxc-1-2"}'), 'd=xoxd-abc');
  // Nothing that could end the header or start another one.
  assert.equal(header('xoxc-1-2\nd=xoxd-abc; a=b\u0001c; e=f,g; h=i\\j; k=l\tm; n=\u00e9\r\nX-Evil: 1'), 'd=xoxd-abc');
  // An absurdly long one falls back to `d` alone.
  assert.equal(header(`xoxc-1-2\nd=xoxd-abc; big=${'x'.repeat(9000)}`), 'd=xoxd-abc');
});

test('slackPlainText turns Slack markup into one plain line', () => {
  assert.equal(slack.slackPlainText('Hi <@U123|taro> see <#C1|general> and <https://example.com/a|the doc>'), 'Hi @taro see #general and the doc');
  assert.equal(slack.slackPlainText('<@U123> <#C1> <https://example.com/a> <!here> <!subteam^S1|@devs>'), '@user #channel https://example.com/a @here @devs');
  assert.equal(slack.slackPlainText('a &lt;b&gt; &amp;amp; c\n\n  d'), 'a <b> &amp; c d');
  assert.equal(slack.slackPlainText('x'.repeat(300)).length, 200);
  assert.ok(slack.slackPlainText('x'.repeat(300)).endsWith('…'));
  assert.equal(slack.slackPlainText(null), '');
});

test('links are built only on the workspace address Slack reports', () => {
  assert.equal(slack.slackBaseUrl('https://Example.slack.com/'), 'https://example.slack.com');
  assert.equal(slack.slackBaseUrl('https://corp.enterprise.slack.com/'), 'https://corp.enterprise.slack.com');
  for (const bad of ['http://example.slack.com/', 'https://slack.com.evil.example/', 'https://evil.example/?x=.slack.com', 'nonsense', undefined]) {
    assert.throws(() => slack.slackBaseUrl(bad), (err) => err.code === 'bad-response');
  }
  assert.equal(slack.slackMessageUrl('https://example.slack.com', 'C0AAA', '1700000000.000100'), 'https://example.slack.com/archives/C0AAA/p1700000000000100');
  assert.equal(slack.slackMessageUrl('https://example.slack.com', 'C0AAA', '1700000001.000200', '1700000000.000100'),
    'https://example.slack.com/archives/C0AAA/p1700000001000200?thread_ts=1700000000.000100&cid=C0AAA');
  // A file's permalink is used only when it is on the workspace's address.
  assert.equal(slack.slackFileUrl('https://example.slack.com', 'https://example.slack.com/files/U1/F1/a.pdf'), 'https://example.slack.com/files/U1/F1/a.pdf');
  for (const bad of ['https://evil.example/files/U1/F1/a.pdf', 'http://example.slack.com/files/x', 'https://user@example.slack.com/x', 'https://example.slack.com:8443/files/x', 'blob:https://example.slack.com/1234', 'https://example.slack.com/a\nb', undefined]) {
    assert.equal(slack.slackFileUrl('https://example.slack.com', bad), 'https://example.slack.com');
  }
  // A thread's first message is a plain link.
  assert.equal(slack.slackMessageUrl('https://example.slack.com', 'C0AAA', '1700000000.000100', '1700000000.000100'), 'https://example.slack.com/archives/C0AAA/p1700000000000100');
});

test('isOpenTodo keeps to-dos in progress only', () => {
  assert.equal(slack.isOpenTodo(todo()), true);
  assert.equal(slack.isOpenTodo(todo({ todo_state: undefined })), true); // an older record
  assert.equal(slack.isOpenTodo(todo({ todo_state: 'saved' })), false);
  assert.equal(slack.isOpenTodo(todo({ state: 'completed' })), false);
  assert.equal(slack.isOpenTodo(todo({ state: 'archived' })), false);
  assert.equal(slack.isOpenTodo(todo({ is_archived: true })), false);
  assert.equal(slack.isOpenTodo(null), false);
});

test('sortTodos puts the soonest due date first, undated last, newest first among equals', () => {
  const ids = slack.sortTodos([
    { id: 'none-old', due: null, created: 1 }, { id: 'late', due: '2026-12-01', created: 5 },
    { id: 'none-new', due: null, created: 9 }, { id: 'soon', due: '2026-11-01', created: 2 }, { id: 'soon-new', due: '2026-11-01', created: 3 }
  ]).map((i) => i.id);
  assert.deepEqual(ids, ['soon-new', 'soon', 'late', 'none-new', 'none-old']);
});

test('fetchSlackTasks lists open to-dos with channel, text, due date and link; token in the body, cookie in the header', async () => {
  const due = Math.floor(new Date(2026, 10, 30, 12, 0).getTime() / 1000);
  const f = fakeSlack({
    'auth.test': AUTH,
    'saved.list': saved([
      todo({ date_due: due }),
      todo({ item_id: 'C0BBB', ts: '1700000005.000500', date_created: 200 }), // a thread reply
      todo({ ts: '1700000009.000900', state: 'completed' }),
      todo({ ts: '1700000010.001000', todo_state: 'saved' }),
      todo({ item_id: 'F0FILE', item_type: 'file', ts: undefined })
    ]),
    'conversations.info': (p) => ({ ok: true, channel: p.channel === 'C0AAA' ? { name: 'general' } : { is_im: true } }),
    'conversations.history': (p) => ({ ok: true, messages: p.channel === 'C0AAA' ? [{ ts: p.latest, text: 'Please <https://example.com|review> this' }] : [{ ts: '1700000000.000001', text: 'the parent' }] }),
    'conversations.replies': (p) => ({ ok: true, messages: [{ ts: p.ts, text: 'a reply', thread_ts: '1700000000.000001' }] }),
    'files.info': { ok: true, file: { title: 'Spec <draft>.pdf', permalink: 'https://example.slack.com/files/U1/F0FILE/spec.pdf' } }
  });
  const res = await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: f, cache: new Map() });
  assert.equal(res.truncated, false);
  assert.equal(res.team, 'Example');
  assert.deepEqual(res.items.map((i) => [i.ref, i.title, i.due, i.url]), [
    ['#general', 'Please review this', '2026-11-30', 'https://example.slack.com/archives/C0AAA/p1700000000000100'],
    ['DM', 'a reply', null, 'https://example.slack.com/archives/C0BBB/p1700000005000500?thread_ts=1700000000.000001&cid=C0BBB'],
    ['File', 'Spec <draft>.pdf', null, // a file's title is plain text, not message markup
      'https://example.slack.com/files/U1/F0FILE/spec.pdf']
  ]);
  assert.equal(new Set(res.items.map((i) => i.id)).size, 3);
  for (const call of f.calls) {
    assert.equal(call.redirect, 'error'); // the token is never re-sent to a redirect target
    assert.equal(call.http, 'POST');
    assert.equal(call.params.token, 'xoxc-111-222-abc');
    assert.equal(call.headers.Cookie, 'd=xoxd-AbC%2Bdef%3D');
  }
  // With the whole Cookie header in the secret, every request carries all of it.
  const full = fakeSlack({ 'auth.test': AUTH, 'saved.list': saved([]) });
  await slack.fetchSlackTasks({ secret: 'xoxc-1-2\nCookie: d=xoxd-abc; dbd=one; d-s=2', fetchImpl: full, cache: new Map() });
  assert.deepEqual(full.calls.map((c) => c.headers.Cookie), ['d=xoxd-abc; dbd=one; d-s=2', 'd=xoxd-abc; dbd=one; d-s=2']);
});

test('fetchSlackTasks reuses message texts and channel names until a manual refresh', async () => {
  const f = fakeSlack({
    'auth.test': AUTH,
    'saved.list': saved([todo(), todo({ ts: '1700000002.000200' })]),
    'conversations.info': { ok: true, channel: { name: 'general' } },
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: 'hello' }] })
  });
  const cache = new Map();
  await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: f, cache });
  assert.deepEqual([f.count('conversations.info'), f.count('conversations.history')], [1, 2]); // one channel, two messages
  await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: f, cache });
  assert.deepEqual([f.count('conversations.info'), f.count('conversations.history'), f.count('saved.list')], [1, 2, 2]);
  await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: f, cache, fresh: true });
  assert.deepEqual([f.count('conversations.info'), f.count('conversations.history')], [2, 4]); // the shared channel: once per refresh
  // Another account's cache is its own.
  await slack.fetchSlackTasks({ secret: 'xoxc-other-1 xoxd-other', fetchImpl: f, cache });
  assert.equal(f.count('conversations.history'), 6);
});

test('fetchSlackTasks keeps a to-do whose message cannot be read, but fails on errors that fail everything', async () => {
  const base = { 'auth.test': AUTH, 'saved.list': saved([todo()]), 'conversations.info': { ok: false, error: 'channel_not_found' }, 'conversations.history': { ok: false, error: 'channel_not_found' } };
  const res = await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: fakeSlack(base), cache: new Map() });
  assert.deepEqual(res.items.map((i) => [i.ref, i.title, i.url]), [['', '', 'https://example.slack.com/archives/C0AAA/p1700000000000100']]);
  const code = (handlers) => slack.fetchSlackTasks({ secret: SECRET, fetchImpl: fakeSlack({ ...base, ...handlers }), cache: new Map() }).then(() => null, (err) => err.code);
  assert.equal(await code({ 'conversations.history': { ok: false, error: 'ratelimited' } }), 'rate-limit');
  assert.equal(await code({ 'conversations.info': { status: 429, body: {} } }), 'rate-limit');
  assert.equal(await code({ 'auth.test': { ok: false, error: 'invalid_auth' } }), 'auth');
  assert.equal(await code({ 'saved.list': { ok: false, error: 'unknown_method' } }), 'slack-unknown_method');
  assert.equal(await code({ 'saved.list': { ok: true } }), 'bad-response');
  assert.equal(await code({ 'auth.test': { ok: true, url: 'https://evil.example/' } }), 'bad-response');
  assert.equal(await code({ 'auth.test': { throws: Object.assign(new Error('t'), { name: 'TimeoutError' }) } }), 'timeout');
  assert.equal(await code({ 'auth.test': { throws: new Error('boom') } }), 'network');
  // The time limit running out while the body is read is a timeout too — and fails the refresh
  // rather than leaving a row without its text.
  assert.equal(await code({ 'conversations.history': { jsonThrows: Object.assign(new Error('t'), { name: 'TimeoutError' }) } }), 'timeout');
  assert.equal(await code({ 'saved.list': { jsonThrows: new SyntaxError('not json') } }), 'bad-response');
  assert.equal(await slack.fetchSlackTasks({ secret: 'no tokens here', fetchImpl: fakeSlack({}) }).then(() => null, (err) => err.code), 'slack-secret');
});

test('fetchSlackTasks follows the cursor and reports a list cut short', async () => {
  let n = 0;
  const page = (p) => {
    const start = p.cursor ? Number(p.cursor) : 0;
    const items = Array.from({ length: 50 }, (_, i) => todo({ ts: `17000${String(start + i).padStart(5, '0')}.000100` }));
    n++;
    return saved(items, String(start + 50)); // always another page
  };
  const f = fakeSlack({
    'auth.test': AUTH, 'saved.list': page,
    'conversations.info': { ok: true, channel: { name: 'general' } },
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: 't' }] })
  });
  const res = await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: f, cache: new Map() });
  assert.equal(n, slack.SAVED_PAGES_MAX);
  assert.equal(res.items.length, slack.ITEMS_MAX);
  assert.equal(res.truncated, true);
  assert.deepEqual(f.calls.filter((c) => c.method === 'saved.list').map((c) => c.params.cursor).slice(0, 4), [undefined, '50', '100', '150']);
});

test('fetchSlackTasks cuts the far end of the list (latest due), and lists a record returned twice once', async () => {
  const day = (n) => Math.floor(new Date(2027, 0, 1 + n, 12, 0).getTime() / 1000);
  // 120 to-dos, returned latest-due first, each also returned a second time.
  const all = Array.from({ length: 120 }, (_, i) => todo({ ts: `17000${String(i).padStart(5, '0')}.000100`, date_due: day(120 - i) }));
  const pages = [all.slice(0, 50), all.slice(50, 100), [...all.slice(100), ...all.slice(0, 30)]];
  const f = fakeSlack({
    'auth.test': AUTH,
    'saved.list': (p) => { const n = p.cursor ? Number(p.cursor) : 0; return saved(pages[n], n < 2 ? String(n + 1) : ''); },
    'conversations.info': { ok: true, channel: { name: 'general' } },
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: 't' }] })
  });
  const res = await slack.fetchSlackTasks({ secret: SECRET, fetchImpl: f, cache: new Map() });
  assert.equal(res.items.length, 100);
  assert.equal(res.truncated, true);
  assert.equal(new Set(res.items.map((i) => i.id)).size, 100);
  assert.equal(res.items[0].due, slack.dueDate(day(1)));   // the soonest is kept…
  assert.equal(res.items[99].due, slack.dueDate(day(100))); // …and the 20 latest are what is cut
  assert.equal(f.count('conversations.history'), 100);      // nothing is looked up for the cut ones
});

test('the cache keeps only the most recently used accounts', async () => {
  const f = fakeSlack({
    'auth.test': AUTH, 'saved.list': saved([todo()]),
    'conversations.info': { ok: true, channel: { name: 'general' } },
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: 't' }] })
  });
  const cache = new Map();
  for (let i = 0; i < 7; i++) await slack.fetchSlackTasks({ secret: `xoxc-acct-${i} xoxd-c`, fetchImpl: f, cache });
  assert.equal(cache.size, 4);
  const before = f.count('conversations.history');
  await slack.fetchSlackTasks({ secret: 'xoxc-acct-6 xoxd-c', fetchImpl: f, cache }); // still cached
  assert.equal(f.count('conversations.history'), before);
  await slack.fetchSlackTasks({ secret: 'xoxc-acct-0 xoxd-c', fetchImpl: f, cache }); // long gone
  assert.equal(f.count('conversations.history'), before + 1);
});

test('fetchSlackTasks with channels picked shows their messages, and always what is outside channels', async () => {
  const f = fakeSlack({
    'auth.test': AUTH,
    'saved.list': saved([
      todo({ item_id: 'C0PICK', ts: '1700000001.000100', date_created: 9 }),
      todo({ item_id: 'C0OTHER', ts: '1700000002.000100', date_created: 8 }),
      todo({ item_id: 'C0OTHER', ts: '1700000003.000100', date_created: 7 }),
      todo({ item_id: 'D0DM', ts: '1700000004.000100', date_created: 6 }),
      todo({ item_id: 'G0MPIM', ts: '1700000005.000100', date_created: 5 }),
      todo({ item_id: 'C0GONE', ts: '1700000006.000100', date_created: 4 }),
      todo({ item_id: 'F0FILE', item_type: 'file', ts: undefined, date_created: 3 })
    ]),
    'conversations.info': (p) => {
      if (p.channel === 'C0GONE') return { ok: false, error: 'channel_not_found' };
      return { ok: true, channel: p.channel === 'D0DM' ? { is_im: true } : p.channel === 'G0MPIM' ? { is_mpim: true, name: 'mpdm-a--b-1' } : { name: p.channel.toLowerCase() } };
    },
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: `in ${p.channel}` }] }),
    'users.conversations': { ok: true, channels: [{ id: 'G0MPIM', is_mpim: true }], response_metadata: { next_cursor: '' } },
    'files.info': { ok: true, file: { title: 'Spec.pdf' } }
  });
  const cache = new Map();
  const res = await slack.fetchSlackTasks({ secret: SECRET, channels: ['C0PICK'], fetchImpl: f, cache });
  assert.deepEqual(res.items.map((i) => [i.ref, i.title]), [['#c0pick', 'in C0PICK'], ['DM', 'in D0DM'], ['Group DM', 'in G0MPIM'], ['File', 'Spec.pdf']]);
  // Nothing is asked about the channels left out (nor about one that is gone): group DMs are known
  // from the user's own list of them, read once and reused by the next refresh.
  assert.deepEqual(f.calls.filter((c) => c.method === 'conversations.history').map((c) => c.params.channel), ['C0PICK', 'D0DM', 'G0MPIM']);
  assert.deepEqual(f.calls.filter((c) => c.method === 'conversations.info').map((c) => c.params.channel), ['C0PICK', 'D0DM', 'G0MPIM']);
  assert.deepEqual(f.calls.filter((c) => c.method === 'users.conversations').map((c) => c.params.types), ['mpim']);
  await slack.fetchSlackTasks({ secret: SECRET, channels: ['C0PICK'], fetchImpl: f, cache });
  assert.equal(f.count('users.conversations'), 1);
  // No channels picked: everything, as before.
  const all = await slack.fetchSlackTasks({ secret: SECRET, channels: [], fetchImpl: f, cache: new Map() });
  assert.equal(all.items.length, 7);
});

test('the channel filter applies before the cap', async () => {
  const picked = Array.from({ length: 3 }, (_, i) => todo({ item_id: 'C0PICK', ts: `17100${String(i).padStart(5, '0')}.000100` }));
  const noise = Array.from({ length: 47 }, (_, i) => todo({ item_id: 'C0NOISE', ts: `17000${String(i).padStart(5, '0')}.000100` }));
  const f = fakeSlack({
    'auth.test': AUTH,
    'saved.list': (p) => saved(p.cursor === '3' ? picked : noise, p.cursor === '3' ? '' : String(Number(p.cursor || 0) + 1)), // 141 others, then the 3
    'users.conversations': { ok: true, channels: [], response_metadata: { next_cursor: '' } },
    'conversations.info': (p) => ({ ok: true, channel: { name: p.channel.toLowerCase() } }),
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: 't' }] })
  });
  const res = await slack.fetchSlackTasks({ secret: SECRET, channels: ['C0PICK'], fetchImpl: f, cache: new Map() });
  assert.equal(res.items.length, 3);
  assert.equal(res.truncated, false);
  assert.equal(f.count('conversations.info'), 1); // the picked channel only
  // A list of group DMs that can't be read fails the refresh rather than hiding them silently.
  // ...and it is read only when some message needs it: picked channels, DMs and files don't.
  const handlers = { 'auth.test': AUTH, 'users.conversations': { ok: false, error: 'missing_scope' },
    'conversations.info': { ok: true, channel: { name: 'x' } }, 'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: 't' }] }), 'files.info': { ok: true, file: { title: 'f' } } };
  const clear = fakeSlack({ ...handlers, 'saved.list': saved([...picked, todo({ item_id: 'D0DM' }), todo({ item_id: 'F0FILE', item_type: 'file', ts: undefined })]) });
  assert.equal((await slack.fetchSlackTasks({ secret: SECRET, channels: ['C0PICK'], fetchImpl: clear, cache: new Map() })).items.length, 5);
  assert.equal(clear.count('users.conversations'), 0);
  const bad = fakeSlack({ ...handlers, 'saved.list': saved([...picked, todo({ item_id: 'C0MAYBE' })]) });
  assert.equal(await slack.fetchSlackTasks({ secret: SECRET, channels: ['C0PICK'], fetchImpl: bad, cache: new Map() }).then(() => null, (e) => e.code), 'slack-missing_scope');
});

test('fetchSlackChannels lists the channels the user is in, by name, across pages', async () => {
  const f = fakeSlack({
    'users.conversations': (p) => (p.cursor
      ? { ok: true, channels: [{ id: 'C0BBB', name: 'alpha' }, { id: 'C0ARCH', name: 'old', is_archived: true }, { id: 'bad id', name: 'x' }, { id: 'G0MPIM', name: 'mpdm-a--b-1', is_mpim: true }], response_metadata: { next_cursor: '' } }
      : { ok: true, channels: [{ id: 'C0AAA', name: 'zeta' }, { id: 'G0PRIV', name: 'private-one', is_private: true }], response_metadata: { next_cursor: 'next' } })
  });
  const res = await slack.fetchSlackChannels({ secret: SECRET, fetchImpl: f });
  assert.deepEqual(res, { channels: [{ id: 'C0BBB', name: 'alpha' }, { id: 'G0PRIV', name: 'private-one' }, { id: 'C0AAA', name: 'zeta' }], truncated: false });
  assert.equal(f.calls[0].params.types, 'public_channel,private_channel');
  assert.equal(f.calls[0].params.exclude_archived, 'true');
  assert.deepEqual(f.calls.map((c) => c.params.cursor), [undefined, 'next']);
  const err = await slack.fetchSlackChannels({ secret: SECRET, fetchImpl: fakeSlack({ 'users.conversations': { ok: false, error: 'invalid_auth' } }) }).then(() => null, (e) => e.code);
  assert.equal(err, 'auth');
});

// Issue #150: an app's notification (Amazon Q, most bots) has an empty `text`; what it says is in
// its attachments or blocks, and the row showed "(no text)".
test('messageTitle falls back to blocks, then attachments, then a file, when a message has no text', () => {
  const t = slack.messageTitle;
  assert.equal(t({ text: 'plain <https://e.com|link>', blocks: [{ type: 'header', text: { type: 'plain_text', text: 'ignored' } }] }), 'plain link');
  // Blocks: header, section text / first field, rich text, context.
  assert.equal(t({ text: '', blocks: [{ type: 'divider' }, { type: 'header', text: { type: 'plain_text', text: 'CloudWatch Alarm | <prod>' } }, { type: 'section', text: { type: 'mrkdwn', text: 'later' } }] }), 'CloudWatch Alarm | <prod>');
  assert.equal(t({ blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*Deploy* <https://e.com|#42> &amp; done' } }] }), '*Deploy* #42 & done');
  assert.equal(t({ blocks: [{ type: 'section', fields: [{ type: 'mrkdwn', text: '' }, { type: 'mrkdwn', text: 'Region: us-east-1' }] }] }), 'Region: us-east-1');
  assert.equal(t({ blocks: [{ type: 'rich_text', elements: [
    { type: 'rich_text_section', elements: [{ type: 'text', text: 'Hi ' }, { type: 'user', user_id: 'U1' }, { type: 'text', text: ', see ' }, { type: 'link', url: 'https://e.com', text: 'docs' }, { type: 'emoji', name: 'tada' }] },
    { type: 'rich_text_list', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }, { type: 'rich_text_section', elements: [{ type: 'link', url: 'https://e.com/2' }] }] }
  ] }] }), 'Hi @user, see docs:tada: one https://e.com/2');
  assert.equal(t({ blocks: [{ type: 'context', elements: [{ type: 'image', image_url: 'x' }, { type: 'mrkdwn', text: 'by *bot*' }, { type: 'plain_text', text: 'now' }] }] }), 'by *bot* now');
  // Attachments: title, pretext, text, blocks, first field, fallback — the first that says something.
  assert.equal(t({ text: '', attachments: [{ color: 'danger' }, { title: 'ALARM: "cpu-high" in &lt;Tokyo&gt;', text: 'details', fallback: 'fb' }] }), 'ALARM: "cpu-high" in <Tokyo>');
  assert.equal(t({ attachments: [{ pretext: 'pre', text: 'body' }] }), 'pre');
  assert.equal(t({ attachments: [{ text: 'line 1\nline 2 <https://e.com|here>' }] }), 'line 1 line 2 here');
  assert.equal(t({ attachments: [{ blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'in a block' } }], fallback: '[no preview available]' }] }), 'in a block');
  assert.equal(t({ attachments: [{ fields: [{ title: 'Status', value: 'FAILED' }], fallback: 'fb' }] }), 'Status: FAILED');
  assert.equal(t({ attachments: [{ fields: [{ title: ' ' }, { title: '', value: '' }, { value: 'second <https://e.com|field>' }], fallback: 'fb' }] }), 'second field');
  assert.equal(t({ attachments: [{ fallback: 'only a fallback' }] }), 'only a fallback');
  // Blocks before attachments; a file last.
  assert.equal(t({ blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'block' } }], attachments: [{ title: 'att' }] }), 'block');
  assert.equal(t({ text: '', blocks: [{ type: 'divider' }], attachments: [{}], files: [{ name: 'a.png' }] }), 'a.png');
  // Long text is cut to one row; anything malformed gives nothing rather than throwing.
  assert.equal(Array.from(t({ attachments: [{ title: 'x'.repeat(500) }] })).length, 200);
  for (const odd of [null, 'x', {}, { blocks: 'x', attachments: 5, files: [null] }, { blocks: [null, 7, { type: 'rich_text', elements: [null, { elements: 'x' }] }, { type: 'section', text: 'x', fields: [null] }, { type: 'context', elements: 'x' }],
    attachments: [null, 3, { title: 5, fields: [null, {}], blocks: {} }] }]) assert.equal(t(odd), '');
  let deep = { type: 'text', text: 'bottom' };
  for (let i = 0; i < 50; i++) deep = { type: 'rich_text_section', elements: [deep] };
  assert.equal(t({ blocks: [{ type: 'rich_text', elements: [deep] }] }), ''); // nesting no real message has: not followed
});

test('a to-do on an app notification without text shows the notification\'s title (issue #150)', async () => {
  const f = fakeSlack({
    'auth.test': () => ({ ok: true, url: 'https://team.slack.com/', team: 'T' }),
    'saved.list': () => saved([todo()]),
    'conversations.info': () => ({ ok: true, channel: { name: 'alerts' } }),
    'conversations.history': (p) => ({ ok: true, messages: [{ ts: p.latest, text: '', subtype: 'bot_message', attachments: [{ title: 'Amazon Q Developer: build failed', text: 'Pipeline <https://e.com|deploy>' }] }] })
  });
  const { items } = await slack.fetchSlackTasks({ secret: 'xoxc-1 xoxd-2', fetchImpl: f, cache: new Map() });
  assert.deepEqual(items.map((i) => [i.ref, i.title]), [['#alerts', 'Amazon Q Developer: build failed']]);
});
