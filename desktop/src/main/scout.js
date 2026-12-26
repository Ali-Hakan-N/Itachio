// What the client knows about the ten players once the game has started (names are hidden in
// ranked champ select, so this never helps a pick): their rank, how they did in their last games
// and on their champion, whether they play their role, and how often they die. Only numbers are kept, by champion
// and in memory: no names, no accounts. Pure functions; core.js asks the client.

// The client keeps its first answer per player and gives it again for any other range, so there
// is one request per player and no second page. It takes about 0.2 s per game, one player at a
// time: 50 games of the five enemies are there in about a minute, our own team's a minute later.
const HISTORY_GAMES = 50;
const FIRST_GAMES = 20; // the newest, for the deaths: the reading in model.js is made for these
const QUEUES = [['solo', 'RANKED_SOLO_5x5'], ['flex', 'RANKED_FLEX_SR']];
const MIN_DURATION_S = 900; // shorter games are remakes and early surrenders
const NO_PUUID = /^[0-]*$/; // bots and hidden players

const ROLES = ['top', 'jungle', 'middle', 'bottom', 'utility'];

/**
 * Both teams of a gameflow session, the enemy's first: [{ puuid, championId, side, position }];
 * empty until the game is set up. position is '' when the client does not say.
 */
function playersOf(session, myPuuid) {
  const teams = [session?.gameData?.teamOne, session?.gameData?.teamTwo].map((t) => (Array.isArray(t) ? t : []));
  const mine = teams.findIndex((t) => t.some((p) => p?.puuid && p.puuid === myPuuid));
  if (mine < 0) return [];
  const side = (team, name) => team
    .filter((p) => p?.championId > 0 && p.puuid && !NO_PUUID.test(p.puuid))
    .map((p) => {
      const position = String(p.selectedPosition || '').toLowerCase();
      return { puuid: p.puuid, championId: p.championId, side: name, position: ROLES.includes(position) ? position : '' };
    });
  return [...side(teams[1 - mine], 'enemy'), ...side(teams[mine], 'ally')];
}

/** How a game was played: log of kills and assists over deaths (the player score is learned on it) */
const playOf = ({ k, d, a }) => Math.log((k + a + 2) / (d + 2));

/** The role of a game in a match history, as far as the client tells (right in about five of six) */
function roleOf(participant) {
  const { lane, role } = participant?.timeline || {};
  if (lane === 'TOP') return 'top';
  if (lane === 'JUNGLE') return 'jungle';
  if (lane === 'MIDDLE') return 'middle';
  if (/SUPPORT/.test(role || '')) return 'utility';
  return lane === 'BOTTOM' ? 'bottom' : '';
}

/** The Summoner's Rift games of a match history, newest first, without remakes */
function riftGames(games) {
  const seen = new Set();
  return games.filter((g) => {
    const me = g.participants?.[0];
    if (g.mapId !== 11 || g.gameMode !== 'CLASSIC' || !(g.gameDuration >= MIN_DURATION_S) || !Number.isFinite(me?.stats?.deaths)) return false;
    return g.gameId === undefined || (!seen.has(g.gameId) && seen.add(g.gameId));
  });
}

/** { games, wins, k, d, a, play }: kills, deaths and assists per game; play: average playOf */
function record(games) {
  const sum = (key) => games.reduce((a, g) => a + (g.participants[0].stats[key] || 0), 0);
  const per = (key) => (games.length ? Math.round((sum(key) / games.length) * 10) / 10 : 0);
  const play = games.reduce((a, { participants: [{ stats }] }) => a + playOf({ k: stats.kills || 0, d: stats.deaths, a: stats.assists || 0 }), 0);
  return {
    games: games.length, wins: games.filter((g) => g.participants[0].stats.win).length, k: per('kills'), d: per('deaths'), a: per('assists'),
    play: games.length ? Math.round((play / games.length) * 1000) / 1000 : null,
  };
}

/**
 * The season's ranks: [{ queue: 'solo'|'flex', tier, division, lp, wins, losses }]. The client
 * hides most other players' losses and says 0: then losses is null and there is no win rate.
 */
function ranksOf(ranked) {
  return QUEUES.map(([queue, key]) => {
    const q = ranked?.queueMap?.[key];
    if (!q?.tier || q.tier === 'NONE') return null;
    const division = ['I', 'II', 'III', 'IV'].includes(q.division) ? q.division : '';
    return { queue, tier: q.tier, division, lp: q.leaguePoints || 0, wins: q.wins || 0, losses: q.losses > 0 ? q.losses : null };
  }).filter(Boolean);
}

/**
 * One player, from the raw answers of the client (null when it did not answer):
 *   games, deaths   Rift games among the FIRST_GAMES newest, deaths per 30 minutes in them
 *   points          mastery points on the champion
 *   ranks           ranksOf
 *   recent, champion  record() of all the games read, and of those on this champion
 *   inRole          { games, share } of the games whose role is known: how many in this position
 *   loaded          whether the history was read yet
 */
function summarize({ history, mastery, ranked, championId, position = '', side = 'enemy' }) {
  const all = history || [];
  const first = riftGames(all.slice(0, FIRST_GAMES));
  const seconds = first.reduce((a, g) => a + g.gameDuration, 0);
  const rift = riftGames(all);
  const roles = rift.map((g) => roleOf(g.participants[0])).filter(Boolean);
  return {
    side,
    position,
    games: first.length,
    deaths: seconds ? (first.reduce((a, g) => a + g.participants[0].stats.deaths, 0) / seconds) * 1800 : null,
    points: Array.isArray(mastery) ? mastery.find((m) => m.championId === championId)?.championPoints ?? 0 : null,
    ranks: ranksOf(ranked),
    recent: record(rift),
    champion: record(rift.filter((g) => g.participants[0].championId === championId)),
    inRole: position && roles.length ? { games: roles.length, share: roles.filter((r) => r === position).length / roles.length } : null,
    loaded: !!history,
  };
}

const historyPath = (puuid) => `/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=${HISTORY_GAMES - 1}`;
const rankedPath = (puuid) => `/lol-ranked/v1/ranked-stats/${encodeURIComponent(puuid)}`;
const masteryPath = (puuid) => `/lol-champion-mastery/v1/${encodeURIComponent(puuid)}/champion-mastery`;

module.exports = { playersOf, summarize, playOf, historyPath, masteryPath, rankedPath };
