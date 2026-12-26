const test = require('node:test');
const assert = require('node:assert/strict');
const { lineupRoles } = require('../src/renderer/model');
const { normalizeLobby } = require('../src/main/champselect');

const stat = (role, delta, games) => ({ byKey: { [`1:${role}`]: { delta, games, wins: games / 2, early: 0, late: 0 } }, unplayed: -0.02 });
const ids = ['a', 'b', 'c', 'd', 'e'];
const roles = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const members = ids.map((id) => ({ id }));

test('each player is put on the role their statistics favour', () => {
  const playerStats = Object.fromEntries(ids.map((id, i) => [id, { season: stat(roles[(i + 2) % 5], 0.05, 40) }]));
  const res = lineupRoles({ model: null, members, playerStats });
  const byId = Object.fromEntries(res.options[0].picks.map((p) => [p.id, p.role]));
  ids.forEach((id, i) => assert.equal(byId[id], roles[(i + 2) % 5]));
  assert.ok(res.margin > 0);
});

test('games with exactly this line-up count', () => {
  const key = [...ids].sort().join(',');
  const playerStats = Object.fromEntries(ids.map((id, i) => [id, {
    season: stat(roles[i], 0.01, 20),
    team: { [key]: stat(roles[(i + 1) % 5], 0.1, 20) },
  }]));
  const res = lineupRoles({ model: null, members, playerStats });
  assert.equal(res.options[0].picks.find((p) => p.id === 'a').role, roles[1]);
});

test('role planner: fewer players, roles held by hand and what a move costs', () => {
  const playerStats = Object.fromEntries(ids.map((id, i) => [id, { season: { byKey: { ...stat(roles[i], 0.05, 40).byKey, ...stat(roles[(i + 1) % 5], 0.02, 20).byKey }, unplayed: -0.02 } }]));
  const best = lineupRoles({ model: null, members, playerStats });
  const a = best.options[0].picks.find((p) => p.id === 'a');
  assert.deepEqual([a.role, a.games, a.wins, a.costs], ['top', 40, 20, 0]);
  assert.ok(Math.abs(a.share - 2 / 3) < 1e-9);
  assert.ok(best.cells.a.jungle.costs > 0);
  assert.equal(best.options[0].behind, 0);
  assert.ok(best.options[1].behind > 0 && best.options[1].behind <= best.options[2].behind);

  const held = lineupRoles({ model: null, members, playerStats, fixed: { a: 'jungle' } });
  assert.ok(held.options.every((o) => o.picks.find((p) => p.id === 'a').role === 'jungle'));
  assert.equal(held.behindBest, best.cells.a.jungle.costs);

  const two = lineupRoles({ model: null, members: members.slice(0, 2), playerStats, min: 1 });
  assert.deepEqual(two.options[0].picks.map((p) => p.role), ['top', 'jungle']);
  assert.equal(new Set(two.options.map((o) => o.picks.map((p) => p.role).join())).size, 3);
  assert.equal(lineupRoles({ model: null, members: [], playerStats, min: 1 }), null);
});

test('needs five members; the lobby is read from the client', () => {
  assert.equal(lineupRoles({ model: null, members: members.slice(0, 4), playerStats: {} }), null);
  const lobby = normalizeLobby({ localMember: { puuid: 'x' }, gameConfig: { queueId: 440 }, members: [{ puuid: 'x', firstPositionPreference: 'MIDDLE', secondPositionPreference: 'FILL' }] });
  assert.deepEqual(lobby.members[0], { puuid: 'x', riotId: '', isLocal: true, preferences: ['middle'] });
  assert.equal(normalizeLobby(null), null);
});
