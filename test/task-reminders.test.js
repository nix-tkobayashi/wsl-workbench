const test = require('node:test');
const assert = require('node:assert/strict');
const rem = require('../src/task-reminders');

const base = { ws: 'Ubuntu:/home/u/p', panel: 'github', panelTitle: 'GitHub', id: 'pr-1', title: '#1 Fix', url: 'https://github.com/o/r/pull/1', at: 1000, rid: 'r1' };

test('normalize: drops invalid entries, keeps one per task (last wins), soonest first', () => {
  const list = rem.normalize([
    { ...base, at: 5000 },
    { ...base, id: 'b', at: 2000 },
    { ...base, at: 3000 },
    { ...base, id: '', at: 1 },
    { ...base, id: 'c', at: 'x' },
    { ...base, id: 'd', at: -1 },
    null, 'garbage',
    { ...base, id: 'e', url: 'javascript:alert(1)', at: 4000 }
  ]);
  assert.deepEqual(list.map((r) => [r.id, r.at]), [['b', 2000], ['pr-1', 3000], ['e', 4000]]);
  assert.equal(list.find((r) => r.id === 'e').url, '', 'only http(s) links are kept');
  assert.deepEqual(rem.normalize({}), []);
});

test('normalize: numeric ids become strings, capped at MAX', () => {
  assert.equal(rem.normalize([{ ...base, id: 42 }])[0].id, '42');
  assert.equal(rem.normalize([{ ...base, rid: 5 }])[0].rid, '', 'rid kept only as text');
  const many = Array.from({ length: rem.MAX + 10 }, (_, i) => ({ ...base, id: `t${i}`, at: 1000 + i }));
  assert.equal(rem.normalize(many).length, rem.MAX);
});

test('setReminder: adds, replaces the same task, removes with at null', () => {
  let list = rem.setReminder([], base);
  assert.equal(list.length, 1);
  list = rem.setReminder(list, { ...base, at: 9000 });
  assert.deepEqual(list.map((r) => r.at), [9000]);
  list = rem.setReminder(list, { ...base, panel: 'gitlab', at: 100 });
  assert.equal(list.length, 2, 'another panel is another task');
  list = rem.setReminder(list, { ...base, at: null });
  assert.deepEqual(list.map((r) => r.panel), ['gitlab']);
  assert.deepEqual(rem.setReminder([{ ...base, id: 7 }], { ...base, id: 7, at: null }), [], 'numeric id removed too');
});

test('forWorkspace / dueToAlert: per workspace, due once per time', () => {
  const list = [base, { ...base, id: 'later', at: 99999 }, { ...base, ws: 'Other:/x', at: 10 }];
  assert.deepEqual(rem.forWorkspace(list, base.ws).map((r) => r.id), ['pr-1', 'later']);
  const alerted = new Set();
  const due = rem.dueToAlert(list, 5000, alerted);
  assert.deepEqual(due.map((r) => r.ws), ['Other:/x', base.ws]);
  for (const r of due) alerted.add(rem.alertKey(r));
  assert.deepEqual(rem.dueToAlert(list, 5000, alerted), [], 'not alerted twice');
  const snoozed = rem.setReminder(list, { ...base, at: 6000, rid: 'r2' });
  assert.deepEqual(rem.dueToAlert(snoozed, 7000, alerted).map((r) => r.id), ['pr-1'], 'set anew: alerts again');
  const again = rem.setReminder(list, { ...base, rid: 'r3' });
  assert.deepEqual(rem.dueToAlert(again, 5000, alerted).map((r) => r.id), ['pr-1'], 'same time, new setting: alerts again');
});

test('presets: 1h, 3h, today 17:00 only while ahead, tomorrow 9:00', () => {
  const morning = new Date(2026, 11, 11, 10, 0);
  assert.deepEqual(rem.presets(morning).map((p) => p.key), ['in1h', 'in3h', 'today17', 'tomorrow9']);
  assert.equal(rem.presets(morning)[2].at, new Date(2026, 11, 11, 17, 0).getTime());
  assert.equal(rem.presets(morning)[3].at, new Date(2026, 11, 12, 9, 0).getTime());
  const evening = new Date(2026, 11, 31, 18, 0);
  assert.deepEqual(rem.presets(evening).map((p) => p.key), ['in1h', 'in3h', 'tomorrow9']);
  assert.equal(rem.presets(evening)[2].at, new Date(2027, 0, 1, 9, 0).getTime(), 'rolls over the year');
});

test('toLocalInput / fromLocalInput round trip; rejects bad values', () => {
  const at = new Date(2026, 0, 5, 7, 3).getTime();
  assert.equal(rem.toLocalInput(at), '2026-01-05T07:03');
  assert.equal(rem.fromLocalInput('2026-01-05T07:03'), at);
  assert.equal(rem.fromLocalInput('2026-02-30T10:00'), null);
  assert.equal(rem.fromLocalInput(''), null);
  assert.equal(rem.fromLocalInput('tomorrow'), null);
});

test('atLabel: time today, date otherwise, year when not this year', () => {
  const now = new Date(2026, 11, 11, 9, 0);
  assert.equal(rem.atLabel(new Date(2026, 11, 11, 14, 5).getTime(), now), '14:05');
  assert.equal(rem.atLabel(new Date(2026, 11, 24, 9, 0).getTime(), now), '12/24 09:00');
  assert.equal(rem.atLabel(new Date(2027, 0, 2, 9, 0).getTime(), now), '2027/1/2 09:00');
});

test('normalize: task identity is never cut short', () => {
  const longId = `https://example.com/${'x'.repeat(800)}`;
  assert.equal(rem.normalize([{ ...base, id: longId }])[0].id, longId);
  assert.deepEqual(rem.normalize([{ ...base, id: 'y'.repeat(5000) }]), [], 'too long: not kept at all');
});

test('shortLabel: time today, just the date otherwise', () => {
  const now = new Date(2026, 11, 11, 9, 0);
  assert.equal(rem.shortLabel(new Date(2026, 11, 11, 14, 5).getTime(), now), '14:05');
  assert.equal(rem.shortLabel(new Date(2026, 11, 24, 9, 0).getTime(), now), '12/24');
  assert.equal(rem.shortLabel(new Date(2027, 0, 2, 9, 0).getTime(), now), '1/2');
});
