const test = require('node:test');
const assert = require('node:assert/strict');
const { multipliers, fitPrior, learnBlind, matchupSpread, publishWeights } = require('../src/model/weights');
const { learnPlayer, learnScout, learnPersonal } = require('../src/players/learn');
const { DEFAULT_WEIGHTS } = require('../../desktop/src/renderer/model');

// Repeatable random numbers
function random(seed) {
  let s = seed;
  const next = () => {
    s = (Math.imul(s, 48271) >>> 0) % 2147483647 || 1;
    return s / 2147483647;
  };
  return { next, normal: () => Math.sqrt(-2 * Math.log(next() || 1e-9)) * Math.cos(2 * Math.PI * next()) };
}

// Games whose result follows the model plus k times each term
function games(n, ks, seed = 7, size = 0.3) {
  const r = random(seed);
  const X = [];
  const y = [];
  for (let i = 0; i < n; i++) {
    const x = [1, 0.3 * r.normal(), ...ks.map(() => size * r.normal())];
    const z = x[1] + ks.reduce((a, k, j) => a + k * x[j + 2], 0);
    X.push(x);
    y.push(r.next() < 1 / (1 + Math.exp(-z)) ? 1 : 0);
  }
  return { X, y };
}

test('weights: with many matches the results decide, with few the hand-set value stays', () => {
  const many = games(40000, [0, 1, 1.6]);
  const learned = multipliers(many.X, many.y, ['nothing', 'right', 'more']);
  assert.ok(learned.nothing.value < 0.15, `${learned.nothing.value}`);
  assert.ok(Math.abs(learned.right.value - 1) < 0.15, `${learned.right.value}`);
  assert.ok(learned.more.value > 1.35, `${learned.more.value}`);

  const few = games(60, [0, 1, 1.6], 7, 0.05);
  for (const k of Object.values(multipliers(few.X, few.y, ['nothing', 'right', 'more']))) assert.ok(Math.abs(k.value - 1) < 0.35, `${k.value}`);
});

test('weights: a term never turns around, however the results look', () => {
  const { X, y } = games(20000, [-1, 1]);
  const { bad, good } = multipliers(X, y, ['bad', 'good']);
  assert.equal(bad.value, 0);
  assert.ok(bad.data < -0.7, 'what the results say alone is still reported');
  assert.ok(Math.abs(good.value - 1) < 0.2);
});

test('weights: the prior alone decides without any games', () => {
  assert.ok(Math.abs(fitPrior([[1]], [1], [{ mean: 0.8, sd: 1e-3 }]).w[0] - 0.8) < 1e-3);
});

test('pick order risk: the spread of the true matchups is told apart from the noise of few games', () => {
  const r = random(3);
  const pairs = (spread) => Array.from({ length: 1500 }, () => {
    const n = 30 + Math.floor(r.next() * 400);
    return [spread * r.normal() + (0.4 / Math.sqrt(n)) * r.normal(), n];
  });
  assert.ok(Math.abs(matchupSpread(pairs(0.05)).spread - 0.05) < 0.006);
  assert.ok(matchupSpread(pairs(0.005)).spread < 0.015);

  const laneVs = [0.045, 0.01, 0.04, 0.015, 0.008].flatMap((spread, role) => pairs(spread).map(([d, n], i) => [role, i, i + 5000, (d * n) / (n + 20), n]));
  const blind = learnBlind({ early: { laneMean: {}, laneVs } });
  assert.ok(blind.top.value > blind.bottom.value && blind.middle.value > blind.bottom.value);
  assert.ok(blind.bottom.value > blind.utility.value);
  assert.equal(learnBlind({ early: { laneMean: {}, laneVs: laneVs.slice(0, 50) } }), null, 'too few lane matchups: nothing learned');
  assert.equal(learnBlind({}), null);
});

// Two players; how well they play a champion carries over to the next game on it
function history(n) {
  const r = random(11);
  return new Map(['p1', 'p2'].map((id) => [id, Array.from({ length: n }, (_, i) => {
    const champion = 1 + (i % 2);
    const good = (id === 'p1') === (champion === 1);
    const kills = Math.round(Math.max(0, (good ? 10 : 3) + r.normal()));
    return { id: `${id}${i}`, start: i, patch: '16.1', side: 'b', role: 2, lineup: '', dur: 1800, k: kills, d: good ? 3 : 7, a: 5, m: { b: [11, 12, champion, 13, 14], r: [21, 22, 23, 24, 25], w: r.next() < (good ? 0.6 : 0.4) ? 1 : 0 } };
  })]));
}

test('players: play on the champion teaches the player score, and nothing counts against a player', () => {
  const byPlayer = history(400);
  const w = learnPlayer({ byPlayer });
  assert.ok(w.championPlay > 0.7 && w.championPlay > w.allPlay, JSON.stringify(w));
  for (const k of ['championWins', 'allWins', 'championPlay', 'allPlay', 'games']) assert.ok(w[k] >= 0, k);
  assert.deepEqual(Object.keys(w).filter((k) => k !== 'samples').sort(), Object.keys(DEFAULT_WEIGHTS.player).sort());
  assert.equal(learnPlayer({ byPlayer: history(50) }), null);
});

test('players: usual deaths follow the games role by role, roles without games keep theirs', () => {
  const s = learnScout({ data: { champ: {}, off: [0, 0, 0, 0, 0] }, byPlayer: history(1000) });
  assert.ok(s.deaths.middle < DEFAULT_WEIGHTS.scout.deaths.middle, `${s.deaths.middle}`);
  assert.equal(s.deaths.top, DEFAULT_WEIGHTS.scout.deaths.top);
  assert.ok(s.prior > 0);
});

test('players: the share of a personal gain stays inside its range', () => {
  const champ = Object.fromEntries([1, 2, 11, 12, 13, 14, 21, 22, 23, 24, 25].flatMap((c) => [0, 1, 2, 3, 4].map((r) => [`${c}:${r}`, [c * 0.001, 500, 1]])));
  const p = learnPersonal({ data: { matches: 1000, champ, off: [0, 0, 0, 0, 0], bias: 0, tags: {} }, byPlayer: history(400), mastery: new Map() });
  assert.ok(p.gain.value >= 0 && p.gain.value <= 2 && p.loss.value >= 0 && p.loss.value <= 2);
});

test('weights: a section is written next to the others, and nothing learned writes nothing', async () => {
  const writes = [];
  const client = {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { value: JSON.stringify({ blind: { top: 1 }, terms: { pairs: { value: 1 } } }) }, error: null }) }) }),
      upsert: async (row) => (writes.push(row), { error: null }),
    }),
  };
  await publishWeights(client, { terms: { pairs: { value: 0.5, data: 0.4, dataSe: 0.1 } }, personal: null }, () => {});
  assert.deepEqual(JSON.parse(writes[0].value), { blind: { top: 1 }, terms: { pairs: { value: 0.5, data: 0.4, dataSe: 0.1 } } });
  await publishWeights(client, { terms: null }, () => {});
  assert.equal(writes.length, 1);
});
