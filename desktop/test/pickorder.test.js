const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../src/renderer/model');
const { createOrder, createSwapper } = require('../src/renderer/pickorder');

// A draft as the client runs it: a slot keeps its cell, a swap moves the players between cells
// and gives every swap a new id, and swaps work until a player locks in, also in our own turn.
const ROLES = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const BLUE = [[0, 1, 0], [10, 0, 1], [11, 0, 1], [1, 1, 2], [2, 1, 2], [12, 0, 3], [13, 0, 3], [3, 1, 4], [4, 1, 4], [14, 0, 5]];
const RED = [[10, 0, 0], [0, 1, 1], [1, 1, 1], [11, 0, 2], [12, 0, 2], [2, 1, 3], [3, 1, 3], [13, 0, 4], [14, 0, 4], [4, 1, 5]];
const SOLO = ['top', 'middle'];
const permutations = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => permutations([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));

// The same situation always has the same plan: worked out once
const plans = new Map();
function planOf(side, at, locked, shown, round, rated) {
  const key = [side === BLUE, at, [...locked], shown, round].join('|');
  if (!plans.has(key)) {
    const sequence = side.map(([cellId, ally, r]) => ({ cellId, ally: !!ally, round: r, completed: r < round || (!!ally && locked.has(cellId)) }));
    const { order, costOf } = Engine.planPickOrder({ remaining: rated, sequence, enemyPicks: shown.map((position, i) => ({ championId: 900 + i, position })) });
    const costs = new Map();
    plans.set(key, { order, costOf: (o) => { const k = o.join(); if (!costs.has(k)) costs.set(k, costOf(o)); return costs.get(k); } });
  }
  return plans.get(key);
}

/** Plays one draft; every player in `itachio` runs the app. Returns { picks: [{ role, shown, unseen }], swaps, asked } */
function play(side, home, enemy, { itachio = ROLES, turnMs = 20000 } = {}) {
  const at = [...home]; // cell -> role of the player sitting there
  const locked = new Set();
  const shown = [];
  const groups = [...new Set(side.map((x) => x[2]))].map((r) => side.filter((x) => x[2] === r && x[1]).map((x) => x[0])).filter((g) => g.length > 1);
  const apps = new Map(itachio.map((role) => [role, { order: createOrder(Engine), swapper: createSwapper() }]));
  let id = 0;
  let now = 0;
  let sent = null; // { id, from, to } roles
  let ids = new Map();
  const renew = () => { ids = new Map([0, 1, 2, 3, 4].map((cell) => [cell, (id += 1)])); };
  renew();
  const picks = [];
  let swaps = 0;
  let asked = 0;
  const tick = (round) => {
    for (const [role, app] of apps) {
      const local = at.indexOf(role);
      if (locked.has(local)) continue;
      const rated = at.map((position, cellId) => ({ p: { cellId, position }, poolDepth: null })).filter((r) => !locked.has(r.p.cellId));
      if (rated.length < 2) continue;
      const plan = planOf(side, at, locked, shown, round, rated);
      const locks = `${shown.join()}|${[...locked].join()}`;
      const { suggested, waitMs } = app.order.update({ gameId: 1, rated, plan, locks, now });
      const trades = Engine.pickOrderTrades(rated, suggested, groups);
      const list = at.map((other, cellId) => ({ id: ids.get(cellId), cellId, state: !sent ? 'AVAILABLE' : sent.from === role && sent.to === other ? 'SENT' : sent.to === role && sent.from === other ? 'RECEIVED' : 'INVALID' })).filter((x) => x.cellId !== local && !locked.has(x.cellId));
      const { send } = app.swapper.next({ gameId: 1, swaps: list, local, rated, plan, trades, locks, settled: waitMs === null, now });
      if (!send) continue;
      if (send.action === 'request') {
        asked += 1;
        sent = { from: role, to: at[send.cellId] };
      } else if (send.action === 'accept') {
        [at[local], at[send.cellId]] = [at[send.cellId], at[local]];
        swaps += 1;
        sent = null;
        renew();
      } else sent = null;
    }
  };
  const pass = (ms, round) => { for (let t = 0; t < ms; t += 250) { now += 250; tick(round); } };
  pass(30000, 0); // bans
  let e = 0;
  for (let round = 0; round <= 5; round += 1) {
    const step = side.filter((x) => x[2] === round);
    pass(turnMs, round);
    if (!step[0][1]) for (const _ of step) shown.push(enemy[e++]);
    else {
      const unseen = at.filter((r, c) => !locked.has(c) && !shown.includes(r));
      const open = at.filter((r, c) => !locked.has(c) && shown.includes(r));
      const now2 = step.map(([cell]) => at[cell]);
      for (const [cell] of step) locked.add(cell);
      picks.push({ now: now2, open, unseen });
    }
  }
  return { picks, swaps, asked };
}

test('every draft: shown lanes are answered in the next turn, top and mid pick blind only when nothing else is left', () => {
  for (const side of [BLUE, RED]) for (const enemy of permutations(ROLES)) for (const home of [ROLES, ['middle', 'top', 'jungle', 'utility', 'bottom']]) {
    const { picks, swaps } = play(side, home, enemy);
    const label = `${side === BLUE ? 'blue' : 'red'} ${home.join()} vs ${enemy.join()}: ${picks.map((p) => p.now.join('+')).join(' | ')}`;
    for (const { now, open, unseen } of picks) {
      assert.equal(now.filter((r) => open.includes(r)).length, Math.min(open.length, now.length), label);
      const safe = unseen.filter((r) => !SOLO.includes(r));
      const blind = now.filter((r) => unseen.includes(r));
      if (blind.some((r) => SOLO.includes(r))) assert.ok(safe.every((r) => blind.includes(r)), label);
    }
    assert.ok(swaps <= 9, `${swaps} swaps, ${label}`);
  }
});

test('the example: enemy jungle first, then mid and top', () => {
  const { picks } = play(RED, ['top', 'middle', 'bottom', 'jungle', 'utility'], ['jungle', 'middle', 'top', 'bottom', 'utility']);
  assert.deepEqual(picks.map((p) => [...p.now].sort()), [['jungle', 'utility'], ['middle', 'top'], ['bottom']]);
});

test('a settled order asks for nothing more, and teammates without Itachio are not asked again and again', () => {
  const quiet = play(RED, ['utility', 'bottom', 'jungle', 'middle', 'top'], ['jungle', 'middle', 'top', 'bottom', 'utility'], { turnMs: 60000 });
  assert.ok(quiet.swaps <= 4, `${quiet.swaps}`);
  const alone = play(RED, ['top', 'middle', 'bottom', 'jungle', 'utility'], ['jungle', 'middle', 'top', 'bottom', 'utility'], { itachio: ['jungle'] });
  assert.equal(alone.swaps, 0);
  assert.ok(alone.asked <= 1, `${alone.asked}`);
});

test('swapper: declines to repeat itself, asks again when a new enemy lane shows', () => {
  const rated = ['top', 'utility', 'jungle'].map((position, cellId) => ({ p: { cellId, position } }));
  const plan = { costOf: (o) => (o[0] === 2 ? 0 : 40) };
  const args = { gameId: 1, local: 2, rated, plan, trades: [[rated[0].p, rated[2].p]], settled: true, swaps: [{ id: 5, cellId: 0, state: 'AVAILABLE' }] };
  const s = createSwapper();
  assert.deepEqual(s.next({ ...args, locks: 'a', now: 0 }), { send: null, waitMs: 2000 });
  assert.deepEqual(s.next({ ...args, locks: 'a', now: 2000 }).send, { id: 5, action: 'request', cellId: 0 });
  assert.equal(s.next({ ...args, locks: 'a', now: 9000 }).waitMs, null);
  assert.equal(s.next({ ...args, locks: 'b', now: 9000 }).waitMs, 2000);
  // A request a new pick made pointless is taken back
  assert.equal(s.next({ ...args, trades: [], locks: 'c', now: 9100, swaps: [{ id: 5, cellId: 0, state: 'SENT' }] }).send.action, 'cancel');
});

test('trades: of two players picking at once, only the one in the wrong pair is moved', () => {
  const r = Object.fromEntries(ROLES.map((position, cellId) => [position, { p: { cellId, position } }]));
  const current = [r.top, r.jungle, r.middle, r.bottom, r.utility];
  const wanted = [r.jungle, r.utility, r.middle, r.bottom, r.top];
  assert.deepEqual(Engine.pickOrderTrades(current, wanted, [[0, 1], [2, 3]]), [[r.top.p, r.utility.p]]);
});
