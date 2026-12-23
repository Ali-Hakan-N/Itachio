// What to buy, in which order, and what changes against a given enemy team.
//
// Order (buildSlots). Match data only lists the items a player ended with, but games end at
// every stage: players who ended with exactly one finished item show what is bought first,
// those with two what comes second, and so on. The build is read slot by slot: the most
// common first item, then the most common second item among players who had that first one,
// then the third given the first two. Items therefore fit together (never the best of two
// different builds), and the order is the one players really use, not the price. A match
// read with its timeline (riot/timelines.js) knows its whole order and counts at every stage.
//
// Enemy team (enemyProfiles, teamVector). Every champion has numbers measured from the
// matches; a team is their sum (magic: the magic share of the damage the five deal), in
// standard deviations over all teams. FEATURES names them.
//
// Answers (learnResponses). For every item: how much more or less often do players buy it
// against such a team? A Poisson regression of "bought it" on the enemy vector, starting from
// the champion's own rate, pooled over every champion that buys the item. Purchases are far
// less noisy than results, so this finds what results alone cannot (Grievous Wounds against
// healing). exp(w · x) multiplies an item's usual rate.
//
// Results have a veto (vetoed). For every item: do its buyers win more the more the enemy team
// asks for it, next to players of the same champion with as many items and as much gold? Over
// all items they do, clearly; an item whose buyers win less (players like it, it does not
// help) is not suggested as an answer.
//
// Logic (itemTraits). What an item does, read from Data Dragon: a reason is only given when
// the item has a property that answers that part of the enemy team (TRAIT_ANSWERS), so a
// coincidence in the purchases never becomes advice.

const FEATURES = ['magic', 'heal', 'cc', 'assassin', 'tank', 'attack', 'shield'];
const F = Object.fromEntries(FEATURES.map((f, i) => [f, i]));

const SLOTS = 6; // finished items a build is planned for (bot has its boots in the quest slot)
const SLOT_MIN = 40; // games with the same items so far, to read the next one from them
const SLOT_OPTIONS = 7;
const OPTION_SHARE = 0.03;
const META_GAMES = 60; // MetaSRC's build path counts like this many games of a slot
const LIFT_PRIOR = 200; // games an option's results start from (the slot's own win rate)
const LIFT_WEIGHT = 5; // popularity multiplier per unit of win rate above the slot's own
const LIFT_RANGE = [0.75, 1.3];
const BOOTS_OWNED = 0.5; // a stage has boots when this share of its players own them
const BOOTS_EARLY = 0.35; // boots before the first item: share of players without one who own them
const BOOTS_SEEN = 15; // players with boots, to choose from them
const PROFILE_MIN = 50; // games for a champion's own numbers
const PROFILE_CAP = 0.97; // healing and crowd control are capped at this quantile of the champions
const RESPONSE_ITEMS = 3; // finished items of a game that says something about situational items
const RESPONSE_MIN = 1500; // purchases to learn an item's responses
const RESPONSE_ITERS = 4;
const RESPONSE_RIDGE = 50; // penalty, in purchases
const RESPONSE_MAX = 0.6; // log rate per standard deviation, at most
const VETO_Z = -2; // standard errors: an item whose answer loses games by this much is not suggested
const EXCLUSIVE_EXPECTED = 40; // expected games with both items, to call a pair exclusive
const EXCLUSIVE_RATE = 0.03; // of which this share or less really happened

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;
const strip = (html) => String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// ---------- Items ----------

// Property -> how Data Dragon's text or tags show it
const TRAIT_TEXT = {
  wounds: /\bWounds\b/i,
  pen: /% (Armor|Magic) Penetration/i,
  cleanse: /remove[sd]? all crowd control/i,
  tenacity: /\bTenacity\b/i,
  spellshield: /spell shield/i,
  stasis: /\bstasis\b/i,
  lifeline: /\bLifeline\b/i,
  shieldbreak: /Shield Reaver/i,
  anticrit: /less damage from Critical Strikes/i,
  antiattack: /reduce the attack speed|damage from (basic )?attacks|blocks? .{0,20}attack damage/i,
  allyshield: /nearby allies .{0,40}shield/i,
};
// Damage by the target's health is not told apart from other health text: Blade of the
// Ruined King, Liandry's Torment
const SHRED = new Set([3153, 6653]);

// Property -> the parts of the enemy team it answers (sign: which way that part has to lean)
const TRAIT_ANSWERS = {
  mr: [['magic', 1]],
  armor: [['magic', -1]],
  wounds: [['heal', 1]],
  pen: [['tank', 1]],
  shred: [['tank', 1]],
  cleanse: [['cc', 1]],
  tenacity: [['cc', 1]],
  spellshield: [['cc', 1], ['assassin', 1], ['magic', 1]],
  stasis: [['assassin', 1]],
  lifeline: [['assassin', 1]],
  allyshield: [['assassin', 1]],
  shieldbreak: [['shield', 1]],
  anticrit: [['attack', 1]],
  antiattack: [['attack', 1]],
};

/** The properties of an item (Data Dragon entry) that answer something */
function itemTraits(id, item) {
  const text = strip(item.description);
  const out = Object.entries(TRAIT_TEXT).filter(([, re]) => re.test(text)).map(([name]) => name);
  if (item.tags?.includes('SpellBlock') || item.tags?.includes('MagicResist')) out.push('mr');
  if (item.tags?.includes('Armor')) out.push('armor');
  if (SHRED.has(Number(id))) out.push('shred');
  return out;
}

/** Property list -> [[feature index, sign], ...] without repeats */
function answersOf(traits) {
  const out = new Map();
  for (const t of traits) for (const [f, sign] of TRAIT_ANSWERS[t] || []) out.set(`${f}:${sign}`, [F[f], sign]);
  return [...out.values()];
}

/**
 * The item a player buys for one that cannot be bought: Muramana -> Manamune, upgraded
 * boots -> the boots they come from.
 */
function buyableOf(id, items) {
  let at = Number(id);
  for (let i = 0; i < 4; i++) {
    const it = items[at];
    if (!it) return at;
    if (it.specialRecipe && items[it.specialRecipe]) at = Number(it.specialRecipe);
    else if (it.tags?.includes('Boots') && (it.depth || 1) > 2 && it.from?.length) at = Number(it.from[0]);
    else return at;
  }
  return at;
}

// ---------- Games ----------

const buyable = (facts, id) => facts.base?.get(id) ?? id;

/** Finished items and boots of a game (g: { gear, order, quest }), as the items they are bought as */
function ownedOf(g, facts, itemsAt) {
  const finished = [];
  let boots = null;
  const see = (raw) => {
    const id = buyable(facts, raw);
    if (facts.boots.has(id)) boots = boots || id;
    else if (facts.completed.has(id) && !finished.includes(id)) finished.push(id);
  };
  for (let i = itemsAt; i < itemsAt + 6; i++) see(g.gear[i]);
  if (g.quest) see(g.quest);
  return { finished, boots };
}

/**
 * What a game says about each stage: [{ items, boots }] with 0, 1, 2 ... finished items. The
 * end of the game is one stage; a game with its purchase order has all the earlier ones too.
 */
function stagesOf(g, facts, itemsAt) {
  const end = ownedOf(g, facts, itemsAt);
  const out = [{ items: end.finished, boots: end.boots }];
  if (!g.order) return out;
  const kept = new Set(end.finished);
  let items = [];
  let boots = null;
  for (const raw of g.order) {
    const id = buyable(facts, raw);
    if (facts.boots.has(id)) boots = boots || id;
    else if (facts.completed.has(id) && kept.has(id) && !items.includes(id)) {
      // The stage as it was just before this purchase
      if (items.length < end.finished.length) out.push({ items, boots });
      items = [...items, id];
    }
  }
  return out;
}

// ---------- Build order ----------

/**
 * The build slot by slot (top of the file). games: [{ gear, win, order, quest }] of one
 * champion and role; meta: { weight, path, boots } from MetaSRC, or null.
 * Returns { slots: [[[item, share], ...], ...], boots: [[item, share], ...], bootsAt }: the
 * options of every slot, best first, given the best ones before it; bootsAt is how many
 * finished items come before the boots.
 */
function buildSlots(games, facts, itemsAt, meta = null) {
  const stages = Array.from({ length: SLOTS + 1 }, () => []);
  const bootCount = new Map();
  for (const g of games) {
    for (const s of stagesOf(g, facts, itemsAt)) {
      if (s.items.length <= SLOTS) stages[s.items.length].push({ items: s.items, boots: s.boots, win: g.win });
    }
    const { boots } = ownedOf(g, facts, itemsAt);
    if (boots) bootCount.set(boots, (bootCount.get(boots) || 0) + 1);
  }
  const metaPath = (meta?.path || []).map((s) => buyable(facts, s.id)).filter((id) => facts.completed.has(id));

  const chosen = [];
  const slots = [];
  for (let k = 1; k <= SLOTS; k++) {
    const has = (s, n) => chosen.reduce((c, id) => c + (s.items.includes(id) ? 1 : 0), 0) >= n;
    // Players with exactly k items who have the ones chosen so far; when they are too few,
    // those with one more item, then those who differ in one item
    let seen = stages[k].filter((s) => has(s, chosen.length));
    if (seen.length < SLOT_MIN && stages[k + 1]) seen = [...seen, ...stages[k + 1].filter((s) => has(s, chosen.length))];
    if (seen.length < SLOT_MIN) seen = [...seen, ...stages[k].filter((s) => has(s, chosen.length - 1) && !has(s, chosen.length))];
    const base = seen.length ? seen.reduce((a, s) => a + s.win, 0) / seen.length : 0.5;
    const tally = new Map();
    let total = 0;
    for (const s of seen) {
      const fresh = s.items.filter((id) => !chosen.includes(id));
      for (const id of fresh) {
        const t = tally.get(id) || { n: 0, wins: 0, games: 0 };
        t.n += 1 / fresh.length;
        t.games++;
        t.wins += s.win;
        tally.set(id, t);
      }
      if (fresh.length) total++;
    }
    // MetaSRC's next item counts like META_GAMES games: it decides where there are few games here
    const next = metaPath.find((id) => !chosen.includes(id));
    if (next) {
      const t = tally.get(next) || { n: 0, wins: 0, games: 0 };
      t.n += META_GAMES;
      tally.set(next, t);
      total += META_GAMES;
    }
    if (total < SLOT_MIN / 2) break;
    const options = [...tally].map(([id, t]) => {
      const lift = (t.wins + LIFT_PRIOR * base) / (t.games + LIFT_PRIOR) - base;
      const factor = Math.min(LIFT_RANGE[1], Math.max(LIFT_RANGE[0], 1 + LIFT_WEIGHT * lift));
      return [id, (t.n / total) * factor];
    }).filter(([, s]) => s >= OPTION_SHARE).sort((a, b) => b[1] - a[1]).slice(0, SLOT_OPTIONS);
    if (!options.length) break;
    slots.push(options.map(([id, s]) => [id, round(s, 3)]));
    chosen.push(options[0][0]);
  }

  // Boots: the choice among players who have them, and when they come
  const seenBoots = [...bootCount.values()].reduce((a, n) => a + n, 0);
  const metaBoots = (meta?.boots || []).map((b) => [buyable(facts, b.id), b.pick]).filter(([id]) => facts.boots.has(id));
  const metaTotal = metaBoots.reduce((a, [, p]) => a + p, 0);
  const share = new Map();
  const weight = metaTotal ? META_GAMES : 0;
  for (const [id, n] of bootCount) share.set(id, n / (seenBoots + weight));
  for (const [id, p] of metaBoots) share.set(id, (share.get(id) || 0) + (weight * p) / metaTotal / (seenBoots + weight));
  const boots = seenBoots >= BOOTS_SEEN || metaTotal
    ? [...share].filter(([, s]) => s >= OPTION_SHARE).sort((a, b) => b[1] - a[1]).map(([id, s]) => [id, round(s, 3)])
    : [];
  const owned = (k) => (stages[k].length ? stages[k].filter((s) => s.boots).length / stages[k].length : 0);
  let bootsAt = 1;
  if (owned(0) >= BOOTS_EARLY) bootsAt = 0;
  else for (let k = 1; k <= 3; k++) if (owned(k) >= BOOTS_OWNED) { bootsAt = k; break; }
  return { slots, boots, bootsAt };
}

// ---------- Enemy team ----------

/**
 * Numbers of every champion, from the matches:
 * { champion: [magic damage/min, physical damage/min, heal, cc, assassin, tank, attack, shield] }
 *   heal    healing per minute beyond what its role usually heals (junglers heal from camps)
 *   cc      seconds of crowd control on others per minute
 *   tank    share of its finished items that only protect (armor, magic resist, health)
 *   attack  share of its finished items with attack speed or critical strike
 *   shield  share of its finished items that strengthen heals and shields
 * A champion with few games gets the average, and its magic share from Data Dragon.
 */
function enemyProfiles(matches, facts, itemsAt) {
  const roleHeal = Array.from({ length: 5 }, () => [0, 0]);
  const sums = new Map();
  for (const m of matches) {
    const minutes = m.d ? m.d / 60 : 0;
    for (const [team, gear, xs] of [[m.b, m.gb, m.xb], [m.r, m.gr, m.xr]]) {
      for (let r = 0; r < 5; r++) {
        const t = sums.get(team[r]) || { n: 0, magic: 0, phys: 0, heal: 0, cc: 0, roles: [0, 0, 0, 0, 0], items: 0, tank: 0, attack: 0, shield: 0 };
        const x = xs?.[r];
        if (x && minutes && x.slice(0, 4).every((v) => v !== null)) {
          t.n++;
          t.magic += x[0] / minutes;
          t.phys += x[1] / minutes;
          t.heal += x[2] / minutes;
          t.cc += x[3] / minutes;
          t.roles[r]++;
          roleHeal[r][0] += x[2] / minutes;
          roleHeal[r][1]++;
        }
        const g = gear?.[r];
        if (g) {
          for (let i = itemsAt; i < itemsAt + 6; i++) {
            const kind = facts.kinds?.get(buyable(facts, g[i]));
            if (!kind) continue;
            t.items++;
            t.tank += kind.tank;
            t.attack += kind.attack;
            t.shield += kind.shield;
          }
        }
        sums.set(team[r], t);
      }
    }
  }
  const healOf = roleHeal.map(([s, n]) => (n ? s / n : 0));
  const known = [...sums].filter(([, t]) => t.n >= PROFILE_MIN);
  const values = new Map(known.map(([c, t]) => [c, [
    t.magic / t.n,
    t.phys / t.n,
    (t.heal - t.roles.reduce((a, n, r) => a + n * healOf[r], 0)) / t.n,
    t.cc / t.n,
    facts.assassin?.has(c) ? 1 : 0,
    t.items ? t.tank / t.items : 0,
    t.items ? t.attack / t.items : 0,
    t.items ? t.shield / t.items : 0,
  ]]));
  // A few champions are counted oddly by the game (Zac heals by picking himself up): no single
  // one may stand for a whole team's healing or crowd control
  for (const i of [2, 3]) {
    const sorted = [...values.values()].map((v) => v[i]).sort((a, b) => a - b);
    const top = sorted[Math.floor(PROFILE_CAP * (sorted.length - 1))];
    for (const v of values.values()) v[i] = Math.min(v[i], top);
  }
  const average = Array.from({ length: 8 }, (_, i) => (values.size ? [...values.values()].reduce((a, v) => a + v[i], 0) / values.size : 0));
  const dealt = average[0] + average[1] || 1000;
  const out = {};
  for (const c of new Set([...Object.keys(facts.magic || {}).map(Number), ...sums.keys()])) {
    const v = values.get(c);
    if (v) out[c] = v.map((x) => round(x, 3));
    else {
      const mg = facts.magic?.[c] ?? 0.5;
      out[c] = [mg * dealt, (1 - mg) * dealt, average[2], average[3], facts.assassin?.has(c) ? 1 : 0, average[5], average[6], average[7]].map((x) => round(x, 3));
    }
  }
  return out;
}

const NO_CHAMPION = [500, 500, 0, 0, 0, 0, 0, 0];

/** Raw FEATURES of a team: the magic share of its damage, the rest summed over its champions */
function rawVector(team, profile) {
  let magic = 0;
  let phys = 0;
  const out = [0, 0, 0, 0, 0, 0, 0];
  for (const c of team) {
    const p = profile[c] || NO_CHAMPION;
    magic += p[0];
    phys += p[1];
    for (let i = 1; i < out.length; i++) out[i] += p[i + 1];
  }
  out[0] = magic + phys ? magic / (magic + phys) : 0.5;
  return out;
}

/** FEATURES of a team in standard deviations over all teams. scale: { mean, sd } */
const teamVector = (team, profile, scale) => rawVector(team, profile).map((v, i) => (v - scale.mean[i]) / scale.sd[i]);

/** Mean and standard deviation of every feature over the teams of the matches */
function teamScale(matches, profile) {
  const n = FEATURES.length;
  const sum = new Array(n).fill(0);
  const square = new Array(n).fill(0);
  let teams = 0;
  for (const m of matches) {
    for (const t of [m.b, m.r]) {
      rawVector(t, profile).forEach((v, i) => {
        sum[i] += v;
        square[i] += v * v;
      });
      teams++;
    }
  }
  const mean = sum.map((s) => s / (teams || 1));
  // A feature that never varies says nothing (and must not divide by a rounded 0)
  const sd = square.map((s, i) => Math.sqrt(Math.max(0, s / (teams || 1) - mean[i] ** 2))).map((v) => (v >= 1e-3 ? v : 1));
  return { mean: mean.map((v) => round(v, 4)), sd: sd.map((v) => round(v, 4)) };
}

// ---------- Answers to the enemy team ----------

/** Solves A x = b for a small symmetric positive definite A */
function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let j = c; j <= n; j++) M[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c || !M[r][c]) continue;
      const f = M[r][c];
      for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Items whose buyers win less when the enemy team asks for them (top of the file): the
 * interaction of owning the item with its answer to the team, from a regression of the result
 * on gold spent, the answer, owning it and both. Results and gold are taken against players of
 * the same champion, role and number of items. rows: learnResponses. Returns a Set.
 */
function vetoed(rows, weights) {
  const cells = new Map();
  for (const row of rows) {
    let byItems = cells.get(row.c);
    if (!byItems) cells.set(row.c, (byItems = new Map()));
    let e = byItems.get(row.own.size);
    if (!e) byItems.set(row.own.size, (e = { n: 0, win: 0, gold: 0 }));
    row.cell = e;
    e.n++;
    e.win += row.win;
    e.gold += row.gold;
  }
  const size = 5;
  const eq = new Map([...weights.keys()].map((id) => [id, { A: Array.from({ length: size }, () => new Array(size).fill(0)), b: new Array(size).fill(0) }]));
  for (const { c, x, own, boots, win, gold, cell } of rows) {
    const y = win - cell.win / cell.n;
    const spent = (gold - cell.gold / cell.n) / 1000;
    for (const p of c.pool) {
      const e = eq.get(p.id);
      if (!e || (p.isBoots && !boots)) continue;
      const w = weights.get(p.id);
      let z = 0;
      for (let i = 0; i < x.length; i++) z += w[i] * x[i];
      const has = own.has(p.id) ? 1 : 0;
      const v = [1, spent, z, has, has * z];
      for (let i = 0; i < size; i++) {
        e.b[i] += v[i] * y;
        for (let j = 0; j < size; j++) e.A[i][j] += v[i] * v[j];
      }
    }
  }
  const out = new Set();
  for (const [id, { A, b }] of eq) {
    for (let i = 0; i < size; i++) A[i][i] += 1e-6;
    // Results are 0/1 around one half: variance about 0.25
    const effect = solve(A, b)[4];
    const se = 0.5 * Math.sqrt(Math.max(0, solve(A, [0, 0, 0, 0, 1])[4]));
    if (se > 0 && effect / se <= VETO_Z) out.add(id);
  }
  return out;
}

/**
 * How the enemy team changes what is bought (top of the file).
 * Returns { items: { item: [log rate per standard deviation of each feature] },
 *   odds: Map "champion:role" -> Map item -> share of its games with RESPONSE_ITEMS items or more,
 *   exclusive: [[a, b], ...] items that are not bought together,
 *   veto: Set of items not to suggest as answers }.
 */
function learnResponses(matches, facts, itemsAt, profile, scale) {
  // One row per player-game with enough finished items: what they bought and against whom
  const rows = [];
  const counts = new Map();
  for (const m of matches) {
    if (!m.gb || !m.gr) continue;
    for (const [team, gear, quest, enemy, win] of [[m.b, m.gb, m.qb, m.r, m.w ? 1 : 0], [m.r, m.gr, m.qr, m.b, m.w ? 0 : 1]]) {
      let x = null;
      for (let r = 0; r < 5; r++) {
        if (!gear[r]) continue;
        const { finished, boots } = ownedOf({ gear: gear[r], quest: quest?.[r] }, facts, itemsAt);
        if (finished.length < RESPONSE_ITEMS) continue;
        x = x || teamVector(enemy, profile, scale);
        const key = `${team[r]}:${r}`;
        let c = counts.get(key);
        if (!c) counts.set(key, (c = { n: 0, boots: 0, items: new Map() }));
        c.n++;
        if (boots) c.boots++;
        const own = boots ? [...finished, boots] : finished;
        for (const id of own) c.items.set(id, (c.items.get(id) || 0) + 1);
        let gold = 0;
        for (let i = itemsAt; i < itemsAt + 6; i++) gold += facts.cost?.[buyable(facts, gear[r][i])] || 0;
        rows.push({ c, x, own: new Set(own), boots: !!boots, win, gold });
      }
    }
  }
  for (const c of counts.values()) {
    c.pool = [...c.items].map(([id, n]) => {
      const isBoots = facts.boots.has(id);
      return { id, isBoots, rate: n / (isBoots ? c.boots : c.n) };
    }).filter((p) => p.rate >= OPTION_SHARE && p.rate < 0.98);
  }

  const n = FEATURES.length;
  const bought = new Map();
  for (const c of counts.values()) for (const p of c.pool) bought.set(p.id, (bought.get(p.id) || 0) + c.items.get(p.id));
  const weights = new Map([...bought].filter(([, k]) => k >= RESPONSE_MIN).map(([id]) => [id, new Array(n).fill(0)]));
  for (let it = 0; it < RESPONSE_ITERS; it++) {
    const eq = new Map([...weights.keys()].map((id) => [id, { H: new Float64Array(n * n), g: new Float64Array(n) }]));
    for (const row of rows) {
      const { x } = row;
      for (const p of row.c.pool) {
        const w = weights.get(p.id);
        if (!w || (p.isBoots && !row.boots)) continue;
        let z = 0;
        for (let i = 0; i < n; i++) z += w[i] * x[i];
        const mu = p.rate * Math.exp(Math.max(-2, Math.min(2, z)));
        const e = (row.own.has(p.id) ? 1 : 0) - mu;
        const { H, g } = eq.get(p.id);
        for (let i = 0; i < n; i++) {
          g[i] += e * x[i];
          const hx = mu * x[i];
          for (let j = 0; j <= i; j++) H[i * n + j] += hx * x[j];
        }
      }
    }
    for (const [id, { H, g }] of eq) {
      const w = weights.get(id);
      const A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i >= j ? H[i * n + j] : H[j * n + i]) + (i === j ? RESPONSE_RIDGE : 0)));
      const step = solve(A, Array.from(g, (v, i) => v - RESPONSE_RIDGE * w[i]));
      weights.set(id, w.map((v, i) => Math.max(-RESPONSE_MAX, Math.min(RESPONSE_MAX, v + step[i]))));
    }
  }

  // Pairs that are never owned together although both are popular on the same champions
  const expected = new Map();
  const together = new Map();
  const pairKey = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  for (const c of counts.values()) {
    const list = c.pool.filter((p) => !p.isBoots);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const k = pairKey(list[i].id, list[j].id);
        expected.set(k, (expected.get(k) || 0) + c.n * list[i].rate * list[j].rate);
      }
    }
  }
  for (const row of rows) {
    const list = [...row.own].filter((id) => !facts.boots.has(id));
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const k = pairKey(list[i], list[j]);
      if (expected.has(k)) together.set(k, (together.get(k) || 0) + 1);
    }
  }
  const exclusive = [...expected].filter(([k, e]) => e >= EXCLUSIVE_EXPECTED && (together.get(k) || 0) <= EXCLUSIVE_RATE * e)
    .map(([k]) => k.split(':').map(Number));

  return {
    items: Object.fromEntries([...weights].map(([id, w]) => [id, w.map((v) => round(v, 3))])),
    odds: new Map([...counts].map(([key, c]) => [key, new Map(c.pool.filter((p) => !p.isBoots).sort((a, b) => b.rate - a.rate).map((p) => [p.id, round(p.rate, 3)]))])),
    exclusive,
    veto: vetoed(rows, weights),
  };
}

/**
 * Everything the app needs to fit a build to an enemy team, apart from the builds themselves:
 * { features, profile, scale, items, answers: { item: [[feature, sign], ...] }, exclusive },
 * and odds for the build rows.
 */
function analyzeResponses(matches, facts, itemsAt) {
  const profile = enemyProfiles(matches, facts, itemsAt);
  const scale = teamScale(matches, profile);
  const { items, odds, exclusive, veto } = learnResponses(matches, facts, itemsAt, profile, scale);
  const answers = Object.fromEntries(Object.keys(items).filter((id) => !veto.has(Number(id))).map((id) => [id, answersOf(facts.traits?.get(Number(id)) || [])]).filter(([, a]) => a.length));
  return { model: { features: FEATURES, profile, scale, items, answers, exclusive }, odds };
}

module.exports = { analyzeResponses, answersOf, buildSlots, buyableOf, enemyProfiles, itemTraits, learnResponses, stagesOf, strip, teamScale, teamVector, FEATURES };
