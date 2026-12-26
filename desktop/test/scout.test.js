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

const game = (deaths, over = {}, stats = {}) => ({ mapId: 11, gameMode: 'CLASSIC', gameDuration: 1800, participants: [{ championId: 7, stats: { deaths, ...stats } }], ...over });

test('scout: deaths per 30 minutes over full Summoner\'s Rift games, of the newest twenty only', () => {
  const history = [game(6), game(12, { gameDuration: 3600 }), game(30, { gameMode: 'ARAM', mapId: 12 }), game(1, { gameDuration: 200 })];
  const s = summarize({ history, mastery: [{ championId: 7, championPoints: 1200 }], championId: 7 });
  assert.deepEqual([s.games, s.deaths, s.points], [2, 6, 1200]);
  assert.equal(summarize({ history, mastery: [], championId: 7 }).points, 0);
  const long = summarize({ history: [...Array(20).fill(0).map(() => game(5)), ...Array(80).fill(0).map(() => game(20))], championId: 7 });
  assert.deepEqual([long.games, long.deaths, long.recent.games, long.recent.d], [20, 5, 100, 17]);
});

test('scout: nothing known gives an empty player, never a made up number', () => {
  const s = summarize({ history: null, mastery: null, ranked: null, championId: 7 });
  assert.deepEqual([s.games, s.deaths, s.points, s.ranks, s.recent.games, s.champion.games, s.form, s.top, s.loaded], [0, null, null, [], 0, 0, [], [], false]);
});

test('scout: hidden losses are unknown, not a perfect record', () => {
  const ranked = { queueMap: { RANKED_SOLO_5x5: { tier: 'DIAMOND', division: 'IV', leaguePoints: 20, wins: 149, losses: 0 }, RANKED_FLEX_SR: { tier: 'MASTER', division: 'NA', leaguePoints: 316, wins: 244, losses: 237 } } };
  assert.deepEqual(summarize({ ranked, championId: 7 }).ranks, [
    { queue: 'solo', tier: 'DIAMOND', division: 'IV', lp: 20, wins: 149, losses: null },
    { queue: 'flex', tier: 'MASTER', division: '', lp: 316, wins: 244, losses: 237 },
  ]);
  assert.deepEqual(summarize({ ranked: { queueMap: { RANKED_SOLO_5x5: { tier: 'NONE' } } }, championId: 7 }).ranks, []);
});
