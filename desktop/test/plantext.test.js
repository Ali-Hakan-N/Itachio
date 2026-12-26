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

test('match text: an even draft says so and claims no edge', () => {
  const t = textOf({});
  assert.equal(t.Draft, 'Even draft (50%).');
  assert.match(textOf({ winChance: 0.48 }).Draft, /slightly favors them \(48% for you\)/);
  assert.equal(t.Lanes, 'No lane is clearly won or lost by the draft.');
  assert.equal(t['Watch out'], undefined);
  assert.equal(t.Objectives, undefined);
});

test('match text: names the edges, the lanes and the damage to build against', () => {
  const t = textOf({
    winChance: 0.56, early: 3, later: 1.5, objectives: 2,
    parts: { champions: 3, synergy: 0, matchups: 2, composition: -2 },
    lanes: [{ role: 'top', ours: 1, theirs: 2, diff: 0.3, call: 'ahead' }, null, { role: 'middle', ours: 3, theirs: 4, diff: -0.3, call: 'behind' }],
    damage: { ours: 0.5, theirs: 0.2 },
  }, { plan: 'pk', mixed: false }, { plan: 'en', mixed: false });
  assert.equal(t.Draft, 'The draft favors you (56% for you). You are ahead on champion strength and matchups. They are ahead on team composition.');
  assert.match(t.Lanes, /win Top \(C1 vs C2\)\. Expect a hard lane in Mid \(C3 vs C4\)/);
  assert.match(t.Tempo, /both early and later/);
  assert.match(t['How to fight'], /range/);
  assert.match(t['Watch out'], /mostly physical: armor/);
});

test('match text: the tempo matches the numbers in every case', () => {
  for (const early of [-3, 0, 3]) for (const later of [-3, 0, 3]) {
    const { Tempo } = textOf({ early, later });
    assert.ok(Tempo.length > 20);
    if (early > 0 && later < 0) assert.match(Tempo, /You are stronger in the first/);
    if (early < 0 && later > 0) assert.match(Tempo, /They are stronger .* you are later/);
  }
});

test('reasons: champions are named after what they bring', () => {
  assert.equal(reasonText([{ text: 'healing', champions: [1, 2] }, { text: 'tanks', champions: [] }], nameOf), 'vs healing (C1, C2), tanks');
  assert.equal(reasonText([], nameOf), '');
  assert.match(focusText({ kind: 'carry', championId: 5 }, nameOf), /^C5 /);
});

test('match text: enemy players are told only when there is something to say', () => {
  const text = (players) => { const t = matchText({ plan: base, players, nameOf }).find((x) => x.title === 'Enemy players'); return t && plain(t.text); };
  assert.equal(text([]), undefined);
  assert.equal(
    text([{ role: 'top', championId: 1, kinds: ['dies', 'new'], deaths: 9.14 }, { role: 'middle', championId: 2, kinds: ['safe'], deaths: 4 }]),
    'Die often, look for kills: C1 (Top, 9.1). New to their champion, test them early: C1 (Top). Rarely die, do not force it: C2 (Mid, 4.0).',
  );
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
