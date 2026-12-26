// The written part of the Role Planner: why a player is on a role, from Engine.lineupRoles.
// Pure: names come in through nameOf(playerId). The words are marked as in plantext.js:
// {+good}, {-bad}, {!worth knowing}.

(function (root) {
  const NAME = { top: 'Top', jungle: 'Jungle', middle: 'Mid', bottom: 'Bot', utility: 'Support' };
  const FEW_GAMES = 10;
  const FORM = 3; // points from which results count as better or worse than the drafts
  const LINEUP_GAMES = 5;
  const LINEUP_POINTS = 5;
  const CLOSE = 3;

  const count = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  const percent = (x) => (x > 0 && x < 0.01 ? 'under 1%' : `${Math.round(100 * x)}%`);

  // How this role compares with the player's others, and what keeps them off a better one
  function choice(pick, cells, picks, nameOf, held) {
    const others = Object.entries(cells).filter(([role]) => role !== pick.role).sort((a, b) => b[1].points - a[1].points);
    const [role, other] = others[0];
    const ahead = pick.points - other.points;
    if (ahead >= CLOSE) return `{+Best role}, ${ahead} ahead of ${NAME[role]}`;
    const there = picks.find((p) => p.role === role);
    const why = !there ? '' : held[there.id] === role ? `, but {!${nameOf(there.id)}} is held there` : other.costs > 0 ? `, but the team needs {!${nameOf(there.id)}} there` : '';
    return ahead > -CLOSE ? `{!As good on ${NAME[role]}}${why}` : `{!Better on ${NAME[role]}} (+${-ahead})${why}`;
  }

  /**
   * pick: one of an option's picks; cells: this player's roles; picks: the whole option;
   * held: { playerId: role } fixed by hand. Returns marked texts, the most telling first.
   */
  function reasons({ pick, cells, picks, nameOf, held = {} }) {
    const here = held[pick.id] === pick.role;
    const known = Object.values(cells).some((c) => c.games);
    if (!known) return [...(here ? ['{!Held here}'] : []), '{!No ranked games} to go by'];
    const out = [here ? `{!Held here}${pick.costs > 0 ? `, costs the team {-${pick.costs}}` : ''}` : choice(pick, cells, picks, nameOf, held)];
    if (!pick.games) out.push('{-Never played} this season');
    else if (pick.games < FEW_GAMES) out.push(`{-Only ${count(pick.games, 'game')}} here`);
    else if (pick.share >= 0.5) out.push(`{+Main role}, ${percent(pick.share)} of their games`);
    else out.push(`${pick.share >= 0.2 ? '{+Plays it often}' : pick.share >= 0.1 ? '{!Plays it sometimes}' : '{-Rarely plays it}'}, ${percent(pick.share)} of their games`);
    if (pick.form >= FORM) out.push('{+Wins more} than the drafts predict');
    else if (pick.form <= -FORM) out.push('{-Wins less} than the drafts predict');
    if (pick.games >= FEW_GAMES) {
      if (pick.depth >= 4) out.push(`{+Deep pool}, ${count(pick.depth, 'champion')}`);
      else if (pick.depth <= 1) out.push('{-Thin pool}');
    }
    const together = pick.parts.team;
    if (together?.games >= LINEUP_GAMES && Math.abs(together.points) >= LINEUP_POINTS) {
      out.push(`${together.points > 0 ? '{+Works}' : '{-Struggles}'} in this lineup, ${count(together.games, 'game')}`);
    }
    // Someone who chose every role chose none
    if (pick.chosen === false) out.push('{-Not chosen} in Roster');
    else if (pick.chosen && Object.values(cells).some((c) => !c.chosen)) out.push('{+Chosen} in Roster');
    return out;
  }

  const api = { reasons };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RolePlan = api;
})(typeof window !== 'undefined' ? window : globalThis);
