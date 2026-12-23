// What a won lane is worth, per champion: the base of the jungler's lane focus in the app
// (desktop/src/renderer/model.js jungleFocus). Pure.
//
// For every role the match says who was ahead in gold and experience at the end of the laning
// phase (riot/parse.js laneOf). A regression of the result on the five lanes prices each role's
// lead with the others held equal; what is left over in a champion's own games says how much
// more, or less, its lead decides (a hyper carry against a tank), shrunk by LEAD_PRIOR games.

const LEAD = 4; // laneOf: gold and experience lead at the end of the laning phase
const LEAD_PRIOR = 1500; // games a champion's own value starts from (results are noisy)
const RATE_PRIOR = 40;
const MIN_MATCHES = 2000;
const MIN_GAMES = 100; // rarer champion:role pairs are left out: the app takes their role's value

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

/** Who is ahead per role, from blue: 1, 0 or -1; null without early data */
function leadsOf(m) {
  if (!m.lb || !m.lr) return null;
  const out = [];
  for (let r = 0; r < 5; r++) {
    if (!m.lb[r] || !m.lr[r]) return null;
    out.push((m.lb[r][LEAD] || 0) - (m.lr[r][LEAD] || 0));
  }
  return out;
}

/**
 * { roles: [win chance per role from being behind (-1) to even, and to ahead],
 *   champ: { "<champion>:<role>": [value beyond the role's, share of lanes won, games] } },
 * or null with too few matches.
 */
function laneLeads(matches) {
  const rows = [];
  for (const m of matches) {
    const d = leadsOf(m);
    if (d) rows.push({ m, d, y: (m.w ? 1 : 0) - 0.5 });
  }
  if (rows.length < MIN_MATCHES) return null;
  // Least squares on five correlated lanes, by coordinate descent
  const XX = Array.from({ length: 5 }, () => new Array(5).fill(0));
  const Xy = new Array(5).fill(0);
  for (const { d, y } of rows) for (let i = 0; i < 5; i++) if (d[i]) {
    Xy[i] += d[i] * y;
    for (let j = 0; j < 5; j++) XX[i][j] += d[i] * d[j];
  }
  const roles = new Array(5).fill(0);
  for (let it = 0; it < 50; it++) for (let i = 0; i < 5; i++) {
    let left = Xy[i];
    for (let j = 0; j < 5; j++) if (j !== i) left -= XX[i][j] * roles[j];
    roles[i] = XX[i][i] ? left / XX[i][i] : 0;
  }
  const sums = new Map();
  const add = (c, r, d, rest) => {
    const key = `${c}:${r}`;
    const t = sums.get(key) || { n: 0, won: 0, dd: 0, dy: 0 };
    t.n++;
    t.won += (1 + d) / 2;
    t.dd += d * d;
    t.dy += d * rest;
    sums.set(key, t);
  };
  for (const { m, d, y } of rows) {
    const rest = y - d.reduce((a, v, r) => a + v * roles[r], 0);
    for (let r = 0; r < 5; r++) {
      add(m.b[r], r, d[r], rest);
      add(m.r[r], r, -d[r], -rest);
    }
  }
  return {
    roles: roles.map((v) => round(v, 4)),
    champ: Object.fromEntries([...sums].filter(([, t]) => t.n >= MIN_GAMES).map(([key, t]) => [key, [round(t.dy / (t.dd + LEAD_PRIOR), 4), round((t.won + RATE_PRIOR / 2) / (t.n + RATE_PRIOR), 3), t.n]])),
  };
}

module.exports = { laneLeads, leadsOf };
