// The app's core: listens to LCU events, keeps the draft state, saves history
// to Supabase and publishes updates to the UI.
// Independent of Electron; tests run it with a mock LCU and a fake data layer.

const { EventEmitter } = require('node:events');
const { normalizeSession, normalizeLobby } = require('./champselect');
const { parseEndOfGame, parsePlayers } = require('./endofgame');
// The UI's scoring engine also runs here, to record each pick's score
globalThis.Recommend = globalThis.Recommend || require('../renderer/recommend');
const { Engine } = require('../renderer/model');
const { planItems } = require('./itemplan');
const { playersOf, summarize, historyPath, masteryPath, rankedPath } = require('./scout');

/**
 * What the team's games with one five say about the enemy champions: { championId: [games, our wins] }.
 * games: [{ side: 'blue'|'red', win, blue: [ids], red: [ids] }] (player_games rows).
 */
function teamHistoryOf(games) {
  const byChampion = {};
  for (const g of games || []) {
    const enemy = g.side === 'blue' ? g.red : g.blue;
    for (const id of enemy || []) {
      const e = (byChampion[id] ||= [0, 0]);
      e[0] += 1;
      e[1] += g.win ? 1 : 0;
    }
  }
  return { games: (games || []).length, byChampion };
}

const PRE_GAME_PHASES = new Set(['None', 'Lobby', 'Matchmaking', 'ReadyCheck']);
// The draft stays on screen while the game is played and goes when it is over
const AFTER_GAME_PHASES = new Set(['WaitingForStats', 'PreEndOfGame', 'EndOfGame']);
const SWAP_ACTIONS = new Set(['request', 'accept', 'decline', 'cancel']);
const SCOUT_TRIES = 20; // the client lists the players a moment after the game starts
const SCOUT_RETRY_MS = 3000;
const SCOUT_TIMEOUT_MS = 20000; // the client can take several seconds per player
const SCOUT_HISTORY_TIMEOUT_MS = 40000; // and about ten for the match history
const MODEL_CHECK_MS = 10 * 60 * 1000; // how often to look for a newer model

/** The steps of a build published before slots: its path, else its core items and boots */
function pathSteps(items) {
  if (items.path?.length) return items.path.map((s) => ({ id: s.id, parts: s.parts || [], reasons: [] }));
  return [...(items.core || []), items.boots].filter(Boolean).map((id) => ({ id, parts: [], reasons: [] }));
}

class AppCore extends EventEmitter {
  constructor({ lcu, data, log = console, settings = {} }) {
    super();
    this.lcu = lcu;
    this.data = data;
    this.log = log;
    // Options: send runes, summoner spells and the item set to the client on their own, each by itself
    this.settings = { autoRunes: false, autoSpells: false, autoItems: false, ...settings };
    this.state = {
      me: null,
      team: null,
      members: [],
      pools: [],
      champions: [],
      patch: null,
      stats: { meta: [], synergy: [], matchup: [] },
      metaSrcHealth: null,
      model: null, // learned win model; when missing the older scoring is used
      lcu: { connected: false, phase: 'None', summoner: null },
      draft: null,
      lobby: null, // the party waiting or queueing: { queueId, members: [{ puuid, isLocal, preferences }] }
      teamHistory: null, // { key, games, byChampion } of the line-up in this draft, see teamHistoryOf
      playerStats: {}, // how each player does on each champion
      builds: {}, // runes, items and spells per champion, role and enemy damage
      damage: null, // champions' magic share, to choose the build for the enemy team
      responses: null, // how the enemy team changes what is bought (itemplan.js)
      laneLeads: null, // what a won lane is worth per champion, for the jungle focus
      scout: null, // { gameId, players: { championId: summarize() } } of the enemy players, see scout.js
      gameData: null, // rune and summoner spell names and icons
      applied: null, // { gameId, championId, bucket, parts: { runes, items, spells } } what was sent to the client
      currentBuild: null, // buildFor() of the current draft, for the UI
      lastGame: null, // summary of the game that just ended: { gameId, win, durationS, draft, players }
      pickable: null, // champions you can pick in champ select (owned + free rotation)
    };
    this.current = null; // { rowId, gameId, status } - database row of the current draft
    this.lastGame = null; // to link end-of-game data to the draft
    this.savedKeys = new Set();
    this.savedEog = new Set();
    this.queue = Promise.resolve(); // serializes database writes
    this.championIds = new Set();
    this.#attachLcu();
  }

  // ---------------- State ----------------
  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }
  #emit(partial) {
    Object.assign(this.state, partial);
    this.emit('update', JSON.parse(JSON.stringify(partial)));
  }
  #enqueue(fn) {
    this.queue = this.queue.then(fn).catch((err) => this.log.error('[save]', err.message || err));
    return this.queue;
  }

  async loadUserData() {
    const me = await this.data.loadMe();
    const { patch, champions } = await this.data.loadChampions();
    const [stats, model, metaSrcHealth] = await Promise.all([
      this.data.loadStats(),
      this.data.loadModel().catch((err) => {
        this.log.error('[model]', err.message);
        return null;
      }),
      this.data.loadMetaSrcHealth?.().catch((err) => {
        this.log.error('[MetaSRC health]', err.message);
        return null;
      }) ?? null,
    ]);
    this.championIds = new Set(champions.map((c) => c.id));
    this.#emit({ me, patch, champions, stats, model, metaSrcHealth });
    this.#loadBuilds(patch);
    await this.refreshTeam();
    await this.#linkRiotAccount();
    this.#watchModel();
  }

  // Builds and rune/spell names; refreshed with the model when champ select starts
  async #loadBuilds(version) {
    const [builds, damage, responses, laneLeads, gameData] = await Promise.all([
      this.data.loadBuilds?.().catch((err) => (this.log.error('[builds]', err.message), {})) ?? {},
      this.data.loadDamage?.().catch(() => null) ?? null,
      this.data.loadResponses?.().catch(() => null) ?? null,
      this.data.loadLaneLeads?.().catch(() => null) ?? null,
      this.state.gameData ? this.state.gameData : this.data.loadGameData?.(version).catch(() => null) ?? null,
    ]);
    this.#emit({ builds: builds || {}, damage, responses, laneLeads, gameData });
  }

  // The collector uploads a new model after each training. Take it when it appears, but
  // never during champ select: scores stay the same for the whole draft. When champ
  // select starts the newest model is taken right away (atDraftStart), so everyone in the
  // lobby, who all enter at the same moment, scores the draft with the same model.
  #watchModel() {
    clearInterval(this._modelTimer);
    this._modelTimer = setInterval(() => {
      this.refreshModel().catch((err) => this.log.error('[model]', err.message));
      this.refreshMetaSrcHealth().catch((err) => this.log.error('[MetaSRC health]', err.message));
    }, MODEL_CHECK_MS);
    this._modelTimer.unref?.();
  }
  async refreshMetaSrcHealth() {
    if (!this.data.loadMetaSrcHealth) return false;
    const health = await this.data.loadMetaSrcHealth();
    this.#emit({ metaSrcHealth: health });
    return true;
  }
  async refreshModel({ atDraftStart = null } = {}) {
    // Between drafts, or at the very start of the draft with this game id
    const allowed = () => (atDraftStart === null ? !this.state.draft : this.state.draft?.gameId === atDraftStart);
    if (!allowed() || !this.data.latestModelId) return false;
    const id = await this.data.latestModelId();
    if (id === null || id === this.state.model?.snapshotId) return false;
    const model = await this.data.loadModel();
    if (!model || !allowed()) return false;
    this.#emit({ model });
    this.log.info?.('model', `updated to snapshot ${model.snapshotId}`);
    return true;
  }

  async refreshTeam() {
    const me = await this.data.loadMe();
    const { team, members, pools, playerStats } = await this.data.loadTeam(me?.team_id);
    this.#emit({ me, team, members, pools, playerStats: playerStats || {} });
    this.data.subscribeTeam?.(team?.id, () => this.#debouncedTeamRefresh(), me?.id);
  }
  #debouncedTeamRefresh() {
    clearTimeout(this._teamTimer);
    this._teamTimer = setTimeout(() => this.refreshTeam().catch((e) => this.log.error(e)), 300);
  }

  clearUserData() {
    clearInterval(this._modelTimer);
    this.data.unsubscribe?.();
    this.#emit({ me: null, team: null, members: [], pools: [] });
  }

  // ---------------- LCU ----------------
  #attachLcu() {
    this.lcu.on('status', ({ connected }) => this.#onLcuStatus(connected));
    this.lcu.on('event', (ev) => this.#onLcuEvent(ev));
  }

  async #onLcuStatus(connected) {
    if (!connected) {
      this.#emit({ lcu: { connected: false, phase: 'None', summoner: null }, draft: null });
      return;
    }
    try {
      const summoner = await this.lcu.get('/lol-summoner/v1/current-summoner');
      const phase = (await this.lcu.get('/lol-gameflow/v1/gameflow-phase')) || 'None';
      this.#emit({
        lcu: {
          connected: true,
          phase,
          summoner: summoner
            ? { puuid: summoner.puuid, riotId: summoner.gameName ? `${summoner.gameName}#${summoner.tagLine}` : summoner.displayName }
            : null,
        },
      });
      await this.#linkRiotAccount();
      this.#syncLobby(phase);
      if (phase === 'ChampSelect') {
        const session = await this.lcu.get('/lol-champ-select/v1/session');
        if (session) this.#onSession(session);
      }
    } catch (err) {
      this.log.error('[lcu]', err.message);
      this.#emit({ lcu: { ...this.state.lcu, connected: true } });
    }
  }

  async #linkRiotAccount() {
    const s = this.state.lcu.summoner;
    const me = this.state.me;
    if (!s?.puuid || !me) return;
    try {
      const updated = await this.data.linkRiotAccount(me, { puuid: s.puuid, riotId: s.riotId });
      if (updated && updated !== me) this.#emit({ me: updated });
    } catch (err) {
      this.log.error('[account link]', err.message);
    }
  }

  #onLcuEvent(ev) {
    switch (ev.uri) {
      case '/lol-gameflow/v1/gameflow-phase':
        return this.#onPhase(ev.data);
      case '/lol-lobby/v2/lobby':
        return this.#emit({ lobby: ev.eventType === 'Delete' ? null : normalizeLobby(ev.data) });
      case '/lol-champ-select/v1/session':
        // Champ select is over: the draft stays until the game ends (or a dodge, #onPhase)
        if (ev.eventType === 'Delete') return this.#emit({ pickable: null });
        return this.#onSession(ev.data);
      case '/lol-end-of-game/v1/eog-stats-block':
        return this.#onEndOfGame(ev.data);
      default:
    }
  }

  // The party is only kept before the game: read it when waiting starts, drop it after
  #syncLobby(phase) {
    if (!PRE_GAME_PHASES.has(phase) || phase === 'None') {
      if (this.state.lobby) this.#emit({ lobby: null });
      return;
    }
    this.lcu.get('/lol-lobby/v2/lobby')
      .then((raw) => this.#emit({ lobby: normalizeLobby(raw) }))
      .catch(() => this.#emit({ lobby: null }));
  }

  #onPhase(phase) {
    const prev = this.state.lcu.phase;
    this.#emit({ lcu: { ...this.state.lcu, phase } });
    this.#syncLobby(phase);
    const cur = this.current;

    if (phase === 'GameStart' || phase === 'InProgress') {
      this.#scout().catch((err) => this.log.error('[scout]', err.message));
    }
    if ((phase === 'GameStart' || phase === 'InProgress') && cur && cur.status === 'live') {
      cur.status = 'played';
      this.lastGame = { ...cur };
      this.#enqueue(() => this.data.updateDraft(cur.rowId, { status: 'played' }));
    }

    if (prev === 'ChampSelect' && PRE_GAME_PHASES.has(phase)) {
      // Champ select ended without a game: dodge
      if (cur && cur.status === 'live') {
        cur.status = 'dodged';
        this.#enqueue(() => this.data.updateDraft(cur.rowId, { status: 'dodged', ended_at: new Date().toISOString() }));
      }
      this.current = null;
      this.savedKeys.clear();
      this.#emit({ draft: null, pickable: null });
    }

    if (AFTER_GAME_PHASES.has(phase) && this.state.draft) {
      this.lastDraft = this.state.draft; // for the summary when the end-of-game data arrives
      this.#emit({ draft: null });
    }

    if (phase === 'EndOfGame') {
      // Ask for end-of-game data too, in case the event was missed
      this.lcu
        .get('/lol-end-of-game/v1/eog-stats-block')
        .then((block) => block && this.#onEndOfGame(block))
        .catch(() => {});
    }
  }

  // The ten players, for the game plan and their own page: read once the game has started, one
  // request after the other (the client times out on several at once), shown as they come in.
  // Everyone's rank and mastery first (at once), then their last games, the enemy's before ours.
  async #scout() {
    const gameId = this.state.draft?.gameId;
    if (!gameId || this.scouting === gameId) return;
    this.scouting = gameId;
    const here = () => this.state.draft?.gameId === gameId;
    let queue = 'solo';
    let found = [];
    for (let i = 0; i < SCOUT_TRIES && here(); i += 1) {
      const session = await this.lcu.get('/lol-gameflow/v1/session').catch(() => null);
      found = playersOf(session, this.state.lcu.summoner?.puuid);
      queue = session?.gameData?.queue?.id === 440 ? 'flex' : 'solo';
      if (found.length) break;
      await new Promise((r) => setTimeout(r, SCOUT_RETRY_MS).unref?.());
    }
    const ask = (path, ms = SCOUT_TIMEOUT_MS) => this.lcu.get(path, ms).catch(() => null);
    const raw = new Map(found.map(({ puuid: _, ...p }) => [p.championId, { ...p, history: null, mastery: null, ranked: null }]));
    const players = {};
    const show = (championId) => {
      players[championId] = summarize(raw.get(championId));
      if (here()) this.#emit({ scout: { gameId, queue, players: { ...players } } });
    };
    for (const { puuid, championId } of found) {
      if (!here()) return;
      Object.assign(raw.get(championId), { mastery: await ask(masteryPath(puuid)), ranked: await ask(rankedPath(puuid)) });
      show(championId);
    }
    const history = (puuid) => ask(historyPath(puuid), SCOUT_HISTORY_TIMEOUT_MS);
    for (const { puuid, championId } of found) {
      if (!here()) return;
      const answer = (await history(puuid)) || (await history(puuid));
      raw.get(championId).history = answer?.games?.games || [];
      show(championId);
    }
    this.log.info?.('scout', `${found.length} players, ${Object.values(players).filter((p) => p.games).length} with games`);
  }

  // Bans lean on what this exact five struggled against: read their games together
  // once per line-up (all five on our side must be team members)
  async #loadTeamHistory(draft) {
    const me = this.state.me;
    const byPuuid = new Map(this.state.members.filter((m) => m.puuid).map((m) => [m.puuid, m.id]));
    const ids = draft.ally.map((p) => (p.isLocal ? me?.id : byPuuid.get(p.puuid))).filter(Boolean);
    const key = ids.length === 5 && new Set(ids).size === 5 ? [...ids].sort().join(',') : null;
    if (key === (this.state.teamHistory?.key ?? null)) return;
    if (!key || !this.data.listLineupGames) return this.#emit({ teamHistory: null });
    try {
      const games = await this.data.listLineupGames(me.id, key);
      this.#emit({ teamHistory: { key, ...teamHistoryOf(games) } });
    } catch (err) {
      this.log.error('[team history]', err.message);
    }
  }

  #onSession(raw) {
    const draft = normalizeSession(raw);
    const isNew = !this.state.draft || this.state.draft.gameId !== draft.gameId;
    this.#emit(isNew ? { draft, pickable: null } : { draft });
    if (isNew) {
      this.#loadPickable(draft.gameId);
      this.refreshModel({ atDraftStart: draft.gameId }).catch((err) => this.log.error('[model]', err.message));
      this.#loadBuilds(this.state.patch);
      this.#loadTeamHistory(draft);
      if (this.state.lastGame) this.#emit({ lastGame: null });
      if (this.state.scout) this.#emit({ scout: null });
      const mine = (raw.actions || []).flat().filter((a) => a.actorCellId === draft.localCellId);
      this.log.info?.('champ select', JSON.stringify({
        gameId: draft.gameId, localCellId: draft.localCellId, myPickActionId: draft.myPickActionId,
        position: draft.ally.find((p) => p.isLocal)?.position || '',
        myActions: mine.map((a) => ({ id: a.id, type: a.type, inProgress: a.isInProgress, completed: a.completed })),
      }));
    }
    this.#enqueue(() => this.#persistDraft(draft));
    this.#emit({ currentBuild: this.buildFor(draft) });
    this.#autoApply(draft);
  }

  // ---------- Runes, items, spells ----------
  // The build for our champion. Runes and spells: the ones made against this enemy team's kind
  // of damage when there are any, else the general ones. Items: the champion's usual order,
  // changed by this enemy team (itemplan.js). Needs every pick locked.
  // Returns { build, bucket, championId, role, steps, situational } or null; steps are the
  // items to buy in order, situational the answers to this team that are not among them.
  buildFor(draft = this.state.draft) {
    if (!draft) return null;
    const me = draft.ally.find((p) => p.isLocal);
    const enemies = draft.enemy.filter((p) => p.locked && p.championId).map((p) => p.championId);
    if (!me?.locked || !me.championId || enemies.length < 5) return null;
    const role = me.position || this.state.model && Engine.guessRoles?.({
      model: this.state.model,
      players: draft.ally.map((p) => ({ championId: p.championId, position: p.position })),
    })?.roles[draft.ally.indexOf(me)];
    if (!role) return null;
    let bucket = 'any';
    const dmg = this.state.damage;
    if (dmg) {
      const share = enemies.reduce((a, c) => a + (dmg.magic[c] ?? 0.5), 0) / enemies.length;
      bucket = share >= dmg.thresholds[1] ? 'ap' : share <= dmg.thresholds[0] ? 'ad' : 'mixed';
    }
    const b = this.state.builds;
    const general = b[`${me.championId}:${role}:any`];
    const selected = b[`${me.championId}:${role}:${bucket}`] || general;
    if (!selected) return null;
    const usual = (general || selected).items;
    const plan = planItems(usual, enemies, this.state.responses);
    const items = plan ? usual : {
      ...selected.items,
      boots: selected.items.boots || general?.items?.boots,
      path: selected.items.path?.length ? selected.items.path : general?.items?.path,
    };
    const start = selected.items.start?.length ? selected.items.start : general?.items?.start;
    const build = { ...selected, items: { ...items, start } };
    return {
      build, bucket: build.bucket, championId: me.championId, role,
      steps: plan?.steps || pathSteps(build.items), situational: plan?.situational || [],
    };
  }

  setSettings(settings) {
    Object.assign(this.settings, settings);
  }

  // Once per game, as soon as all ten picks are locked: send the parts of the build the
  // options ask for to the client (the others wait for the Apply buttons)
  #autoApply(draft) {
    if (!draft.gameId || this.state.applied?.gameId === draft.gameId) return;
    const parts = [['autoRunes', 'runes'], ['autoSpells', 'spells'], ['autoItems', 'items']]
      .filter(([key]) => this.settings[key]).map(([, part]) => part);
    if (!parts.length || !this.buildFor(draft)) return;
    this.state.applied = { gameId: draft.gameId };
    this.applyBuild(parts).catch((err) => this.log.error('[build]', err.message));
  }

  /** Sends parts of the build (runes, items, spells) to the client; returns what was applied */
  async applyBuild(parts = ['runes', 'items', 'spells']) {
    const pick = this.buildFor();
    if (!pick) throw new Error('The build is ready once every champion is locked in');
    const done = { ...(this.state.applied?.gameId === this.state.draft.gameId ? this.state.applied.parts : {}) };
    for (const part of parts) {
      try {
        if (part === 'runes') await this.#applyRunes(pick);
        if (part === 'items') await this.#applyItems(pick);
        if (part === 'spells') await this.#applySpells(pick);
        done[part] = true;
      } catch (err) {
        done[part] = false;
        this.log.error(`[build ${part}]`, err.message);
      }
    }
    this.#emit({ applied: { gameId: this.state.draft.gameId, championId: pick.championId, bucket: pick.bucket, parts: done } });
    return done;
  }

  // A rune page named Itachio: updated if it exists, else created; with no free page the
  // current editable page is replaced
  async #applyRunes({ build, championId }) {
    const r = build.runes;
    const name = `Itachio ${this.state.champions.find((c) => c.id === championId)?.name || ''}`.trim();
    const body = { name, primaryStyleId: r.primary, subStyleId: r.sub, selectedPerkIds: r.perks, current: true };
    const pages = (await this.lcu.get('/lol-perks/v1/pages')) || [];
    const editable = pages.filter((p) => p.isEditable);
    const ours = editable.find((p) => String(p.name).startsWith('Itachio'));
    if (ours) {
      await this.lcu.request('PUT', `/lol-perks/v1/pages/${ours.id}`, { ...ours, ...body });
      await this.lcu.request('PUT', '/lol-perks/v1/currentpage', ours.id);
      return;
    }
    const owned = (await this.lcu.get('/lol-perks/v1/inventory'))?.ownedPageCount ?? editable.length;
    if (editable.length < owned) {
      await this.lcu.request('POST', '/lol-perks/v1/pages', body);
      return;
    }
    const target = editable.find((p) => p.current) || editable[0];
    if (!target) throw new Error('No editable rune page');
    await this.lcu.request('PUT', `/lol-perks/v1/pages/${target.id}`, { ...target, ...body });
    await this.lcu.request('PUT', '/lol-perks/v1/currentpage', target.id);
  }

  // An item set for the champion, shown in the in-game shop: replaces our earlier one
  async #applyItems({ build, championId, steps, situational }) {
    const summoner = await this.lcu.get('/lol-summoner/v1/current-summoner');
    if (!summoner?.summonerId) throw new Error('No summoner');
    const path = `/lol-item-sets/v1/item-sets/${summoner.summonerId}/sets`;
    const current = (await this.lcu.get(path)) || { itemSets: [] };
    const items = (ids) => ids.filter(Boolean).map((id) => ({ id: String(id), count: 1 }));
    const nameOf = (id) => this.state.gameData?.items?.[id] || 'Item';
    const against = (reasons) => (reasons.length ? `vs ${reasons.map((r) => r.text).join(', ')}` : '');
    const shown = new Set([...steps, ...situational].map((x) => x.id));
    // In buying order: what is bought towards each item, then the item
    const blocks = [
      { type: 'Starting Items', items: items(build.items.start || []) },
      ...steps.map((s, i) => ({ type: [`${i + 1}. ${nameOf(s.id)}`, against(s.reasons)].filter(Boolean).join(' · '), items: items([...s.parts, s.id]) })),
      ...situational.map((s) => ({ type: `Situational ${against(s.reasons)}${s.insteadOf ? ` · instead of ${nameOf(s.insteadOf)}` : ''}`, items: items([s.id]) })),
      { type: 'Also built', items: items((build.items.more || []).filter((id) => !shown.has(id))) },
    ].filter((b) => b.items.length);
    const set = {
      title: `Itachio ${this.state.champions.find((c) => c.id === championId)?.name || ''}`.trim(),
      type: 'custom', map: 'any', mode: 'any', sortrank: 0, startedFrom: 'blank',
      associatedChampions: [championId], associatedMaps: [11], blocks, preferredItemSlots: [],
      uid: `itachio-${championId}`,
    };
    const others = (current.itemSets || []).filter((x) => x.uid !== set.uid);
    await this.lcu.request('PUT', path, { ...current, itemSets: [...others, set], timestamp: Date.now() });
  }

  // Summoner spells: Flash stays on the key the player already has it on
  async #applySpells({ build }) {
    const session = await this.lcu.get('/lol-champ-select/v1/session');
    const me = session?.myTeam?.find((p) => p.cellId === session.localPlayerCellId);
    let [a, b] = build.spells;
    const flash = 4;
    if (me && (a === flash || b === flash)) {
      const other = a === flash ? b : a;
      [a, b] = me.spell2Id === flash ? [other, flash] : [flash, other];
    }
    await this.lcu.request('PATCH', '/lol-champ-select/v1/session/my-selection', { spell1Id: a, spell2Id: b });
  }

  // Sets a hover (or pick intent before our turn) in the client, for our pick or our
  // ban. Locking stays in the client.
  async hoverChampion(championId, kind = 'pick') {
    const actionId = kind === 'ban' ? this.state.draft?.myBanActionId : this.state.draft?.myPickActionId;
    if (!actionId) throw new Error(kind === 'ban' ? 'No ban to set right now' : 'No pick to set right now');
    await this.lcu.request('PATCH', `/lol-champ-select/v1/session/actions/${actionId}`, { championId });
  }

  // Pick order swaps with a teammate (ids from session.pickOrderSwaps). The UI decides
  // which swap Itachio's pick order asks for; the teammate's client answers it.
  async pickOrderSwap(swapId, action) {
    if (!SWAP_ACTIONS.has(action)) throw new Error(`Unknown swap action: ${action}`);
    const id = Number(swapId);
    if (!this.state.draft?.pickOrderSwaps?.some((s) => s.id === id)) throw new Error('No such pick order swap');
    await this.lcu.request('POST', `/lol-champ-select/v1/session/pick-order-swaps/${id}/${action}`);
  }

  // Pickable champions do not change during champ select; fetched once per session.
  // Banned/picked ones are included too; the recommendation engine filters them.
  #loadPickable(gameId) {
    this.lcu
      .get('/lol-champ-select/v1/pickable-champion-ids')
      .then((ids) => {
        if (Array.isArray(ids) && ids.length && this.state.draft?.gameId === gameId) this.#emit({ pickable: ids });
      })
      .catch((err) => this.log.error('[pickable champions]', err.message));
  }

  async #persistDraft(draft) {
    const { me } = this.state;
    if (!me?.team_id) return;

    if (!this.current || (draft.gameId && this.current.gameId !== draft.gameId)) {
      const { queueId, platform } = await this.#gameInfo();
      const row = await this.data.ensureDraft({
        teamId: me.team_id,
        playerId: me.id,
        gameId: draft.gameId,
        ourSide: draft.ourSide,
        patch: this.state.patch,
        queueId,
        platform,
      });
      this.current = { rowId: row.id, gameId: draft.gameId, status: row.status || 'live' };
      this.savedKeys.clear();
    }

    const byPuuid = new Map(this.state.members.filter((m) => m.puuid).map((m) => [m.puuid, m.id]));
    const cellInfo = new Map();
    for (const p of draft.ally) cellInfo.set(p.cellId, { position: p.position, playerId: byPuuid.get(p.puuid) || null });
    for (const p of draft.enemy) cellInfo.set(p.cellId, { position: p.position, playerId: null });

    const rows = [];
    draft.completed.forEach((a, i) => {
      const key = `${a.side}:${a.kind}:${a.seq}`;
      if (this.savedKeys.has(key) || !this.championIds.has(a.championId)) return;
      const info = cellInfo.get(a.actorCellId) || {};
      rows.push({
        draft_id: this.current.rowId,
        side: a.side,
        kind: a.kind,
        seq: a.seq,
        champion_id: a.championId,
        role: a.kind === 'pick' ? info.position || null : null,
        player_id: a.kind === 'pick' ? info.playerId || null : null,
        score: a.kind === 'pick' && a.side === 'ally' && info.playerId ? this.#pickScore(draft, i, cellInfo) : null,
      });
    });
    if (!rows.length) return;
    await this.data.addDraftActions(rows);
    for (const r of rows) this.savedKeys.add(`${r.side}:${r.kind}:${r.seq}`);
  }

  // Queue (440 is Flex) and server ("TR1") of the game in champ select, from the client.
  // The collector needs both to read the team's own games from Riot.
  async #gameInfo() {
    const [session, platform] = await Promise.all([
      this.lcu.get('/lol-gameflow/v1/session').catch(() => null),
      this.lcu.get('/lol-platform-config/v1/namespaces/LoginDataPacket/platformId').catch(() => null),
    ]);
    return { queueId: session?.gameData?.queue?.id ?? null, platform: typeof platform === 'string' ? platform : null };
  }

  // Score of a pick at the moment it was locked: against the picks locked before it
  #pickScore(draft, index, cellInfo) {
    const a = draft.completed[index];
    const before = draft.completed.slice(0, index).filter((x) => x.kind === 'pick');
    const asPick = (x) => ({ championId: x.championId, position: (cellInfo.get(x.actorCellId) || {}).position || '' });
    try {
      const ev = Engine.evaluate({
        stats: this.state.stats,
        model: this.state.model,
        championId: a.championId,
        role: (cellInfo.get(a.actorCellId) || {}).position || '',
        allies: before.filter((x) => x.side === a.side).map(asPick),
        enemies: before.filter((x) => x.side !== a.side).map(asPick),
        personal: Engine.personalFor(this.state.playerStats, (cellInfo.get(a.actorCellId) || {}).playerId, draft.ally.map((p) => cellInfo.get(p.cellId)?.playerId)),
      });
      return ev ? ev.score : null;
    } catch (err) {
      this.log.error('[pick score]', err.message);
      return null;
    }
  }

  #onEndOfGame(block) {
    const res = parseEndOfGame(block);
    if (!res || this.savedEog.has(res.gameId)) return;
    const draft = this.lastDraft?.gameId === res.gameId ? this.lastDraft : null;
    this.#emit({ lastGame: { gameId: res.gameId, win: res.win, durationS: res.durationS, draft, players: parsePlayers(block) } });
    this.savedEog.add(res.gameId);
    this.#enqueue(async () => {
      const { me } = this.state;
      if (!me?.team_id) return;
      let draftId = null;
      for (const g of [this.lastGame, this.current]) if (g && g.gameId === res.gameId) draftId = g.rowId;
      if (!draftId) draftId = (await this.data.findDraftByGame(me.team_id, res.gameId))?.id || null;

      await this.data.saveMatchResult({
        team_id: me.team_id,
        draft_id: draftId,
        game_id: res.gameId,
        player_id: me.id,
        champion_id: this.championIds.has(res.championId) ? res.championId : null,
        win: res.win,
        kills: res.kills,
        deaths: res.deaths,
        assists: res.assists,
        cs: res.cs,
        gold: res.gold,
        damage: res.damage,
        vision: res.vision,
        duration_s: res.durationS,
        raw: res.raw,
      });
      if (draftId) {
        await this.data.updateDraft(draftId, {
          status: 'finished',
          result: res.win === null ? null : res.win ? 'win' : 'loss',
          ended_at: new Date().toISOString(),
        });
      }
      this.current = null;
      this.savedKeys.clear();
      this.emit('saved', { type: 'match', gameId: res.gameId });
    });
  }
}

module.exports = { AppCore, teamHistoryOf };
