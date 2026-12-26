// How much the hand-set parts of the app's scores really count, learned from results.
//
// The model learns champion strength, synergy, matchups and the early game from the matches.
// On top of it the app adds terms somebody wrote down: known duos, damage split, what a team
// lacks, plans and being countered. Each of them gets a multiplier k here
// (1: as written, 0: it says nothing about winning), from a logistic regression of the result
//
//   P(blue wins) = sigmoid(a + b × model + Σ k_t × term_t)     (blue's terms minus red's)
//
// The model part comes from fits that never saw the match (two halves, each predicted by the
// other), otherwise the terms would be measured against an answer that already knows it.
//
// Every k starts from a prior: the hand-set value, believed as much as its sd says. With few
// matches the prior decides and the app stays as written; every match moves k toward what the
// results say, and with a full patch they decide nearly alone. So nothing has to be switched
// over by hand, and a term nobody can measure yet simply keeps its value.
//
// One term is only a control and never published: the caution with rarely picked champions.
// Results reward rare picks because the few who pick them are specialists, which is no reason
// to recommend them to anyone else. It is in the regression so that this does not leak into
// the other terms.
//
// Pure functions; index.js publishes the result (app_meta 'learned_weights').

const path = require('node:path');
const { refit } = require('./train');
const { matchLogit } = require('./predict');

const Engine = require(path.join(__dirname, '..', '..', '..', 'desktop', 'src', 'renderer', 'model.js'));

// Terms of Engine.draftTerms
const CONTROL = 'doubt';
const DRAFT_TERMS = ['pairs', 'damage', 'needs', 'coherence', 'plan', 'lane', 'counter', CONTROL];
const PRIOR_SD = 0.5; // a hand-set weight is believed to be right within about half of itself
const RANGE = [0, 2]; // a term never turns around, and never counts more than twice
const MIN_MATCHES = 5000; // for two halves that can carry a model
const HALF_MATCHES = 60000; // matches fitted per half: enough for the model, minutes instead of an hour
const KEY = 'learned_weights'; // app_meta
// How much a lane is decided by who meets whom, beyond how good the two champions are: that is
// what seeing the opponent first is worth, so it sets who picks blind and who waits
const ROLES = ['top', 'jungle', 'middle', 'bottom', 'utility'];
const BLIND_MIN_GAMES = 30;
const BLIND_MIN_PAIRS = 100;
const BLIND_PRIOR_SD = 0.5; // share of the hand-set value
const LANE_VS_PRIOR = 20; // games early.js shrinks a lane matchup by

const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

/** Solves A x = b and inverts A (symmetric positive definite, small): { x, inv } */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)), b[i]]);
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    [M[i], M[p]] = [M[p], M[i]];
    const d = M[i][i] || 1e-12;
    for (let c = 0; c < M[i].length; c++) M[i][c] /= d;
    for (let r = 0; r < n; r++) {
      if (r === i || !M[r][i]) continue;
      const f = M[r][i];
      for (let c = 0; c < M[r].length; c++) M[r][c] -= f * M[i][c];
    }
  }
  return { x: M.map((row) => row[2 * n]), inv: M.map((row) => row.slice(n, 2 * n)) };
}

/**
 * Logistic regression with a normal prior on every coefficient (Newton steps).
 * X: rows of numbers; y: 0/1; priors: [{ mean, sd }] (sd Infinity: free);
 * offset: optional fixed part per row. Returns { w, se }.
 */
function fitPrior(X, y, priors, offset = null) {
  const k = priors.length;
  const tau = priors.map((p) => (Number.isFinite(p.sd) ? 1 / (p.sd * p.sd) : 1e-9));
  let w = priors.map((p) => p.mean);
  let inv = null;
  for (let it = 0; it < 25; it++) {
    const g = w.map((v, i) => tau[i] * (v - priors[i].mean));
    const H = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (__, j) => (i === j ? tau[i] : 0)));
    for (let r = 0; r < X.length; r++) {
      const x = X[r];
      let z = offset ? offset[r] : 0;
      for (let i = 0; i < k; i++) z += w[i] * x[i];
      const p = sigmoid(z);
      const v = p * (1 - p);
      for (let i = 0; i < k; i++) {
        if (!x[i]) continue;
        g[i] += (p - y[r]) * x[i];
        for (let j = 0; j < k; j++) H[i][j] += v * x[i] * x[j];
      }
    }
    const s = solve(H, g);
    inv = s.inv;
    w = w.map((v, i) => v - s.x[i]);
    if (Math.max(...s.x.map(Math.abs)) < 1e-6) break;
  }
  return { w, se: inv.map((row, i) => Math.sqrt(Math.max(0, row[i]))) };
}

/**
 * The multipliers from measured terms. rows: X as [1, model, ...terms] and y.
 * Returns { name: { value, se, data, dataSe } }: value is what the app uses (prior and results,
 * inside RANGE), data what the results say alone. free: names without prior or range (controls).
 */
function multipliers(X, y, names, { priorSd = PRIOR_SD, range = RANGE, free: controls = [] } = {}) {
  const sdOf = (i) => (controls.includes(names[i]) ? Infinity : priorSd);
  const free = [{ mean: 0, sd: Infinity }, { mean: 1, sd: Infinity }];
  // A term that hits an end of the range is fixed there and the others are fitted again
  const fixed = new Map();
  let out = null;
  for (let round_ = 0; round_ <= names.length; round_++) {
    const open = names.map((_, i) => i).filter((i) => !fixed.has(i));
    const offset = Float64Array.from(X, (x) => [...fixed].reduce((a, [i, v]) => a + v * x[i + 2], 0));
    const cut = X.map((x) => [x[0], x[1], ...open.map((i) => x[i + 2])]);
    out = { open, ...fitPrior(cut, y, [...free, ...open.map((i) => ({ mean: 1, sd: sdOf(i) }))], offset) };
    const worst = open.map((i, j) => ({ i, v: out.w[j + 2] })).filter(({ i, v }) => !controls.includes(names[i]) && (v < range[0] || v > range[1]))
      .sort((a, b) => Math.max(range[0] - b.v, b.v - range[1]) - Math.max(range[0] - a.v, a.v - range[1]))[0];
    if (!worst) break;
    fixed.set(worst.i, worst.v < range[0] ? range[0] : range[1]);
  }
  const alone = fitPrior(X, y, [...free, ...names.map(() => ({ mean: 1, sd: 20 }))]);
  return Object.fromEntries(names.map((name, i) => {
    const j = out.open.indexOf(i);
    return [name, {
      value: round(j < 0 ? fixed.get(i) : out.w[j + 2], 3), se: round(j < 0 ? 0 : out.se[j + 2], 3),
      data: round(alone.w[i + 2], 2), dataSe: round(alone.se[i + 2], 2),
    }];
  }));
}

const half = (id) => {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 7) & 1;
};

/**
 * Terms of every match against a model that never saw it: { X, y }. exportOf(model, matches)
 * turns a fit into the app's model document (index.js exportModel).
 */
function measure({ matches, share, tagOf, settings, exportOf, log = () => {} }) {
  const sides = [0, 1].map((h) => matches.filter((m) => half(m.id) === h));
  const X = [];
  const y = [];
  sides.forEach((train, h) => {
    const step = Math.max(1, train.length / HALF_MATCHES);
    const fitted = Array.from({ length: Math.floor(train.length / step) }, (_, i) => train[Math.floor(i * step)]);
    const model = exportOf(refit(fitted, { share, tagOf }, settings, { maxTuneRows: HALF_MATCHES }), fitted);
    const logit = matchLogit(model);
    for (const m of sides[1 - h]) {
      const t = Engine.draftTerms({ model, allies: m.b, enemies: m.r });
      X.push([1, logit(m), ...DRAFT_TERMS.map((name) => t[name])]);
      y.push(m.w);
    }
    log(`weights: half ${h + 1} of 2 measured on ${sides[1 - h].length} matches`);
  });
  return { X, y };
}

/** { terms: { name: multiplier }, matches } or null with too few matches */
function learnDraftWeights(args) {
  if (args.matches.length < MIN_MATCHES) return null;
  const { X, y } = measure(args);
  const { [CONTROL]: _, ...terms } = multipliers(X, y, DRAFT_TERMS, { free: [CONTROL] });
  return { terms, matches: X.length };
}

/**
 * Spread of the true lane matchups of a role: the squared distance of every pairing from what
 * the two champions' average lanes say is that spread squared plus noise that falls with the
 * games, d² = spread² + noise² / games (weighted least squares over the pairings).
 * pairs: [[distance, games]]. Returns { spread, se }.
 */
function matchupSpread(pairs) {
  let s2 = 1e-3;
  let n2 = 0.1;
  let info = 0;
  for (let it = 0; it < 30; it++) {
    let [a, b, c, x, y] = [0, 0, 0, 0, 0];
    for (const [d, n] of pairs) {
      const w = 1 / (s2 + n2 / n) ** 2;
      a += w;
      b += w / n;
      c += w / n / n;
      x += w * d * d;
      y += (w * d * d) / n;
    }
    const det = a * c - b * b;
    if (!(det > 0)) break;
    s2 = Math.max(1e-6, (c * x - b * y) / det);
    n2 = Math.max(1e-3, (a * y - b * x) / det);
    info = a;
  }
  const spread = Math.sqrt(s2);
  return { spread, se: Math.sqrt(2 / Math.max(info, 1e-9)) / (2 * spread) };
}

/**
 * Exposure of every role to a counter (the app's PICK_BLIND, in its points): the spread of the
 * role's lane matchups, on the scale where all five add up to what was set by hand. Each role
 * moves from its hand-set value by how well its spread is measured. Null without lane matchups.
 */
function learnBlind(model, defaults = Engine.DEFAULT_WEIGHTS.blind) {
  const lane = model.early?.laneMean;
  if (!lane) return null;
  const byRole = ROLES.map(() => []);
  for (const [r, a, b, v, n] of model.early.laneVs || []) {
    if (n < BLIND_MIN_GAMES) continue;
    const usual = (lane[`${a}:${r}`] ?? 0) - (lane[`${b}:${r}`] ?? 0);
    byRole[r].push([((v - usual) * (n + LANE_VS_PRIOR)) / n, n]);
  }
  if (byRole.some((p) => p.length < BLIND_MIN_PAIRS)) return null;
  const found = byRole.map(matchupSpread);
  const scale = ROLES.reduce((a, r) => a + defaults[r], 0) / found.reduce((a, f) => a + f.spread, 0);
  return Object.fromEntries(ROLES.map((role, r) => {
    const data = found[r].spread * scale;
    const dataSe = found[r].se * scale;
    const prior = BLIND_PRIOR_SD * defaults[role];
    const trust = prior ** 2 / (prior ** 2 + dataSe ** 2);
    return [role, { value: round(defaults[role] + trust * (data - defaults[role]), 2), data: round(data, 2), dataSe: round(dataSe, 2) }];
  }));
}

/** Writes some sections of the learned weights, keeping the others (training and players each have their own) */
async function publishWeights(client, sections, log) {
  const known = Object.fromEntries(Object.entries(sections).filter(([, v]) => v));
  if (!Object.keys(known).length) return;
  const read = await client.from('app_meta').select('value').eq('key', KEY).maybeSingle();
  if (read.error) throw new Error(read.error.message);
  let before = {};
  try {
    before = JSON.parse(read.data?.value || '{}');
  } catch {
    /* unreadable: start again */
  }
  const stamp = new Date().toISOString();
  const { error } = await client.from('app_meta').upsert({ key: KEY, value: JSON.stringify({ ...before, ...known }), updated_at: stamp });
  if (error) throw new Error(error.message);
  for (const [name, section] of Object.entries(known)) {
    log(`weights: ${name}  ${Object.entries(section).map(([k, v]) => (v && typeof v === 'object' ? (Number.isFinite(v.value) ? `${k} ${v.value} (data ${v.data} ± ${v.dataSe})` : `${k} ${JSON.stringify(v)}`) : `${k} ${v}`)).join(' · ')}`);
  }
}

module.exports = { learnDraftWeights, learnBlind, matchupSpread, publishWeights, measure, multipliers, fitPrior, solve, DRAFT_TERMS };
