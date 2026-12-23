const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeResponses, answersOf, buildSlots, buyableOf, itemTraits, teamVector, FEATURES } = require('../src/model/itemplan');

const gear = (items) => [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...items, ...new Array(6 - items.length).fill(0), 4, 14];
const AT = 11;
const facts = { completed: new Set([1, 2, 3, 4, 5, 9]), boots: new Set([50, 51]), base: new Map([[90, 9]]), kinds: new Map(), magic: {} };
const games = (n, items, extra = {}) => Array.from({ length: n }, (_, i) => ({ gear: gear(items), win: i % 2, order: null, quest: 0, ...extra }));

test('build order: read from the games that ended early, without any timeline', () => {
  // Everyone buys 1, then 2, then 3; item 3 is in every long game, but never first
  const list = [...games(60, [1]), ...games(60, [1, 2]), ...games(200, [3, 2, 1])];
  const { slots } = buildSlots(list, facts, AT);
  assert.deepEqual(slots.map((s) => s[0][0]), [1, 2, 3]);
});

test('build order: items belong to one build, the second item is the one bought after the first', () => {
  // Two builds: 1 then 2 (most), 3 then 4
  const list = [...games(100, [1]), ...games(80, [3]), ...games(100, [1, 2]), ...games(90, [3, 4])];
  const { slots } = buildSlots(list, facts, AT);
  assert.deepEqual(slots.slice(0, 2).map((s) => s[0][0]), [1, 2]);
  assert.ok(slots[0].some(([id]) => id === 3), 'the other first item stays an option');
});

test('build order: a game with its purchases counts at every stage; boots in the quest slot count', () => {
  const list = games(100, [2, 1, 3], { order: [2, 50, 1, 3], quest: 50 });
  const { slots, boots, bootsAt } = buildSlots(list, facts, AT);
  assert.deepEqual(slots.map((s) => s[0][0]), [2, 1, 3]);
  assert.equal(boots[0][0], 50);
  assert.equal(bootsAt, 1);
});

test('items that cannot be bought are named by the item they come from', () => {
  const items = { 3042: { specialRecipe: 3004, tags: [] }, 3004: { tags: [] }, 3170: { tags: ['Boots'], depth: 3, from: ['3006'] }, 3006: { tags: ['Boots'], depth: 2 } };
  assert.equal(buyableOf(3042, items), 3004);
  assert.equal(buyableOf(3170, items), 3006);
  const { slots } = buildSlots(games(100, [90]), facts, AT);
  assert.equal(slots[0][0][0], 9);
});

test('item traits: a reason needs a property that answers it', () => {
  const heal = FEATURES.indexOf('heal');
  assert.deepEqual(answersOf(itemTraits(1, { description: 'applies <b>40% Wounds</b>', tags: [] })), [[heal, 1]]);
  assert.deepEqual(answersOf(itemTraits(1, { description: 'Attack damage', tags: ['Damage'] })), []);
});

// Champion 1 has a third item to choose: 4 (wounds) or 5. 20 and 22 heal, 21 does not
// (two of them: the most extreme champion alone is capped, PROFILE_CAP).
function choice(n, buys, wins) {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const facts2 = { ...facts, traits: new Map([[4, ['wounds']], [5, []]]), cost: {}, magic: {} };
  const list = Array.from({ length: n }, () => {
    const heals = rnd() < 0.5;
    const has4 = rnd() < buys(heals);
    const other = heals ? (rnd() < 0.5 ? 20 : 22) : 21;
    const x = [100, 100, heals ? 20000 : 1000, 5];
    return {
      d: 1800, w: rnd() < wins(heals, has4) ? 1 : 0, b: [1, 30, 31, 32, 33], r: [other, 30, 31, 32, 33],
      gb: [gear([1, 2, has4 ? 4 : 5]), null, null, null, null], gr: [null, null, null, null, null],
      xb: [[100, 100, 1000, 5], null, null, null, null], xr: [x, null, null, null, null],
    };
  });
  return analyzeResponses(list, facts2, AT).model;
}

test('answers: an item bought more often against healing learns it; one without the property gives no reason', () => {
  const m = choice(6000, (heals) => (heals ? 0.7 : 0.3), () => 0.5);
  const heal = FEATURES.indexOf('heal');
  assert.ok(m.items[4][heal] > 0.1, `weight ${m.items[4][heal]}`);
  assert.deepEqual(m.answers[4], [[heal, 1]]);
  assert.equal(m.answers[5], undefined);
  assert.ok(teamVector([20, 30, 31, 32, 33], m.profile, m.scale)[heal] > teamVector([21, 30, 31, 32, 33], m.profile, m.scale)[heal]);
});

test('answers: results veto an item whose buyers lose exactly where it should help', () => {
  const m = choice(12000, (heals) => (heals ? 0.7 : 0.3), (heals, has4) => (has4 ? (heals ? 0.35 : 0.65) : 0.5));
  assert.equal(m.answers[4], undefined);
});
