// Recommended runes, items and summoner spells per champion and role, from the matches.
//
// Every player's runes, final items and spells are recorded with the match (riot/parse.js
// gearOf, GEAR below). For each champion and role:
//   runes   the most used keystone (with its tree) among those used in at least MIN_SHARE of
//           games, replaced only by a common one that wins clearly more (RUNE_Z standard
//           errors), so a page that happened to win cannot beat the standard one; then for
//           that keystone the most
//           used rune in every slot, the most used secondary tree and pair, and shards
//   items   the build slot by slot, in the order players really buy it, with the other
//           options of every slot, the boots and when they come (itemplan.js buildSlots)
//   spells  the most common pair
//   start   the most common set of starting items (matches read with their timeline),
//           with at least START_MIN such games
//   odds    how often players end up with each item in a long game: the champion's real
//           choices. The app moves them by the enemy team (itemplan.js analyzeResponses).
// Builds also depend on the other team: besides the general build ('any'), one is made
// for enemy teams of mostly magic ('ap'), mostly physical ('ad') and mixed damage, where
// there are at least BUCKET_MIN games. A team's magic share is the mean of its champions'
// magic / (magic + attack) ratings (Data Dragon); the thresholds are the lower and upper
// thirds of all teams, so each bucket holds about a third of the games.

const { analyzeResponses, buildSlots, buyableOf, itemTraits, strip } = require('./itemplan');

const GEAR = { primary: 0, keystone: 1, sub: 5, shards: 8, items: 11, spells: 17 };
const MIN_GAMES = 30; // general build
const BUCKET_MIN = 80; // build against one kind of damage
const MIN_SHARE = 0.25; // a keystone must be this common to be chosen (popularity first)
const RUNE_Z = 3; // standard errors a less used keystone must win by over the most used one
const PARTS_MIN = 10; // games with the purchases towards an item, to say what is bought first
const CORE = 3;
const START_MIN = 15; // games with starting items
const POOL_SHARE = 0.03;
const BUILD_EVIDENCE = 250; // games at which MetaSRC's share of a build has fallen to 37%

const DDRAGON = 'https://ddragon.leagueoflegends.com/cdn';

/** Item and champion facts from Data Dragon, see itemFacts */
async function loadDdragon(version, fetchFn = globalThis.fetch) {
  const get = async (file) => {
    const res = await fetchFn(`${DDRAGON}/${version}/data/en_US/${file}`);
    if (!res.ok) throw new Error(`Data Dragon ${file}: HTTP ${res.status}`);
    return res.json();
  };
  const [items, champions] = await Promise.all([get('item.json'), get('champion.json')]);
  return itemFacts(items.data, champions.data);
}

/**
 * items / champions: the data of Data Dragon's item.json and champion.json. Returns
 *   completed, boots  finished items and boots, as they are bought (itemplan.js buyableOf)
 *   base              Map item -> the item it is bought as, for those that cannot be bought
 *   shop, cost, tree  what can start a game; prices; the parts of every item
 *   traits, kinds     what an item answers (itemplan.js), and whether it only protects, is
 *                     for basic attacks, or strengthens heals and shields
 *   magic, assassin   magic share per champion, and the assassins
 */
function itemFacts(items, champions) {
  const completed = new Set();
  const boots = new Set();
  const shop = new Set(); // anything that can start a game (potions too), trinkets aside
  const cost = {};
  const base = new Map();
  const traits = new Map();
  const kinds = new Map();
  for (const [key, it] of Object.entries(items)) {
    const id = Number(key);
    if (!it.maps?.['11'] || it.tags?.includes('Trinket')) continue;
    cost[id] = it.gold?.total || 0;
    if (it.gold?.purchasable !== false) shop.add(id);
    if (it.tags?.includes('Consumable')) continue;
    const isBoots = it.tags?.includes('Boots') && (it.depth || 1) >= 2;
    // Final items, including ones that are not bought but transformed into (Muramana)
    const isFinal = !it.tags?.includes('Boots') && !(it.into || []).length && it.gold.total >= 1600;
    if (!isBoots && !isFinal) continue;
    const bought = buyableOf(id, items);
    if (bought !== id) base.set(id, bought);
    (isBoots ? boots : completed).add(bought);
    traits.set(bought, [...new Set([...(traits.get(bought) || []), ...itemTraits(id, it), ...itemTraits(bought, items[bought])])]);
    const has = (...tags) => tags.some((t) => it.tags?.includes(t));
    kinds.set(bought, {
      tank: !isBoots && has('Armor', 'SpellBlock', 'Health') && !has('Damage', 'SpellDamage', 'CriticalStrike', 'AttackSpeed') ? 1 : 0,
      attack: !isBoots && has('AttackSpeed', 'CriticalStrike') ? 1 : 0,
      shield: /Heal and Shield Power/i.test(strip(it.description)) ? 1 : 0,
    });
  }
  const magic = {};
  const assassin = new Set();
  for (const c of Object.values(champions)) {
    if (c.tags?.includes('Assassin')) assassin.add(Number(c.key));
    const { attack = 0, magic: m = 0 } = c.info || {};
    magic[Number(c.key)] = attack + m ? m / (attack + m) : 0.5;
  }
  const tree = new Map();
  const below = (id, set) => {
    for (const f of items[id]?.from || []) {
      if (!set.has(Number(f))) {
        set.add(Number(f));
        below(f, set);
      }
    }
    return set;
  };
  for (const id of [...completed, ...boots]) tree.set(id, below(id, new Set()));
  return { completed, boots, base, shop, magic, assassin, cost, tree, traits, kinds };
}

const mode = (values) => {
  const count = new Map();
  for (const v of values) count.set(v, (count.get(v) || 0) + 1);
  let best = null;
  for (const [v, n] of count) if (!best || n > best.n) best = { v, n };
  return best ? best.v : null;
};

// What MetaSRC's pages say (sources/metasrc.js) counts for meta.weight (0.5-1, the rest is
// this model's own games): a choice's score is weight x its share on MetaSRC + (1 - weight)
// x its share of the games here.
function pickRunes(games, meta = null) {
  const byKey = new Map();
  for (const g of games) {
    const k = `${g.gear[GEAR.primary]}:${g.gear[GEAR.keystone]}`;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(g);
  }
  const w = meta?.runes?.length ? meta.weight : 0;
  let best = null;
  if (w) {
    // Keystone: shares on MetaSRC (its pages) and here, blended
    const total = meta.runes.reduce((a, r) => a + r.pick, 0) || 1;
    for (const [k, list] of byKey) {
      if (list.length < 5) continue;
      const keystone = Number(k.split(':')[1]);
      const onMeta = meta.runes.filter((r) => r.keystone === keystone).reduce((a, r) => a + r.pick, 0) / total;
      const s = w * onMeta + (1 - w) * (list.length / games.length);
      if (!best || s > best.s) best = { k, list, s };
    }
  } else {
    // The most used keystone, unless a common one clearly wins more (not just by chance)
    for (const [k, list] of byKey) {
      if (list.length < MIN_SHARE * games.length) continue;
      const rate = list.reduce((a, g) => a + g.win, 0) / list.length;
      if (!best || list.length > best.list.length) best = { k, list, rate };
    }
    if (best) {
      for (const [k, list] of byKey) {
        if (k === best.k || list.length < MIN_SHARE * games.length) continue;
        const rate = list.reduce((a, g) => a + g.win, 0) / list.length;
        const se = Math.sqrt(0.25 * (1 / list.length + 1 / best.list.length));
        if ((rate - best.rate) / se >= RUNE_Z) best = { k, list, rate };
      }
    }
  }
  if (!best) return null;
  const list = best.list;
  const [primary, keystone] = best.k.split(':').map(Number);
  const slot = (i) => mode(list.map((g) => g.gear[i]));
  let sub = slot(GEAR.sub);
  const onMetaSub = w ? meta.runes.filter((r) => r.keystone === keystone) : [];
  if (onMetaSub.length) {
    const total = onMetaSub.reduce((a, r) => a + r.pick, 0) || 1;
    const subs = new Set([...list.map((g) => g.gear[GEAR.sub]), ...onMetaSub.map((r) => r.sub)]);
    let top = null;
    for (const s of subs) {
      const onMeta = onMetaSub.filter((r) => r.sub === s).reduce((a, r) => a + r.pick, 0) / total;
      const here = list.filter((g) => g.gear[GEAR.sub] === s).length / list.length;
      const score = w * onMeta + (1 - w) * here;
      if (!top || score > top.score) top = { s, score };
    }
    sub = top.s;
  }
  const withSub = list.filter((g) => g.gear[GEAR.sub] === sub);
  const pair = mode((withSub.length ? withSub : list).map((g) => `${g.gear[6]}:${g.gear[7]}`)).split(':').map(Number);
  const shards = mode(list.map((g) => g.gear.slice(GEAR.shards, GEAR.shards + 3).join(':'))).split(':').map(Number);
  return { primary, sub, perks: [keystone, slot(2), slot(3), slot(4), ...pair, ...shards] };
}

/**
 * What a player bought towards each of their final items, from the purchases in order:
 * Map item -> the components of its recipe bought since the previous finished item.
 */
function stepsOf(order, finals, { completed, boots, tree }) {
  const steps = new Map();
  const pending = [];
  for (const id of order) {
    const done = completed.has(id) || boots.has(id);
    if (!done) {
      pending.push(id);
      continue;
    }
    if (!(finals.has(id) || boots.has(id)) || steps.has(id)) continue;
    const below = tree?.get(id);
    const parts = [];
    for (let i = 0; i < pending.length; i++) {
      if (!below?.has(pending[i])) continue;
      parts.push(pending[i]);
      pending.splice(i--, 1);
    }
    steps.set(id, parts);
  }
  return steps;
}

/** For each of the items, the components most players buy before it: Map item -> ids (PARTS_MIN games needed) */
function modelParts(games, ids, facts) {
  const tally = new Map(ids.map((id) => [id, new Map()]));
  for (const g of games) {
    if (!g.order) continue;
    const finals = new Set(g.gear.slice(GEAR.items, GEAR.items + 6).map((id) => facts.base?.get(id) ?? id));
    for (const [id, parts] of stepsOf(g.order, finals, facts)) {
      const t = tally.get(id);
      if (t) t.set(parts.join(':'), (t.get(parts.join(':')) || 0) + 1);
    }
  }
  const out = new Map();
  for (const [id, t] of tally) {
    const seen = [...t.values()].reduce((a, n) => a + n, 0);
    if (seen < PARTS_MIN) continue;
    out.set(id, mode([...t].flatMap(([k, n]) => Array(n).fill(k)))?.split(':').filter(Boolean).map(Number) || []);
  }
  return out;
}

/**
 * The items of a build row: slots, shoes, bootsAt (itemplan.js buildSlots) and, read off them,
 *   path   every slot's first choice with its components, boots where they are bought
 *   core   the first CORE items of the path, more the rest and the other common choices
 *   boots  the usual boots; pool every real choice; odds [[item, share], ...] of long games
 */
function pickItems(games, facts, meta = null, odds = null) {
  const { slots, boots: shoes, bootsAt } = buildSlots(games, facts, GEAR.items, meta);
  const build = slots.map((options) => options[0][0]);
  const boots = shoes[0]?.[0] ?? null;
  const ordered = [...build];
  if (boots) ordered.splice(Math.min(bootsAt, ordered.length), 0, boots);
  const parts = modelParts(games, ordered, facts);
  const metaParts = new Map((meta?.path || []).map((s) => [s.id, s.parts]));
  const common = [...(odds || new Map()).keys()];
  const others = [...new Set([...slots.flatMap((options) => options.map(([id]) => id)), ...common])].filter((id) => !build.includes(id));
  return {
    core: build.slice(0, CORE),
    more: [...build.slice(CORE), ...others].slice(0, 7),
    boots,
    start: pickStart(games, facts.shop, meta),
    pool: [...new Set([...build, ...common, ...others, ...shoes.map(([id]) => id)])],
    path: ordered.map((id) => ({ id, parts: (parts.get(id)?.length ? parts.get(id) : metaParts.get(id)) || [] })),
    slots,
    shoes,
    bootsAt,
    odds: [...(odds || new Map())].filter(([, share]) => share >= POOL_SHARE),
  };
}

/** The most common set of starting items, or null with too few games read with a timeline */
function pickStart(games, shop, meta = null) {
  const w = meta?.start?.length ? meta.weight : 0;
  const sets = games.filter((g) => g.start).map((g) => g.start.filter((id) => !shop || shop.has(id)).join(':')).filter(Boolean);
  if (!w) return sets.length < START_MIN ? null : mode(sets).split(':').map(Number);
  const share = new Map();
  if (sets.length >= START_MIN) for (const s of sets) share.set(s, (share.get(s) || 0) + (1 - w) / sets.length);
  const total = meta.start.reduce((a, s) => a + s.pick, 0) || 1;
  for (const s of meta.start) {
    const key = s.items.filter((id) => !shop || shop.has(id)).sort((a, b) => a - b).join(':');
    if (key) share.set(key, (share.get(key) || 0) + (w * s.pick) / total);
  }
  const best = [...share].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0].split(':').map(Number) : null;
}

function pickSpells(games, meta = null) {
  const key = (a, b) => [a, b].sort((x, y) => x - y).join(':');
  const w = meta?.spells?.length ? meta.weight : 0;
  if (!w) return mode(games.map((g) => key(g.gear[GEAR.spells], g.gear[GEAR.spells + 1]))).split(':').map(Number);
  const share = new Map();
  for (const g of games) {
    const k = key(g.gear[GEAR.spells], g.gear[GEAR.spells + 1]);
    share.set(k, (share.get(k) || 0) + (1 - w) / games.length);
  }
  const total = meta.spells.reduce((a, s) => a + s.pick, 0) || 1;
  for (const s of meta.spells) {
    const k = key(...s.ids);
    share.set(k, (share.get(k) || 0) + (w * s.pick) / total);
  }
  return [...share].sort((a, b) => b[1] - a[1])[0][0].split(':').map(Number);
}

/** Lower and upper third of teams' magic share: [low, high] */
function thresholds(matches, magic) {
  const shares = [];
  for (const m of matches) {
    if (!m.gb) continue;
    for (const t of [m.b, m.r]) shares.push(t.reduce((a, c) => a + (magic[c] ?? 0.5), 0) / 5);
  }
  if (!shares.length) return [0.35, 0.55];
  shares.sort((a, b) => a - b);
  return [shares[Math.floor(shares.length / 3)], shares[Math.floor((2 * shares.length) / 3)]];
}

/** 'ap', 'ad' or 'mixed' for an enemy team */
const bucketOf = (team, magic, [low, high]) => {
  const share = team.reduce((a, c) => a + (magic[c] ?? 0.5), 0) / team.length;
  return share >= high ? 'ap' : share <= low ? 'ad' : 'mixed';
};

/**
 * @param matches compact matches (those with gear count)
 * @param facts   loadDdragon() result
 * @param metaBuilds optional { weight, builds: { "champion:role": entry } } read from MetaSRC
 * @returns { rows: [{ champion_id, role, bucket, games, runes, items, spells }], thresholds,
 *   responses: how builds change with the enemy team (itemplan.js analyzeResponses) }
 */
function analyzeBuilds(matches, facts, metaBuilds = null) {
  const ROLES = ['top', 'jungle', 'middle', 'bottom', 'utility'];
  const cut = thresholds(matches, facts.magic);
  const { model: responses, odds } = analyzeResponses(matches, facts, GEAR.items);
  const groups = new Map();
  const add = (key, g) => {
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(g);
  };
  for (const m of matches) {
    if (!m.gb || !m.gr) continue;
    for (const [team, gear, enemy, won] of [[m.b, m.gb, m.r, m.w === 1], [m.r, m.gr, m.b, m.w === 0]]) {
      const bucket = bucketOf(enemy, facts.magic, cut);
      team.forEach((c, r) => {
        if (!gear[r]) return;
        const sets = team === m.b ? m.sb : m.sr;
        const orders = team === m.b ? m.ob : m.or;
        const quests = team === m.b ? m.qb : m.qr;
        const g = { gear: gear[r], win: won ? 1 : 0, start: sets?.[r] || null, order: orders?.[r] || null, quest: quests?.[r] || 0 };
        add(`${c}:${r}:any`, g);
        add(`${c}:${r}:${bucket}`, g);
      });
    }
  }
  const rows = [];
  for (const [key, games] of groups) {
    const [c, r, bucket] = key.split(':');
    if (games.length < (bucket === 'any' ? MIN_GAMES : BUCKET_MIN)) continue;
    const entry = metaBuilds?.builds?.[`${c}:${ROLES[Number(r)]}`];
    // MetaSRC only fills what the games here cannot say: its say fades as the games add up
    const meta = entry ? { ...entry, weight: Math.exp(-games.length / BUILD_EVIDENCE) } : null;
    const runes = pickRunes(games, meta);
    if (!runes) continue;
    rows.push({
      champion_id: Number(c), role: ROLES[Number(r)], bucket, games: games.length,
      runes, items: pickItems(games, facts, meta, odds.get(`${c}:${r}`)), spells: pickSpells(games, meta),
    });
  }
  return { rows, thresholds: cut, responses };
}

module.exports = { analyzeBuilds, itemFacts, loadDdragon, bucketOf, GEAR };
