// The pick order as it is lived through a draft: which order is shown, and when to ask for or
// accept a pick order swap. Pure: the app passes the time in and does the sending.
//
// In the client a slot of the pick order keeps its cell id for the whole draft and a swap moves
// the two PLAYERS to each other's cells. So players are told apart by their role here, never by
// their cell: an order kept by cell would mean other players after the first swap.
// Swaps stay possible while our side is picking (until the player locks in), so an enemy lane
// that has just shown can still be answered in the same turn.

(function (root) {
  const STABILITY_MS = 2500; // a better order must hold this long before it replaces the shown one
  const MIN_GAIN = 4; // points the plan must save to change it (see Engine.planPickOrder)
  const URGENT = 20; // a saving this large (a lane opponent just showed) counts at once
  // The earlier picker asks first, so two Itachios rarely ask each other at once
  const ASK_AFTER = { usual: [1200, 3500], urgent: [300, 2000] };

  const roleOf = (r) => r.p.position;

  /**
   * The order on screen. update({ gameId, rated, plan, locks, now }) returns
   * { suggested, waitMs }: rated in the suggested order; waitMs is set while a better order is
   * waiting to prove stable (call again then). rated: the teammates still to pick, in the
   * client's order; plan: Engine.planPickOrder; locks: any string that changes with every lock.
   */
  function createOrder(Engine) {
    let s = {};
    return {
      update({ gameId, rated, plan, locks, now }) {
        if (!s.order || s.gameId !== gameId) s = { gameId, order: null, pending: null, locks, dirty: false };
        // Hovers and swaps do not move the order, only locks do
        if (s.locks !== locks) Object.assign(s, { locks, dirty: true });
        const byCell = new Map(rated.map((r) => [r.p.cellId, r]));
        const byRole = new Map(rated.map((r) => [roleOf(r), r]));
        const desired = plan.order.map((cell) => roleOf(byCell.get(cell)));
        // Whoever has locked in leaves the shown order; the others keep their places
        const shown = (s.order || []).filter((role) => byRole.has(role));
        const kept = shown.length === desired.length ? shown : [];
        const cells = (roles) => roles.map((role) => byRole.get(role).p.cellId);
        const gain = kept.length ? plan.costOf(cells(kept)) - plan.costOf(cells(desired)) : Infinity;
        const next = Engine.stabilizePickOrder(kept, s.pending, desired, now, gain >= URGENT ? 0 : STABILITY_MS, !kept.length || s.dirty, gain, MIN_GAIN);
        s.order = next.order;
        s.pending = next.pending;
        if (!next.pending) s.dirty = false;
        return {
          suggested: s.order.map((role) => byRole.get(role)),
          waitMs: next.pending ? Math.max(0, STABILITY_MS - (now - next.pending.since)) : null,
        };
      },
    };
  }

  /** Points the plan saves when two players trade places. rated in the client's order. */
  function gainOf(plan, rated, a, b) {
    const now = rated.map((r) => r.p.cellId);
    const after = now.map((cell) => (cell === a ? b : cell === b ? a : cell));
    return plan.costOf(now) - plan.costOf(after);
  }

  /**
   * When to act on a swap. next({ gameId, swaps, local, rated, plan, trades, locks, settled, now })
   * returns { send: { id, action, cellId } | null, waitMs }: send it, or call again after waitMs.
   * swaps: the client's list ({ id, cellId, state }); local: our cell; trades: the wanted
   * trades ([[player, player]]); settled: the order is not waiting for a better one.
   * Asked once per situation: the same players in the same places, and for a trade that answers
   * a lane opponent, the same locked picks. So a declined swap is not repeated for nothing.
   */
  function createSwapper() {
    let s = {};
    const none = { send: null, waitMs: null };
    return {
      next({ gameId, swaps, local, rated, plan, trades, locks, settled, now }) {
        if (s.gameId !== gameId) s = { gameId, asked: new Set(), answered: new Set(), mine: new Map(), wait: null };
        const trade = trades.find(([a, b]) => a.cellId === local || b.cellId === local);
        const partner = trade ? (trade[0].cellId === local ? trade[1] : trade[0]).cellId : null;
        const gain = partner === null ? 0 : gainOf(plan, rated, local, partner);
        const picks = (cell) => rated.some((r) => r.p.cellId === cell);

        const incoming = swaps.find((x) => x.state === 'RECEIVED');
        if (incoming) {
          s.wait = null;
          const good = incoming.cellId === partner
            || (picks(local) && picks(incoming.cellId) && gainOf(plan, rated, local, incoming.cellId) >= MIN_GAIN);
          if (!good || s.answered.has(incoming.id)) return none;
          s.answered.add(incoming.id);
          return { send: { id: incoming.id, action: 'accept', cellId: incoming.cellId }, waitMs: null };
        }

        const sent = swaps.find((x) => x.state === 'SENT');
        if (sent) {
          s.wait = null;
          // Our own request that a new pick made pointless gives way to the one wanted now
          if (!settled || sent.cellId === partner || !s.mine.has(sent.id)) return none;
          s.mine.delete(sent.id);
          return { send: { id: sent.id, action: 'cancel', cellId: sent.cellId }, waitMs: null };
        }

        const target = partner === null ? null : swaps.find((x) => x.cellId === partner && x.state === 'AVAILABLE');
        const urgent = gain >= URGENT;
        const key = target && `${partner}|${rated.map(roleOf).join()}${urgent ? `|${locks}` : ''}`;
        if (!key || !settled || s.asked.has(key)) {
          s.wait = null;
          return none;
        }
        if (s.wait?.key !== key) {
          const order = rated.map((r) => r.p.cellId);
          s.wait = { key, until: now + ASK_AFTER[urgent ? 'urgent' : 'usual'][order.indexOf(local) < order.indexOf(partner) ? 0 : 1] };
        }
        if (now < s.wait.until) return { send: null, waitMs: s.wait.until - now };
        s.wait = null;
        s.asked.add(key);
        s.mine.set(target.id, partner);
        return { send: { id: target.id, action: 'request', cellId: partner }, waitMs: null };
      },
    };
  }

  const api = { createOrder, createSwapper };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PickOrder = api;
})(typeof window !== 'undefined' ? window : globalThis);
