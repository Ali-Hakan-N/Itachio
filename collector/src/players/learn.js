// What the team members' own games teach the app about players, for the parts of its scores that
// were set by hand (model/weights.js does the same for the draft). Pure functions.
//
//   personal  how much a player's measured gain, or loss, on a champion really changes the
//             result: every game predicted from the statistics before it (backtest.js)
//   scout     how often a role usually dies, how much of a player's difference carries over to
//             the next game, and what a lane loses on a champion that is new to the player
//   player    what the last games say about the next one, for the player score
//
// Everything starts from the app's own value and moves by how much the games show; there are few
// of them (a handful of players), so these parts stay close to it for a long time.

const path = require('node:path');
const { backtestPersonal } = require('./backtest');
const { scoreGames } = require('./analyze');
const { fitPrior, solve } = require('../model/weights');

const DESKTOP = path.join(__dirname, '..', '..', '..', 'desktop', 'src');
const { DEFAULT_WEIGHTS, playerFeatures } = require(path.join(DESKTOP, 'renderer', 'model.js'));
const { playOf } = require(path.join(DESKTOP, 'main', 'scout.js')); // the app reads players with the same measure

const ROLES = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const MIN_GAMES = 500;
const MIN_DURATION_S = 900;
const WINDOW = 50; // games the app reads of a player (desktop main/scout.js)
const CARRY = 20; // of which the newest are for the deaths
const NEW_GAMES = 5; // a champion is new for this many games
const ROLE_PRIOR = 100; // games of the hand-set value in a role's usual numbers
const PLAYER_PRIOR_SD = { championWins: 0.2, allWins: 0.2, championPlay: 0.5, allPlay: 0.5, games: 0.02 };

const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
const wonBy = (g) => (g.side === 'b' ? g.m.w === 1 : g.m.w === 0);
const championOf = (g) => (g.side === 'b' ? g.m.b : g.m.r)[g.role];

/** { gain, loss } multipliers of the personal delta, with what the games alone say */
function learnPersonal({ data, byPlayer, mastery }) {
  const X = [];
  const y = [];
  backtestPersonal({
    data, byPlayer, mastery, variants: [{ name: 'raw', options: { gain: 1, loss: 1 } }],
    onGame: ({ z, delta, win }) => {
      X.push([1, z, Math.max(0, delta), Math.min(0, delta)]);
      y.push(win);
    },
  });
  if (X.length < MIN_GAMES) return null;
  const free = [{ mean: 0, sd: Infinity }, { mean: 1, sd: 0.5 }];
  const start = [DEFAULT_WEIGHTS.personal.gain, DEFAULT_WEIGHTS.personal.loss];
  const own = fitPrior(X, y, [...free, ...start.map((v) => ({ mean: v, sd: 0.5 * v }))]);
  const alone = fitPrior(X, y, [...free, ...start.map((v) => ({ mean: v, sd: 20 }))]);
  const one = (i) => ({ value: round(Math.min(2, Math.max(0, own.w[i]))), data: round(alone.w[i], 2), dataSe: round(alone.se[i], 2) });
  return { gain: one(2), loss: one(3), games: X.length };
}

/** Games with numbers, per player, oldest first */
function counted(byPlayer) {
  return [...byPlayer.values()].map((games) => games
    .filter((g) => g.dur >= MIN_DURATION_S && [g.k, g.d, g.a].every(Number.isFinite))
    .sort((a, b) => a.start - b.start));
}

/** { deaths: { role }, prior, newOdds, games } */
function learnScout({ data, byPlayer }) {
  const players = counted(byPlayer);
  const all = players.flat();
  if (all.length < MIN_GAMES) return null;
  const rate = (g) => (g.d / g.dur) * 1800;
  const base = DEFAULT_WEIGHTS.scout;
  const usual = ROLES.map((role, r) => {
    const v = all.filter((g) => g.role === r).map(rate);
    return (v.reduce((a, b) => a + b, 0) + ROLE_PRIOR * base.deaths[role]) / (v.length + ROLE_PRIOR);
  });
  let xy = 0;
  let xx = 0;
  for (const games of players) {
    const off = games.map((g) => rate(g) - usual[g.role]);
    for (let i = CARRY; i < off.length; i++) {
      const last = mean(off.slice(i - CARRY, i));
      xy += last * off[i];
      xx += last * last;
    }
  }
  // Carry over the last 20 games = 20 / (20 + prior)
  const carry = Math.min(0.95, Math.max(0.2, xx ? xy / xx : 0.67));
  // The lane on a new champion against the player's usual lane
  const fresh = [];
  const known = [];
  for (const games of byPlayer.values()) for (const g of scoreGames(data, games)) if (g.early !== null) (g.prior < NEW_GAMES ? fresh : known).push(g.early);
  let newOdds = base.newOdds;
  if (fresh.length > 30 && known.length > 30) {
    const found = mean(known) - mean(fresh);
    const v = mean(fresh.map((x) => (x - mean(fresh)) ** 2)) / fresh.length;
    const trust = base.newOdds ** 2 / (base.newOdds ** 2 + v);
    newOdds = Math.max(0, base.newOdds + trust * (found - base.newOdds));
  }
  return { deaths: Object.fromEntries(ROLES.map((role, r) => [role, round(usual[r], 2)])), prior: round((CARRY * (1 - carry)) / carry, 1), newOdds: round(newOdds), games: all.length };
}

/**
 * The player score: a linear regression of how the next game was played on the games before it
 * (Engine.playerFeatures), with the app's own weights as the prior. No part may count against a
 * player: more wins or more games never lower the score.
 */
function learnPlayer({ byPlayer }) {
  const players = counted(byPlayer);
  const all = players.flat();
  if (all.length < MIN_GAMES) return null;
  const base = DEFAULT_WEIGHTS.player;
  const usual = ROLES.map((role, r) => {
    const v = all.filter((g) => g.role === r).map(playOf);
    return (v.reduce((a, b) => a + b, 0) + ROLE_PRIOR * base[role]) / (v.length + ROLE_PRIOR);
  });
  const names = Object.keys(PLAYER_PRIOR_SD);
  const record = (games) => ({ games: games.length, wins: games.filter(wonBy).length, play: games.length ? mean(games.map(playOf)) : null });
  const X = [];
  const y = [];
  for (const games of players) {
    for (let i = CARRY; i < games.length; i++) {
      const before = games.slice(Math.max(0, i - WINDOW), i);
      const f = playerFeatures({ champion: record(before.filter((g) => championOf(g) === championOf(games[i]))), recent: record(before) }, usual[games[i].role]);
      X.push([1, ...names.map((n) => f[n])]);
      y.push(playOf(games[i]) - usual[games[i].role]);
    }
  }
  if (X.length < MIN_GAMES) return null;
  const noise = mean(y.map((v) => (v - mean(y)) ** 2));
  const fit = (open) => {
    const at = [0, ...open.map((n) => names.indexOf(n) + 1)];
    const A = at.map((i, r) => at.map((j, c) => X.reduce((a, x) => a + x[i] * x[j], 0) / noise + (r === c && r ? 1 / PLAYER_PRIOR_SD[open[r - 1]] ** 2 : 0)));
    const b = at.map((i, r) => X.reduce((a, x, k) => a + x[i] * y[k], 0) / noise + (r ? base[open[r - 1]] / PLAYER_PRIOR_SD[open[r - 1]] ** 2 : 0));
    return solve(A, b).x;
  };
  let open = names;
  let w = fit(open);
  while (w.slice(1).some((v) => v < 0)) {
    const worst = w.slice(1).indexOf(Math.min(...w.slice(1)));
    open = open.filter((_, i) => i !== worst);
    w = fit(open);
  }
  const weights = Object.fromEntries(names.map((n) => [n, open.includes(n) ? w[open.indexOf(n) + 1] : 0]));
  const predicted = X.map((x) => names.reduce((a, n, i) => a + weights[n] * x[i + 1], 0));
  const center = mean(predicted);
  return {
    ...Object.fromEntries(Object.entries(weights).map(([k, v]) => [k, round(v, 4)])),
    center: round(center, 4),
    sd: round(Math.max(0.03, Math.sqrt(mean(predicted.map((v) => (v - center) ** 2)))), 4),
    ...Object.fromEntries(ROLES.map((role, r) => [role, round(usual[r])])),
    samples: X.length,
  };
}

/** The three sections of the learned weights that come from players */
const learnPlayers = ({ data, byPlayer, mastery = new Map() }) => ({
  personal: learnPersonal({ data, byPlayer, mastery }),
  scout: learnScout({ data, byPlayer }),
  player: learnPlayer({ byPlayer }),
});

module.exports = { learnPlayers, learnPersonal, learnScout, learnPlayer };
