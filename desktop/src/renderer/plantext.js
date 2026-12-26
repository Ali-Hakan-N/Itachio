// The written part of the draft screen: turns the engine's numbers (Engine.gamePlan,
// Engine.jungleFocus, Traits.compProfile, the build's reasons) into short sentences.
// Pure: names come in through nameOf(championId), nothing here is escaped for HTML.
// The words that matter are marked by what they mean for us: {+good}, {-bad}, {!worth knowing};
// html() turns the marks into tags, plain() drops them.

(function (root) {
  const LANE_NAME = { top: 'Top', jungle: 'Jungle', middle: 'Mid', bottom: 'Bot', utility: 'Support' };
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
  const ONE_SIDED = 0.65; // share of a team's damage of one kind that is worth telling

  const list = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);
  const MARK = /\{([+\-!])([^{}]*)\}/g;
  const plain = (text) => text.replace(MARK, '$2');
  const html = (text, esc) => esc(text).replace(MARK, (_, kind, words) => `<b class="kw ${{ '+': 'up', '-': 'down', '!': 'key' }[kind]}">${words}</b>`);
  const oneSided = (magic) => (magic >= ONE_SIDED ? 'magic' : magic <= 1 - ONE_SIDED ? 'physical' : null);

  // The player's own lane, by role and by how the draft sees it
  const MY_LANE = {
    lane: {
      ahead: ['{+You should win}', '{!trade early}, crash waves and take plates'],
      even: ['{!Even lane}', '{!no early deaths}, look for the small lead'],
      behind: ['{-Hard lane}', '{!farm safely}, keep the wave near your tower'],
    },
    jungle: {
      ahead: ['{+You are faster}', '{!contest their camps} and scuttles'],
      even: ['{!Even start}', 'be first where a {!lane can fight}'],
      behind: ['{-They are faster}', '{!avoid 1v1s} and trade to the other side of the map'],
    },
    utility: {
      ahead: ['{+You should win}', '{!play forward} and fight for brush control'],
      even: ['{!Even lane}', '{!punish mistakes}, then roam with your jungler'],
      behind: ['{-Hard lane}', '{!keep your carry alive} and call for help'],
    },
  };

  /**
   * What to do in this match, most personal first: [{ title, text }], only lines a player can act
   * on. plan: Engine.gamePlan; role: the player's own; ours and theirs: Traits.compProfile of the
   * two teams; players: Engine.scoutEnemies, once the game has started; focus: Engine.jungleFocus,
   * which decides the lanes to play through, so the map and the jungler never say different things.
   */
  function matchText({ plan, role = '', ours, theirs, players = [], focus = null, nameOf }) {
    const E = plan.edge;
    const out = [];
    const lanes = plan.lanes.filter(Boolean);

    const mine = lanes.find((l) => l.role === role);
    if (mine) {
      const [state, todo] = (MY_LANE[role] || MY_LANE.lane)[mine.call];
      const him = nameOf(mine.theirs);
      const read = players.find((p) => p.championId === mine.theirs)?.kinds || [];
      out.push({ title: role === 'jungle' ? 'You' : 'Your lane', text: [
        `${state} against ${him}: ${todo}.`,
        read.includes('dies') ? `This player {+dies often}: {!look for kills}.` : '',
        read.includes('safe') ? `This player {-rarely dies}: {!do not force it}.` : '',
        read.includes('new') ? `This player is {+new to the champion}: {!test them early}.` : '',
      ].filter(Boolean).join(' ') });
    }

    const clear = (comp) => comp?.plan && (!comp.mixed || comp.types?.length > 0);
    if (ours?.plan) out.push({ title: 'Win by', text: !clear(ours) ? '{!Set up around objectives first} and fight there.' : OUR_PLAN[ours.plan] });

    const early = plan.early >= E ? 1 : plan.early <= -E ? -1 : 0;
    const later = plan.later >= E ? 1 : plan.later <= -E ? -1 : 0;
    const when = early > 0 && later <= 0 ? '{+Stronger in the first 15 minutes}: {!fight early} and take the lead before the game gets long.'
      : early < 0 && later >= 0 ? '{-They are stronger in the first 15 minutes}: {!play it safe early}, your time comes later.'
        : early > 0 ? '{+Ahead both early and later}: {!play at your own pace}.'
          : early < 0 ? '{-Behind both early and later}: win through {!picks and objectives}.'
            : later > 0 ? '{+Better later}: {!no need to force fights early}.'
              : later < 0 ? '{-They are better later}: {!end or snowball} before the late game.' : '';
    if (when) out.push({ title: 'When', text: when });

    const others = (call, mark) => lanes.filter((l) => l !== mine && l.role !== 'jungle' && l.call === call).sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff))
      .map((l) => `{${mark}${LANE_NAME[l.role]}} (${nameOf(l.ours)})`);
    // The lane the jungler plays towards and those worth more than usual; not the ones worth less
    const inLane = (lane) => (lane === 'bottom' ? ['bottom', 'utility'] : [lane]);
    const focused = (pick, mark) => focus.lanes.filter(pick).map((l) => {
      const names = lanes.filter((x) => inLane(l.lane).includes(x.role)).map((x) => nameOf(x.ours));
      return `{${mark}${LANE_NAME[l.lane]}}${names.length ? ` (${names.join(', ')})` : ''}`;
    });
    const strong = focus ? focused((l, i) => i === 0 || l.trend === 'more', '+') : others('ahead', '+');
    const weak = focus ? focused((l, i) => i > 0 && l.trend === 'less' && !inLane(l.lane).includes(role), '-') : others('behind', '-');
    if (strong.length || weak.length) out.push({ title: 'Map', text: [
      strong.length ? `{!Play through} ${list(strong)}.` : '',
      weak.length ? `{!Do not invest} in ${list(weak)}.` : '',
    ].filter(Boolean).join(' ') });

    const who = (kind) => list(players.filter((p) => p.championId !== mine?.theirs && p.kinds.includes(kind)).map((p) => `{!${nameOf(p.championId)}} (${LANE_NAME[p.role]})`));
    const targets = [
      who('dies') && `{+Die often}: ${who('dies')}.`,
      who('new') && `{+New to their champion}: ${who('new')}.`,
      who('safe') && `{-Hard to kill}: ${who('safe')}.`,
    ].filter(Boolean).join(' ');
    if (targets) out.push({ title: 'Targets', text: targets });

    if (Math.abs(plan.objectives) >= E) {
      out.push({ title: 'Objectives', text: plan.objectives > 0 ? '{+Yours early}: {!contest every one}.' : '{-Theirs early}: {!trade} for something on the other side of the map.' });
    }

    const theirDamage = oneSided(plan.damage?.theirs ?? 0.5);
    const watch = [
      clear(theirs) ? THEIR_PLAN[theirs.plan] : '',
      theirDamage ? `Mostly {-${theirDamage} damage}: buy {!${theirDamage === 'magic' ? 'magic resist' : 'armor'}}.` : '',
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
      open: 'help can tip this lane',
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
