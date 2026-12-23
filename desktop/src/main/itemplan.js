// The build for one game: the champion's usual build (champion_builds, slot by slot in buying
// order) moved by the enemy team (app_meta.item_responses). Both are learned by the collector
// (collector/src/model/itemplan.js, where the method is explained). Pure functions.

const LIFT_MAX = 1.5; // log rate an enemy team can move an item by, at most
const CARRY = 0.9; // an item pushed out of its slot comes back in the next one with this share of its rate
const FEATURE_MIN = 0.5; // standard deviations a part of the enemy team must stand out by to be a reason
const REASON_MIN = 0.05; // log rate that part must add to the item
const SITUATIONAL_LIFT = 1.15; // times more often bought against such a team, to be suggested
const SITUATIONAL_SHARE = 0.03; // and by at least this share of players
const SITUATIONAL_COUNT = 3;
const NAMED = 2; // champions named per reason
const NAMED_SD = 0.5; // a named champion stands out by this many standard deviations
const NO_CHAMPION = [500, 500, 0, 0, 0, 0, 0, 0];

// How a part of the enemy team is called when it leans one way (1) or the other (-1)
const REASON_TEXT = {
  magic: { 1: 'magic damage', '-1': 'physical damage' },
  heal: { 1: 'healing' },
  cc: { 1: 'crowd control' },
  assassin: { 1: 'assassins' },
  tank: { 1: 'tanks' },
  attack: { 1: 'basic attackers' },
  shield: { 1: 'shields' },
};

/** The enemy team in standard deviations per feature (same as the collector's teamVector) */
function teamVector(team, { profile, scale }) {
  let magic = 0;
  let phys = 0;
  const raw = scale.mean.map(() => 0);
  for (const c of team) {
    const p = profile[c] || NO_CHAMPION;
    magic += p[0];
    phys += p[1];
    for (let i = 1; i < raw.length; i++) raw[i] += p[i + 1];
  }
  raw[0] = magic + phys ? magic / (magic + phys) : 0.5;
  return raw.map((v, i) => (v - scale.mean[i]) / scale.sd[i]);
}

/** Mean and spread of a champion's number (index into its profile) over all champions */
function spreadOf(profile, index) {
  const values = Object.values(profile).map((p) => p[index]);
  const mean = values.reduce((a, v) => a + v, 0) / (values.length || 1);
  return { mean, sd: Math.sqrt(values.reduce((a, v) => a + (v - mean) ** 2, 0) / (values.length || 1)) || 1 };
}

/** The enemy champions behind a feature, most responsible first */
function causesOf(enemies, { profile }, feature, sign) {
  const index = feature === 0 ? (sign > 0 ? 0 : 1) : feature + 1;
  const { mean, sd } = spreadOf(profile, index);
  return enemies.map((c) => ({ c, v: (profile[c] || NO_CHAMPION)[index] }))
    .filter((e) => e.v >= mean + NAMED_SD * sd).sort((a, b) => b.v - a.v).slice(0, NAMED).map((e) => e.c);
}

/**
 * What the enemy team does to one item: { lift, reasons: [{ text, champions }] }. lift: how
 * many times more often it is bought against such a team. A reason needs an item property
 * that answers that part of the team (responses.answers), so numbers alone never make one;
 * an item without such a property keeps its usual rate.
 */
function answerOf(id, x, enemies, responses) {
  const w = responses.items[id];
  if (!w || !responses.answers[id]) return { lift: 1, reasons: [] };
  const z = w.reduce((a, v, f) => a + v * x[f], 0);
  const reasons = responses.answers[id]
    .map(([f, sign]) => ({ f, sign, adds: w[f] * x[f] }))
    .filter((r) => r.sign * x[r.f] >= FEATURE_MIN && r.adds >= REASON_MIN)
    .sort((a, b) => b.adds - a.adds)
    .map(({ f, sign }) => ({ text: REASON_TEXT[responses.features[f]]?.[sign], champions: causesOf(enemies, responses, f, sign) }))
    .filter((r) => r.text);
  return { lift: Math.exp(Math.max(-LIFT_MAX, Math.min(LIFT_MAX, z))), reasons };
}

/**
 * items: a champion_builds row's items ({ slots, shoes, bootsAt, odds, path }); enemies: champion
 * ids; responses: app_meta.item_responses. Returns null for a build without slots (published
 * before them), else
 *   steps        what to buy, in order: [{ id, parts, share, boots, reasons }]; reasons are there
 *                when the enemy team changed or confirmed the choice
 *   situational  [{ id, lift, share, reasons, insteadOf }] answers to this team that are not in
 *                the steps; insteadOf is the step it takes the place of
 */
function planItems(items, enemies, responses) {
  if (!items?.slots?.length) return null;
  const known = responses?.items && responses?.scale ? responses : null;
  const x = known ? teamVector(enemies, known) : null;
  const memo = new Map();
  const answer = (id) => {
    if (!known) return { lift: 1, reasons: [] };
    if (!memo.has(id)) memo.set(id, answerOf(id, x, enemies, known));
    return memo.get(id);
  };
  const pairs = new Set((known?.exclusive || []).flatMap(([a, b]) => [`${a}:${b}`, `${b}:${a}`]));
  const clashes = (id, list) => list.find((other) => pairs.has(`${id}:${other}`));

  const chosen = [];
  const steps = [];
  let carried = new Map();
  for (const options of items.slots) {
    const rates = new Map(carried);
    for (const [id, share] of options) rates.set(id, Math.max(share, rates.get(id) || 0));
    const open = [...rates].filter(([id]) => !chosen.includes(id) && !clashes(id, chosen))
      .map(([id, share]) => ({ id, share, score: share * answer(id).lift })).sort((a, b) => b.score - a.score);
    if (!open.length) break;
    const best = open[0];
    chosen.push(best.id);
    steps.push({ id: best.id, share: best.share, boots: false, reasons: answer(best.id).lift > 1 ? answer(best.id).reasons : [] });
    // The usual choice of this slot, when the enemy team pushed it out, is still wanted next
    const usual = options[0];
    carried = new Map(open.filter((o) => o.id !== best.id && (carried.has(o.id) || o.id === usual[0])).map((o) => [o.id, o.share * CARRY]));
  }

  const shoes = (items.shoes || []).map(([id, share]) => ({ id, share, score: share * answer(id).lift })).sort((a, b) => b.score - a.score);
  if (shoes.length) {
    const reasons = answer(shoes[0].id).lift > 1 ? answer(shoes[0].id).reasons : [];
    steps.splice(Math.min(items.bootsAt ?? 1, steps.length), 0, { id: shoes[0].id, share: shoes[0].share, boots: true, reasons });
  }

  const parts = new Map((items.path || []).map((s) => [s.id, s.parts || []]));
  for (const s of steps) s.parts = parts.get(s.id) || [];

  const situational = (items.odds || [])
    .filter(([id, share]) => share >= SITUATIONAL_SHARE && !chosen.includes(id))
    .map(([id, share]) => ({ id, share, ...answer(id) }))
    .filter((s) => s.lift >= SITUATIONAL_LIFT && s.reasons.length)
    // What this enemy team adds to the item's purchases: common answers before rare ones
    .sort((a, b) => b.share * (b.lift - 1) - a.share * (a.lift - 1))
    .slice(0, SITUATIONAL_COUNT)
    .map((s) => ({ ...s, insteadOf: clashes(s.id, chosen) ?? chosen[chosen.length - 1] ?? null }));
  return { steps, situational };
}

module.exports = { planItems, answerOf, teamVector, REASON_TEXT };
