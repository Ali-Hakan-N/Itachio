const test = require('node:test');
const assert = require('node:assert/strict');
const { enemiesOf, summarize } = require('../src/main/scout');

test('scout: the enemy team is the one without us; bots and hidden players are left out', () => {
  const session = { gameData: { teamOne: [{ puuid: 'a', championId: 1 }, { puuid: '', championId: 2 }, { puuid: '00000000-0000-0000-0000-000000000000', championId: 3 }], teamTwo: [{ puuid: 'me', championId: 4 }] } };
  assert.deepEqual(enemiesOf(session, 'me'), [{ puuid: 'a', championId: 1 }]);
  assert.deepEqual(enemiesOf(session, 'other'), []);
  assert.deepEqual(enemiesOf(null, 'me'), []);
  assert.deepEqual(enemiesOf({ gameData: { teamOne: [], teamTwo: [] } }, undefined), []);
});

test('scout: deaths per 30 minutes over full Summoner\'s Rift games', () => {
  const game = (deaths, over = {}) => ({ mapId: 11, gameMode: 'CLASSIC', gameDuration: 1800, participants: [{ stats: { deaths } }], ...over });
  const history = { games: { games: [game(6), game(12, { gameDuration: 3600 }), game(30, { gameMode: 'ARAM', mapId: 12 }), game(1, { gameDuration: 200 })] } };
  assert.deepEqual(summarize(history, [{ championId: 7, championPoints: 1200 }], 7), { games: 2, deaths: 6, points: 1200 });
  assert.equal(summarize(history, [], 7).points, 0);
  assert.deepEqual(summarize(null, null, 7), { games: 0, deaths: null, points: null });
});
