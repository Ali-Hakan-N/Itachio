// What the client knows about the enemy players once the game has started (their names are
// hidden in ranked champ select, so this never helps a pick): their rank, how they did in their
// last games and on their champion, and how often they die. Only numbers are kept, by champion
// and in memory: no names, no accounts. Pure functions; core.js asks the client.

// The client keeps its first answer per player and gives it again for any other range, so there
// is one request per player and no second page. It takes about 0.2 s per game, one player at a
// time: 50 games of five players are there in about a minute.
const HISTORY_GAMES = 50;
const FIRST_GAMES = 20; // the newest, for the deaths: the reading in model.js is made for these
const FORM_GAMES = 10;
const TOP_CHAMPIONS = 3;
const QUEUES = [['solo', 'RANKED_SOLO_5x5'], ['flex', 'RANKED_FLEX_SR']];
const MIN_DURATION_S = 900; // shorter games are remakes and early surrenders
const NO_PUUID = /^[0-]*$/; // bots and hidden players

/** The enemy team of a gameflow session: [{ puuid, championId }]; empty until the game is set up */
function enemiesOf(session, myPuuid) {
  const teams = [session?.gameData?.teamOne, session?.gameData?.teamTwo].map((t) => (Array.isArray(t) ? t : []));
  const mine = teams.findIndex((t) => t.some((p) => p?.puuid && p.puuid === myPuuid));
  if (mine < 0) return [];
  return teams[1 - mine]
    .filter((p) => p?.championId > 0 && p.puuid && !NO_PUUID.test(p.puuid))
    .map((p) => ({ puuid: p.puuid, championId: p.championId }));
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

/** { games, wins, k, d, a }: kills, deaths and assists per game */
function record(games) {
  const sum = (key) => games.reduce((a, g) => a + (g.participants[0].stats[key] || 0), 0);
  const per = (key) => (games.length ? Math.round((sum(key) / games.length) * 10) / 10 : 0);
  return { games: games.length, wins: games.filter((g) => g.participants[0].stats.win).length, k: per('kills'), d: per('deaths'), a: per('assists') };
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
 *   form            the newest results, newest first (true: won)
 *   top             the champions played most: [{ championId, games, wins }]
 *   loaded          whether the history was read yet
 */
function summarize({ history, mastery, ranked, championId }) {
  const all = history || [];
  const first = riftGames(all.slice(0, FIRST_GAMES));
  const seconds = first.reduce((a, g) => a + g.gameDuration, 0);
  const rift = riftGames(all);
  const byChampion = new Map();
  for (const g of rift) {
    const id = g.participants[0].championId;
    byChampion.set(id, [...(byChampion.get(id) || []), g]);
  }
  return {
    games: first.length,
    deaths: seconds ? (first.reduce((a, g) => a + g.participants[0].stats.deaths, 0) / seconds) * 1800 : null,
    points: Array.isArray(mastery) ? mastery.find((m) => m.championId === championId)?.championPoints ?? 0 : null,
    ranks: ranksOf(ranked),
    recent: record(rift),
    champion: record(byChampion.get(championId) || []),
    form: rift.slice(0, FORM_GAMES).map((g) => !!g.participants[0].stats.win),
    top: [...byChampion].map(([id, games]) => ({ championId: id, games: games.length, wins: record(games).wins }))
      .sort((a, b) => b.games - a.games).slice(0, TOP_CHAMPIONS),
    loaded: !!history,
  };
}

const historyPath = (puuid) => `/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=${HISTORY_GAMES - 1}`;
const rankedPath = (puuid) => `/lol-ranked/v1/ranked-stats/${encodeURIComponent(puuid)}`;
const masteryPath = (puuid) => `/lol-champion-mastery/v1/${encodeURIComponent(puuid)}/champion-mastery`;

module.exports = { enemiesOf, summarize, historyPath, masteryPath, rankedPath };
