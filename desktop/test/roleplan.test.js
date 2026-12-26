const test = require('node:test');
const assert = require('node:assert/strict');
const { reasons } = require('../src/renderer/roleplan');

const cell = (points, extra = {}) => ({ points, games: 0, wins: 0, share: 0, form: 0, depth: 0, chosen: null, champions: [], parts: {}, costs: 0, ...extra });
const cellsOf = (over) => ({ top: cell(-10), jungle: cell(-10), middle: cell(-10), bottom: cell(-10), utility: cell(-10), ...over });
const nameOf = (id) => ({ a: 'Ann', b: 'Ben' })[id];
const why = (cells, role, { picks = [], held } = {}) => reasons({ pick: { id: 'a', role, ...cells[role] }, cells, picks: [{ id: 'a', role }, ...picks], nameOf, held });

test('a main role says so, with the results, the pool and the choice', () => {
  const cells = cellsOf({ top: cell(18, { games: 120, share: 0.9, form: 6, depth: 5, chosen: true, parts: { team: { games: 12, points: 9 } } }), jungle: cell(-2, { chosen: false }) });
  assert.deepEqual(why(cells, 'top'), [
    '{+Best role}, 20 ahead of Jungle', '{+Main role}, 90% of their games', '{+Wins more} than the drafts predict',
    '{+Deep pool}, 5 champions', '{+Works} in this lineup, 12 games', '{+Chosen} in Roster',
  ]);
});

test('off the best role: who keeps them away from it', () => {
  const cells = cellsOf({ top: cell(2, { games: 5, share: 0.05, chosen: false }), middle: cell(12, { games: 80, share: 0.8, costs: 9 }) });
  const ben = [{ id: 'b', role: 'middle' }];
  assert.deepEqual(why(cells, 'top', { picks: ben }), ['{!Better on Mid} (+10), but the team needs {!Ben} there', '{-Only 5 games} here', '{-Not chosen} in Roster']);
  assert.match(why(cells, 'top', { picks: ben, held: { b: 'middle' } })[0], /\{!Ben\} is held there/);
});

test('equal roles, held roles, and nothing to go by', () => {
  const cells = cellsOf({ top: cell(10, { games: 30, share: 0.5, depth: 1 }), bottom: cell(11, { games: 30, share: 0.5 }), utility: cell(-10, { costs: 24 }) });
  assert.equal(why(cells, 'top')[0], '{!As good on Bot}');
  assert.deepEqual(why(cells, 'utility', { held: { a: 'utility' } }), ['{!Held here}, costs the team {-24}', '{-Never played} this season']);
  assert.deepEqual(why(cellsOf(), 'top'), ['{!No ranked games} to go by']);
  assert.ok(!why(cellsOf({ top: cell(5, { games: 20, chosen: true }), jungle: cell(0, { chosen: true }), middle: cell(0, { chosen: true }), bottom: cell(0, { chosen: true }), utility: cell(0, { chosen: true }) }), 'top').some((t) => t.includes('Roster')));
});
