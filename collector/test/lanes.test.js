const test = require('node:test');
const assert = require('node:assert/strict');
const { laneLeads } = require('../src/model/lanes');

// The lead (laneOf entry 4) of every role; blue wins by the leads that decide
function matches(n) {
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  return Array.from({ length: n }, () => {
    const blue = [0, 1, 2, 3, 4].map(() => (rnd() < 0.5 ? 1 : 0));
    const top = rnd() < 0.5 ? 100 : 101; // 100 decides games when ahead, 101 does not
    const d = blue.map((v) => (v ? 1 : -1));
    const p = 0.5 + (top === 100 ? 0.3 : 0) * d[0] + 0.1 * d[3];
    const lane = (v) => [0, 0, 0, 0, v];
    return { w: rnd() < p ? 1 : 0, b: [top, 2, 3, 4, 5], r: [6, 7, 8, 9, 10], lb: blue.map(lane), lr: blue.map((v) => lane(1 - v)) };
  });
}

test('lane leads: a role is worth what its lead decides, a champion what its own does beyond that', () => {
  const m = laneLeads(matches(12000));
  assert.ok(Math.abs(m.roles[3] - 0.1) < 0.03, `bot ${m.roles[3]}`);
  assert.ok(Math.abs(m.roles[2]) < 0.03, `mid ${m.roles[2]}`);
  assert.ok(m.champ['100:0'][0] > 0.05 && m.champ['101:0'][0] < -0.05);
  assert.ok(Math.abs(m.champ['100:0'][1] - 0.5) < 0.03);
});

test('lane leads: nothing from too few matches or without early data', () => {
  assert.equal(laneLeads(matches(50)), null);
  assert.equal(laneLeads(matches(3000).map(({ lb, lr, ...m }) => m)), null);
});
