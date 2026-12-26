const test = require('node:test');
const assert = require('node:assert/strict');
const { matchText, focusText, reasonText, plain, html } = require('../src/renderer/plantext');

const nameOf = (id) => `C${id}`;
const base = {
  winChance: 0.5, edge: 1, early: 0, later: 0, objectives: 0,
  parts: { champions: 0, synergy: 0, matchups: 0, composition: 0 },
  lanes: [], damage: { ours: 0.5, theirs: 0.5 },
};
const textOf = (plan, ours = null, theirs = null) => Object.fromEntries(matchText({ plan: { ...base, ...plan }, ours, theirs, nameOf }).map((t) => [t.title, plain(t.text)]));

test('match text: only what a player can act on; an even draft claims nothing', () => {
  assert.deepEqual(textOf({}), {});
  const t = textOf({}, { plan: 'en', mixed: true });
  assert.deepEqual(t, { 'Win by': 'Set up around objectives first and fight there.' });
});

test('match text: the own lane first, then the other lanes, the timing and what to build against', () => {
  const plan = {
    winChance: 0.56, early: 3, later: 1.5, objectives: 2,
    lanes: [
      { role: 'top', ours: 1, theirs: 2, diff: 0.3, call: 'ahead' },
      { role: 'jungle', ours: 5, theirs: 6, diff: -0.4, call: 'behind' },
      { role: 'middle', ours: 3, theirs: 4, diff: -0.3, call: 'behind' },
    ],
    damage: { ours: 0.5, theirs: 0.2 },
  };
  const text = (role) => matchText({ plan: { ...base, ...plan }, role, ours: { plan: 'pk' }, theirs: { plan: 'en' }, nameOf });
  const top = text('top');
  assert.equal(top[0].title, 'Your lane');
  assert.match(plain(top[0].text), /^You should win against C2: trade early/);
  const t = Object.fromEntries(top.map((x) => [x.title, plain(x.text)]));
  assert.equal(t.Map, 'Do not invest in Mid (C3).', 'neither the own lane nor the jungle is a lane to play through');
  assert.match(t.When, /both early and later/);
  assert.match(t['Win by'], /range/);
  assert.match(t.Objectives, /contest every one/);
  assert.match(t['Watch out'], /physical damage: buy armor/);
  assert.match(plain(text('jungle')[0].text), /^They are faster against C6: avoid 1v1s/);
  assert.equal(plain(text('').find((x) => x.title === 'Map').text), 'Play through Top (C1). Do not invest in Mid (C3).');
});

test('match text: the map follows the jungle focus, whatever the lanes alone say', () => {
  const lanes = [
    { role: 'top', ours: 1, theirs: 2, diff: 0.3, call: 'ahead' }, { role: 'middle', ours: 3, theirs: 4, diff: -0.3, call: 'behind' },
    { role: 'bottom', ours: 7, theirs: 8, diff: 0, call: 'even' }, { role: 'utility', ours: 9, theirs: 10, diff: -0.3, call: 'behind' },
  ];
  // Bot is worth the most though less than usual, mid more than usual, top less
  const focus = { lanes: [{ lane: 'bottom', trend: 'less' }, { lane: 'middle', trend: 'more' }, { lane: 'top', trend: 'less' }] };
  const map = (role) => plain(matchText({ plan: { ...base, lanes }, role, focus, nameOf }).find((t) => t.title === 'Map').text);
  assert.equal(map('jungle'), 'Play through Bot (C7, C9) and Mid (C3). Do not invest in Top (C1).');
  assert.equal(map('top'), 'Play through Bot (C7, C9) and Mid (C3).', 'nobody is told to leave their own lane');
});

test('match text: a team between two plans plays the stronger one, one without any takes objectives', () => {
  const types = [{ key: 'pe', name: 'Protect the Carry' }, { key: 'en', name: 'Front-to-Back' }];
  const t = textOf({}, { plan: 'pe', mixed: true, types }, { plan: 'en', mixed: true, types: types.slice().reverse() });
  assert.match(t['Win by'], /around your carry/);
  assert.match(t['Watch out'], /front-to-back/);
  assert.equal(textOf({}, null, { plan: 'en', mixed: true, types: [] })['Watch out'], undefined);
});

test('match text: the timing matches the numbers in every case', () => {
  for (const early of [-3, 0, 3]) for (const later of [-3, 0, 3]) {
    const { When } = textOf({ early, later });
    if (!early && !later) assert.equal(When, undefined);
    else assert.ok(When.length > 20);
    if (early > 0 && later < 0) assert.match(When, /^Stronger in the first/);
    if (early < 0 && later > 0) assert.match(When, /^They are stronger .* comes later/);
  }
});

test('reasons: champions are named after what they bring', () => {
  assert.equal(reasonText([{ text: 'healing', champions: [1, 2] }, { text: 'tanks', champions: [] }], nameOf), 'vs healing (C1, C2), tanks');
  assert.equal(reasonText([], nameOf), '');
  assert.match(focusText({ kind: 'carry', championId: 5 }, nameOf), /^C5 /);
});

test('match text: the lane opponent is read in the own lane, the others are targets', () => {
  const lanes = [{ role: 'top', ours: 9, theirs: 1, diff: 0, call: 'even' }];
  const text = (players) => Object.fromEntries(matchText({ plan: { ...base, lanes }, role: 'top', players, nameOf }).map((x) => [x.title, plain(x.text)]));
  assert.equal(text([]).Targets, undefined);
  const t = text([
    { role: 'top', championId: 1, kinds: ['dies', 'new'], deaths: 9.14 },
    { role: 'middle', championId: 2, kinds: ['safe'], deaths: 4 },
    { role: 'bottom', championId: 3, kinds: ['dies'], deaths: 9 },
  ]);
  assert.match(t['Your lane'], /This player dies often: look for kills\. This player is new to the champion: test them early\.$/);
  assert.equal(t.Targets, 'Die often: C3 (Bot). Hard to kill: C2 (Mid).');
});

test('match text: the words that matter are marked, and every mark becomes a tag', () => {
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/'/g, '&#39;');
  assert.equal(html("{+good} <x> {-bad} {!Kai'Sa}", esc), '<b class="kw up">good</b> &lt;x> <b class="kw down">bad</b> <b class="kw key">Kai&#39;Sa</b>');
  for (const early of [-3, 0, 3]) for (const later of [-3, 0, 3]) for (const winChance of [0.42, 0.5, 0.58]) for (const k of ['en', 'pk', 'pe', 'pi', 'sp']) {
    const lanes = [{ role: 'top', ours: 1, theirs: 2, diff: 0.3, call: 'ahead' }, { role: 'middle', ours: 3, theirs: 4, diff: -0.3, call: 'behind' }];
    const plan = { ...base, winChance, early, later, objectives: early, lanes, damage: { ours: 0.9, theirs: 0.1 }, parts: { champions: 3, synergy: 0, matchups: 2, composition: -2 } };
    for (const t of matchText({ plan, ours: { plan: k }, theirs: { plan: k }, players: [{ role: 'top', championId: 1, kinds: ['dies', 'new'], deaths: 9 }], nameOf })) {
      assert.match(t.text, /\{[+\-!]/, t.title);
      assert.doesNotMatch(html(t.text, esc), /[{}]/, t.text);
    }
  }
});
