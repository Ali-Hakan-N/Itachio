const test = require('node:test');
const assert = require('node:assert/strict');
const { planItems, teamVector } = require('../src/main/itemplan');
const collector = require('../../collector/src/model/itemplan');

const P = (o = {}) => [o.magic ?? 500, o.phys ?? 500, o.heal || 0, o.cc || 0, o.assassin || 0, o.tank || 0, o.attack || 0, o.shield || 0];
// 10 heals a lot, 11 is a tank, 1-5 are average
const responses = {
  features: ['magic', 'heal', 'cc', 'assassin', 'tank', 'attack', 'shield'],
  profile: { 1: P(), 2: P(), 3: P(), 4: P(), 5: P(), 10: P({ heal: 100 }), 11: P({ tank: 1 }) },
  scale: { mean: [0.5, 20, 0, 0.2, 0.2, 0, 0], sd: [0.1, 40, 1, 0.4, 0.4, 1, 1] },
  items: { 200: [0, 0.4, 0, 0, 0, 0, 0], 201: [0, 0.4, 0, 0, 0, 0, 0], 202: [0, 0, 0, 0, 0.4, 0, 0] },
  answers: { 200: [[1, 1]], 202: [[4, 1]] }, exclusive: [[200, 102]],
};
const items = {
  slots: [[[100, 0.8]], [[101, 0.5], [102, 0.3]], [[102, 0.5], [103, 0.3]]],
  shoes: [[50, 0.7], [51, 0.3]], bootsAt: 1, path: [{ id: 100, parts: [1] }],
  odds: [[200, 0.1], [201, 0.1], [202, 0.1]],
};
const healers = [10, 1, 2, 3, 4];

test('item plan: the usual order against an average team, boots where they are bought', () => {
  const { steps, situational } = planItems(items, [1, 2, 3, 4, 5], responses);
  assert.deepEqual(steps.map((s) => s.id), [100, 50, 101, 102]);
  assert.deepEqual(steps[0].parts, [1]);
  assert.deepEqual(situational, []);
});

test('item plan: healing brings the item that answers it, names who heals and what it replaces', () => {
  const { situational } = planItems(items, healers, responses);
  assert.deepEqual(situational.map((s) => s.id), [200], 'not 201: bought as often, but it does nothing against healing');
  assert.deepEqual(situational[0].reasons, [{ text: 'healing', champions: [10] }]);
  assert.equal(situational[0].insteadOf, 102, 'it cannot be bought together with 102');
});

test('item plan: an answer that is a choice of a slot moves into the build', () => {
  const slots = [[[100, 0.8]], [[101, 0.35], [200, 0.3]]];
  const plan = (enemies) => planItems({ ...items, slots }, enemies, responses).steps.map((s) => s.id);
  assert.deepEqual(plan([1, 2, 3, 4, 5]), [100, 50, 101]);
  assert.deepEqual(plan(healers), [100, 50, 200]);
});

test('item plan: without responses the usual build, without slots none', () => {
  assert.deepEqual(planItems(items, healers, null).steps.map((s) => s.id), [100, 50, 101, 102]);
  assert.equal(planItems({ core: [100] }, healers, responses), null);
});

test('item plan: the app and the collector read an enemy team the same way', () => {
  const ours = teamVector([10, 11, 1, 2, 99], responses);
  const theirs = collector.teamVector([10, 11, 1, 2, 99], responses.profile, responses.scale);
  ours.forEach((v, i) => assert.ok(Math.abs(v - theirs[i]) < 1e-12));
});
