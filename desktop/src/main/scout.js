// What the client knows about the enemy players once the game has started (their names are
// hidden in ranked champ select, so this never helps a pick): how often they died in their
// last games and how well they know their champion. Only these numbers are kept, in memory:
// no names, no accounts. Pure functions; core.js asks the client.

const HISTORY_GAMES = 20;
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

/**
 * { games, deaths, points }: Summoner's Rift games among the last ones, deaths per 30 minutes
 * in them, and mastery points on the champion (null when the client did not say).
 */
function summarize(history, mastery, championId) {
  let games = 0;
  let deaths = 0;
  let seconds = 0;
  for (const g of history?.games?.games || []) {
    const died = g.participants?.[0]?.stats?.deaths;
    if (g.mapId !== 11 || g.gameMode !== 'CLASSIC' || !(g.gameDuration >= MIN_DURATION_S) || !Number.isFinite(died)) continue;
    games += 1;
    deaths += died;
    seconds += g.gameDuration;
  }
  return {
    games,
    deaths: seconds ? (deaths / seconds) * 1800 : null,
    points: Array.isArray(mastery) ? mastery.find((m) => m.championId === championId)?.championPoints ?? 0 : null,
  };
}

const historyPath = (puuid) => `/lol-match-history/v1/products/lol/${encodeURIComponent(puuid)}/matches?begIndex=0&endIndex=${HISTORY_GAMES - 1}`;
const masteryPath = (puuid) => `/lol-champion-mastery/v1/${encodeURIComponent(puuid)}/champion-mastery`;

module.exports = { enemiesOf, summarize, historyPath, masteryPath };
