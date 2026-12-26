const test = require('node:test');
const assert = require('node:assert/strict');
const { playersOf, summarize } = require('../src/main/scout');

test('scout: the enemy team comes first, then ours, with their roles; bots and hidden players are left out', () => {
  const session = { gameData: { teamOne: [{ puuid: 'a', championId: 1, selectedPosition: 'UTILITY' }, { puuid: '', championId: 2 }, { puuid: '00000000-0000-0000-0000-000000000000', championId: 3 }], teamTwo: [{ puuid: 'me', championId: 4 }] } };
  assert.deepEqual(playersOf(session, 'me'), [
    { puuid: 'a', championId: 1, side: 'enemy', position: 'utility' },
    { puuid: 'me', championId: 4, side: 'ally', position: '' },
  ]);
  assert.deepEqual(playersOf(session, 'other'), []);
  assert.deepEqual(playersOf(null, 'me'), []);
  assert.deepEqual(playersOf({ gameData: { teamOne: [], teamTwo: [] } }, undefined), []);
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
  assert.deepEqual([s.games, s.deaths, s.points, s.ranks, s.recent.games, s.champion.games, s.recent.play, s.inRole, s.loaded], [0, null, null, [], 0, 0, null, null, false]);
});

test('scout: hidden losses are unknown, not a perfect record', () => {
  const ranked = { queueMap: { RANKED_SOLO_5x5: { tier: 'DIAMOND', division: 'IV', leaguePoints: 20, wins: 149, losses: 0 }, RANKED_FLEX_SR: { tier: 'MASTER', division: 'NA', leaguePoints: 316, wins: 244, losses: 237 } } };
  assert.deepEqual(summarize({ ranked, championId: 7 }).ranks, [
    { queue: 'solo', tier: 'DIAMOND', division: 'IV', lp: 20, wins: 149, losses: null },
    { queue: 'flex', tier: 'MASTER', division: '', lp: 316, wins: 244, losses: 237 },
  ]);
  assert.deepEqual(summarize({ ranked: { queueMap: { RANKED_SOLO_5x5: { tier: 'NONE' } } }, championId: 7 }).ranks, []);
});

test('scout: how often a player is in the role comes from the games that say one', () => {
  const at = (lane, role = 'SOLO') => ({ ...game(5), participants: [{ championId: 7, timeline: { lane, role }, stats: { deaths: 5 } }] });
  const history = [at('TOP'), at('BOTTOM', 'CARRY'), at('NONE', 'SUPPORT'), at('NONE', 'NONE'), at('TOP')];
  assert.deepEqual(summarize({ history, championId: 7, position: 'top' }).inRole, { games: 4, share: 0.5 });
  assert.equal(summarize({ history, championId: 7 }).inRole, null);
});
