// The written part of the draft screen: turns the engine's numbers (Engine.gamePlan,
// Engine.jungleFocus, Traits.compProfile, the build's reasons) into short sentences.
// Pure: names come in through nameOf(championId), nothing here is escaped for HTML.
// The words that matter are marked by what they mean for us: {+good}, {-bad}, {!worth knowing};
// html() turns the marks into tags, plain() drops them.

(function (root) {
  const LANE_NAME = { top: 'Top', jungle: 'Jungle', middle: 'Mid', bottom: 'Bot', utility: 'Support' };
  const PART_NAME = { champions: 'champion strength', synergy: 'team synergy', matchups: 'matchups', composition: 'team composition' };
  // How to play the plan our picks lean to, and what to expect from theirs
  const OUR_PLAN = {
    en: '{!Fight as five} behind your {!frontline} and let it start the fights.',
    pk: '{!Wear them down from range} before objectives, and do not take the {-first all-in}.',
    pe: '{!Fight around your carry} and keep your {!peel} for whoever dives them.',
    pi: '{!Catch one enemy} out of position, then turn the kill into an {!objective}.',
    sp: '{!Pressure a side lane} and avoid even {-five-on-five} fights.',
  };
  const THEIR_PLAN = {
    en: 'They want {!front-to-back fights}: do not get {-engaged on in the open}.',
    pk: 'They {!poke}: go in quickly or give the objective up, do not {-stand in range}.',
    pe: 'They play around {!one carry}: reach that carry or keep them out of the fight.',
    pi: 'They look for {!picks}: {!move together} and keep {!vision}.',
    sp: 'They {!split push}: answer the {!side lane} before it reaches your towers.',
  };
  const SLIGHT = 4; // points of win chance from even below which a draft edge is called slight
  const ONE_SIDED = 0.65; // share of a team's damage of one kind that is worth telling

  const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
  const MARK = /\{([+\-!])([^{}]*)\}/g;
  const plain = (text) => text.replace(MARK, '$2');
  const html = (text, esc) => esc(text).replace(MARK, (_, kind, words) => `<b class="kw ${{ '+': 'up', '-': 'down', '!': 'key' }[kind]}">${words}</b>`);
  const oneSided = (magic) => (magic >= ONE_SIDED ? 'magic' : magic <= 1 - ONE_SIDED ? 'physical' : null);

  /**
   * The match in a few lines: [{ title, text }]. plan: Engine.gamePlan; ours and theirs:
   * Traits.compProfile of the two teams; players: Engine.scoutEnemies, once the game has started.
   */
  function matchText({ plan, ours, theirs, players = [], nameOf }) {
    const E = plan.edge;
    const out = [];
    const chance = Math.round(plan.winChance * 100);
    const parts = Object.entries(plan.parts).sort((a, b) => b[1] - a[1]);
    const best = parts.filter(([, v]) => v >= E).slice(0, 2).map(([k]) => `{+${PART_NAME[k]}}`);
    const worst = parts.filter(([, v]) => v <= -E).slice(-2).reverse().map(([k]) => `{-${PART_NAME[k]}}`);
    out.push({ title: 'Draft', text: [
      Math.abs(chance - 50) < 2 ? `{!Even draft} (${chance}%).` : `The draft ${Math.abs(chance - 50) < SLIGHT ? 'slightly ' : ''}{${chance > 50 ? '+favors you' : '-favors them'}} (${chance}% for you).`,
      best.length ? `You are ahead on ${list(best)}.` : '',
      worst.length ? `They are ahead on ${list(worst)}.` : '',
    ].filter(Boolean).join(' ') });

    if (ours?.plan) out.push({ title: 'How to fight', text: ours.mixed ? 'No single plan stands out: {!set up around objectives first} and fight there.' : OUR_PLAN[ours.plan] });

    const early = plan.early >= E ? 1 : plan.early <= -E ? -1 : 0;
    const later = plan.later >= E ? 1 : plan.later <= -E ? -1 : 0;
    const tempo = early > 0 && later <= 0 ? 'You are {+stronger in the first 15 minutes}: {!fight early} and take the lead before the game gets long.'
      : early < 0 && later >= 0 ? `They are {-stronger in the first 15 minutes}${later > 0 ? ', {+you are later}' : ''}: {!play it safe early} and do not fall behind.`
        : early > 0 ? 'You are {+ahead both early and later}: play at your own pace.'
          : early < 0 ? 'They are {-ahead both early and later}: you need {!picks and objectives} they do not see coming.'
            : later > 0 ? 'Even early, {+better for you later}: {!no need to force fights early}.'
              : later < 0 ? 'Even early, {-better for them later}: try to {!end or snowball} before the late game.'
                : 'Neither team has a clear {!power spike}: play the lanes and objectives well.';
    out.push({ title: 'Tempo', text: tempo });

    const lanes = plan.lanes.filter(Boolean);
    const named = (call, mark) => lanes.filter((l) => l.call === call).sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))
      .map((l) => `{${mark}${LANE_NAME[l.role]}} (${nameOf(l.ours)} vs ${nameOf(l.theirs)})`);
    const ahead = named('ahead', '+');
    const behind = named('behind', '-');
    out.push({ title: 'Lanes', text: [
      ahead.length ? `You should win ${list(ahead)}.` : '',
      behind.length ? `Expect a hard lane in ${list(behind)}: {!farm safely} there.` : '',
      ahead.length || behind.length ? '' : 'No lane is clearly won or lost by the draft.',
    ].filter(Boolean).join(' ') });

    const who = (kind) => list(players.filter((p) => p.kinds.includes(kind)).map((p) => `{!${nameOf(p.championId)}} (${LANE_NAME[p.role]}${kind === 'new' ? '' : `, ${p.deaths.toFixed(1)}`})`));
    const enemyPlayers = [
      who('dies') && `{+Die often}, look for kills: ${who('dies')}.`,
      who('new') && `{+New to their champion}, test them early: ${who('new')}.`,
      who('safe') && `{-Rarely die}, do not force it: ${who('safe')}.`,
    ].filter(Boolean).join(' ');
    if (enemyPlayers) out.push({ title: 'Enemy players', text: enemyPlayers });

    if (Math.abs(plan.objectives) >= E) {
      out.push({ title: 'Objectives', text: plan.objectives > 0 ? 'Your team is {+better at the first objectives}: {!contest every one}.' : 'They are {-better at the first objectives}: {!trade} for something else on the map when you arrive late.' });
    }

    const theirDamage = oneSided(plan.damage?.theirs ?? 0.5);
    const ourDamage = oneSided(plan.damage?.ours ?? 0.5);
    const watch = [
      theirs?.plan && !theirs.mixed ? THEIR_PLAN[theirs.plan] : '',
      theirDamage ? `Their damage is mostly {-${theirDamage}}: {!${theirDamage === 'magic' ? 'magic resist' : 'armor'}} pays off.` : '',
      ourDamage ? `Yours is mostly {!${ourDamage}}, so expect {!${ourDamage === 'magic' ? 'magic resist' : 'armor'}} from them.` : '',
    ].filter(Boolean).join(' ');
    if (watch) out.push({ title: 'Watch out', text: watch });
    return out;
  }

  /** Why the jungler should (or should not) spend time in a lane */
  function focusText(note, nameOf) {
    const name = note.championId ? nameOf(note.championId) : '';
    return {
      carry: `${name} decides games when ahead`,
      deny: `keep ${name} down, very strong when ahead`,
      open: 'an even lane that help can tip',
      losing: 'usually a lost lane, help pays off less',
      winning: 'usually wins without help',
      dies: `${name} dies often, good to gank`,
      safe: `${name} rarely dies, hard to gank`,
      new: `the enemy ${name} is new to the champion`,
    }[note.kind] || '';
  }

  /** An item's reasons: "vs healing (Aatrox, Soraka), tanks" */
  function reasonText(reasons, nameOf) {
    if (!reasons?.length) return '';
    return `vs ${reasons.map((r) => `${r.text}${r.champions?.length ? ` (${r.champions.map(nameOf).join(', ')})` : ''}`).join(', ')}`;
  }

  const api = { matchText, focusText, reasonText, plain, html, LANE_NAME };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PlanText = api;
})(typeof window !== 'undefined' ? window : globalThis);
