const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../src/renderer/model');

const rem = (...positions) => positions.map((position, i) => ({ p: { cellId: i, position }, poolDepth: null }));
const seq = (rounds) => rounds.map(([cellId, ally, round]) => ({ cellId, ally, completed: false, round }));

test('planner: safe roles pick first, solo lanes wait for the enemy to show', () => {
  // slots 0-4 are ours; the enemy picks between ours, so later slots see more of them
  const remaining = rem('top', 'middle', 'bottom', 'jungle', 'utility');
  const sequence = seq([[0, true, 0], [10, false, 1], [11, false, 1], [1, true, 2], [2, true, 2], [12, false, 3], [13, false, 3], [3, true, 4], [4, true, 4], [14, false, 5]]);
  const { order } = Engine.planPickOrder({ remaining, sequence });
  assert.ok(order.indexOf(4) < order.indexOf(0), 'support before top');
  assert.ok(order.indexOf(0) > 0, 'top is not first');
});

test('planner: an opponent already on the board is countered at once', () => {
  const remaining = rem('jungle', 'utility', 'middle');
  const sequence = seq([[0, true, 0], [1, true, 1], [2, true, 2], [10, false, 3]]);
  const { order } = Engine.planPickOrder({ remaining, enemyPicks: [{ championId: 5, position: 'middle' }], sequence });
  assert.equal(order[0], 2, 'mid first, the enemy mid is known');
});

test('planner: a small saving does not reorder, a large one does', () => {
  const remaining = rem('jungle', 'bottom', 'utility');
  const plan = Engine.planPickOrder({ remaining, sequence: [] });
  const shown = [1, 0, 2];
  assert.ok(plan.costOf(shown) - plan.costOf(plan.order) < 4, 'swapping two safe roles is not worth a change');
  const solo = rem('top', 'utility');
  const p2 = Engine.planPickOrder({ remaining: solo, sequence: seq([[0, true, 0], [10, false, 1], [11, false, 2], [1, true, 3]]) });
  assert.ok(p2.costOf([0, 1]) - p2.costOf(p2.order) >= 4, 'top first costs a lot while the enemy is unseen');
  assert.deepEqual(p2.order, [1, 0]);
});

test('planner: a revealed lane opponent is countered next, even for a safe role behind it', () => {
  // the enemy top is known; support and jungle come before top in the client's order
  const remaining = rem('utility', 'jungle', 'top');
  const sequence = seq([[0, true, 0], [1, true, 1], [2, true, 2], [10, false, 3]]);
  const { order } = Engine.planPickOrder({ remaining, enemyPicks: [{ championId: 5, position: 'top' }], sequence });
  assert.equal(order[0], 2, 'top picks right away');
});

test('planner: every role answers its own lane opponent as soon as it shows', () => {
  for (const shown of ['top', 'jungle', 'middle', 'bottom', 'utility']) {
    const others = ['top', 'jungle', 'middle', 'bottom', 'utility'].filter((x) => x !== shown);
    const remaining = rem(...others, shown); // last in the client's order
    const sequence = seq([[0, true, 1], [1, true, 1], [11, false, 2], [12, false, 2], [2, true, 3], [3, true, 3], [13, false, 4], [14, false, 4], [4, true, 5]]);
    const { order } = Engine.planPickOrder({ remaining, enemyPicks: [{ championId: 5, position: shown }], sequence });
    assert.equal(order[0], 4, `${shown} picks next`);
  }
});

test('planner: with several opponents shown, the solo lane answers first and unseen lanes wait', () => {
  const remaining = rem('bottom', 'utility', 'jungle', 'middle');
  const enemyPicks = [{ championId: 5, position: 'jungle' }, { championId: 6, position: 'middle' }];
  const sequence = seq([[0, true, 0], [1, true, 0], [10, false, 1], [11, false, 1], [2, true, 2], [3, true, 2]]);
  const { order } = Engine.planPickOrder({ remaining, enemyPicks, sequence });
  assert.deepEqual(order.slice(0, 2), [3, 2]);
});

// Blue and red side of a normal draft: who picks in which round
const BLUE = seq([[0, true, 0], [10, false, 1], [11, false, 1], [1, true, 2], [2, true, 2], [12, false, 3], [13, false, 3], [3, true, 4], [4, true, 4], [14, false, 5]]);
const RED = seq([[10, false, 0], [0, true, 1], [1, true, 1], [11, false, 2], [12, false, 2], [2, true, 3], [3, true, 3], [13, false, 4], [14, false, 4], [4, true, 5]]);
const FIVE = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const planFor = (sequence, positions, pools = {}) => {
  const remaining = positions.map((position, cellId) => ({ p: { cellId, position }, poolDepth: pools[position] ?? null }));
  return Engine.planPickOrder({ remaining, sequence }).order.map((cellId) => positions[cellId]);
};

test('planner: on either side nobody picks after top and mid with more of the enemy shown', () => {
  for (const sequence of [BLUE, RED]) {
    const rounds = sequence.filter((x) => x.ally).map((x) => x.round);
    for (const positions of [FIVE, [...FIVE].reverse(), ['middle', 'top', 'utility', 'jungle', 'bottom']]) {
      const order = planFor(sequence, positions);
      const roundOf = (role) => rounds[order.indexOf(role)];
      const others = Math.max(...['jungle', 'bottom', 'utility'].map(roundOf));
      assert.ok(roundOf('top') >= others && roundOf('middle') >= others, `${positions.join()} -> ${order.join()}`);
    }
  }
});

test('planner: a narrow pool does not cost the solo lanes their counter pick', () => {
  const order = planFor(BLUE, FIVE, { top: 8, middle: 1, jungle: 6, bottom: 6, utility: 6 });
  assert.deepEqual(order.slice(3).sort(), ['middle', 'top']);
  // Between the two, the deeper pool has the last pick
  assert.equal(planFor(RED, FIVE, { top: 8, middle: 1 })[4], 'top');
  assert.equal(planFor(RED, FIVE, { top: 1, middle: 8 })[4], 'middle');
});

test('stabilizer: a zero delay switches at once', () => {
  const r = Engine.stabilizePickOrder([1, 2], null, [2, 1], 0, 0, true, 30, 4);
  assert.deepEqual(r.order, [2, 1]);
});

test('planner: a flex pick counts as the lane it is more likely to take', () => {
  // the enemy pick has no known role: 60% top, 40% mid
  const model = { heuristics: false, pointsPerLogit: 150, center: 0, shareFloor: 0.002, off: [0, 0, 0, 0, 0], champ: { '5:0': [0, 600, 0.6], '5:2': [0, 400, 0.4], '6:0': [0.1, 900, 1], '7:2': [-0.1, 900, 1] }, syn: [], vs: [], ts: {}, tv: {}, tags: {} };
  const positions = ['utility', 'bottom', 'jungle', 'middle', 'top'];
  const remaining = rem(...positions);
  const sequence = RED.filter((x) => x.round > 0).map((x) => ({ ...x }));
  const { order } = Engine.planPickOrder({ model, remaining, enemyPicks: [{ championId: 5, position: '' }], sequence });
  assert.equal(positions[order[0]], 'top');
});
