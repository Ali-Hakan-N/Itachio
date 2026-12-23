// Electron entry point: opens the window, sets up the core, bridges IPC to the UI.

const path = require('node:path');
const fs = require('node:fs');
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { LcuConnector } = require('./lcu');
const { DataStore } = require('./data');
const { AppCore } = require('./core');
const { setupUpdater } = require('./updater');
const { createSettings } = require('./settings');

let win = null;
let core = null;
let data = null;
let configError = null;
const AUTH_REDIRECT_URL = 'itachio://auth/callback';
let pendingAuthUrl = process.argv.find((arg) => arg.startsWith('itachio://')) || null;
let passwordRecoveryPending = false;
let passwordRecoveryError = null;

function isAuthCallbackUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'itachio:' && url.hostname === 'auth' && url.pathname === '/callback';
  } catch {
    return false;
  }
}

async function receiveAuthUrl(value) {
  if (!isAuthCallbackUrl(value)) return;
  if (!data) {
    pendingAuthUrl = value;
    return;
  }
  try {
    await data.completePasswordRecovery(value);
    passwordRecoveryPending = true;
    passwordRecoveryError = null;
    send('auth:recovery', { ok: true });
  } catch (err) {
    passwordRecoveryError = err.message || String(err);
    send('auth:recovery', { ok: false, error: passwordRecoveryError });
  }
  bringToFront();
}

const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else {
  if (process.defaultApp && process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('itachio', process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient('itachio');
  }
  app.on('second-instance', (_event, commandLine) => {
    const authUrl = commandLine.find((arg) => arg.startsWith('itachio://'));
    if (authUrl) void receiveAuthUrl(authUrl);
    bringToFront();
  });
  app.on('open-url', (event, authUrl) => {
    event.preventDefault();
    void receiveAuthUrl(authUrl);
  });
}

// Errors go to the console and to a log file in the app's data folder
const logFile = () => path.join(app.getPath('userData'), 'itachio.log');
const writeLog = (level, args) => {
  const line = `${new Date().toISOString()} ${level} ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}
`;
  try {
    fs.appendFileSync(logFile(), line);
  } catch {
    /* logging must never break the app */
  }
};
const fileLog = {
  error: (...args) => {
    console.error(...args);
    writeLog('ERROR', args);
  },
  info: (...args) => writeLog('INFO', args),
};

// Options, kept on this computer: { autoRunes, autoSpells, autoItems, autoSwap, openAtLogin } (settings.js).
// Spells used to come with autoRunes; until autoSpells is saved it follows autoRunes.
const settings = createSettings(path.join(app.getPath('userData'), 'settings.json'));
const loadSettings = settings.load;
function settingsView(saved) {
  return {
    autoRunes: !!saved.autoRunes,
    autoSpells: !!(saved.autoSpells ?? saved.autoRunes),
    autoItems: !!saved.autoItems,
    autoSwap: saved.autoSwap ?? true,
    openAtLogin: saved.openAtLogin ?? app.getLoginItemSettings().openAtLogin,
  };
}
// Only an installed app registers itself; a development run would register Electron itself
function applyLoginItem(open) {
  if (!app.isPackaged) return;
  try {
    app.setLoginItemSettings({ openAtLogin: !!open });
  } catch (err) {
    fileLog.error('setLoginItemSettings', err.message);
  }
}

function loadConfig() {
  const candidates = [
    path.join(app.getAppPath(), 'config.json'),
    path.join(path.dirname(process.execPath), 'config.json'), // config placed next to the exe
  ];
  for (const file of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!cfg.supabaseUrl || !cfg.supabaseKey || cfg.supabaseUrl.includes('YOUR-PROJECT')) {
        throw new Error('supabaseUrl and supabaseKey must be filled in config.json');
      }
      return cfg;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        configError = err.message;
        return null;
      }
    }
  }
  configError = 'config.json not found. Copy config.example.json and fill it in.';
  return null;
}

// Champ select started: bring the app in front of the League client. Windows only lets a
// window take the foreground in some cases, so it is set always-on-top for a moment.
function bringToFront() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.setAlwaysOnTop(true);
  win.focus();
  win.moveTop();
  setTimeout(() => !win.isDestroyed() && win.setAlwaysOnTop(false), 400);
}

// After a hover from the app: hand the focus back to the League client, to lock in there.
// The client is asked to show itself, and the app gives up the focus (on Windows it goes
// to the window behind, which is the client after bringToFront).
function focusClient(lcu) {
  lcu.request('POST', '/riotclient/ux-show').catch(() => {});
  if (win && !win.isDestroyed()) win.blur();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#0d1117',
    title: 'Itachio',
    icon: path.join(__dirname, '..', 'renderer', 'logo.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Open external links in the browser, not inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Every IPC call returns { ok, data } or { ok:false, error }
function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => {
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
}

function requireTeamMember() {
  const me = core.state.me;
  if (!me) throw new Error('Create your profile first');
  return me;
}

app.whenReady().then(async () => {
  if (!hasInstanceLock) return;
  const config = loadConfig();
  const savedSettings = loadSettings();
  if ('openAtLogin' in savedSettings) applyLoginItem(savedSettings.openAtLogin);
  createWindow();

  const updater = setupUpdater({
    log: fileLog,
    send: (state) => send('update', state),
  });
  handle('update:get', () => updater.state());
  handle('update:install', () => updater.install());

  handle('app:init', async () => {
    if (!config) return { configError, version: app.getVersion() };
    if (pendingAuthUrl) {
      const authUrl = pendingAuthUrl;
      pendingAuthUrl = null;
      await receiveAuthUrl(authUrl);
    }
    const user = await data.getUser();
    return {
      configError: null,
      version: app.getVersion(),
      user: user ? { email: user.email } : null,
      passwordRecovery: passwordRecoveryPending,
      passwordRecoveryError,
    };
  });

  if (config) {
    data = new DataStore({
      url: config.supabaseUrl,
      key: config.supabaseKey,
      storageFile: path.join(app.getPath('userData'), 'session.json'),
    });
    const lcu = new LcuConnector({ installPath: config.leagueInstallPath });
    core = new AppCore({ lcu, data, log: fileLog, settings: settingsView(loadSettings()) });
    // The app comes to the front when champ select starts and whenever our ban or pick
    // turn starts; a hover from the app hands the focus back to the client (focusClient)
    let inChampSelect = false;
    let ourTurn = null;
    core.on('update', (partial) => {
      send('state', partial);
      if (!('draft' in partial)) return;
      const d = partial.draft;
      const turn = d && d.isOurTurn && d.turn ? `${d.turn.kind}:${d.turn.kind === 'ban' ? d.myBanActionId : d.myPickActionId}` : null;
      if ((d && !inChampSelect) || (turn && turn !== ourTurn)) bringToFront();
      inChampSelect = !!d;
      ourTurn = turn;
    });
    core.on('saved', (info) => send('saved', info));
    lcu.start();
  }

  handle('settings:get', () => settingsView(loadSettings()));
  handle('settings:set', (changes) => {
    const saved = settings.save(changes || {});
    if (changes && 'openAtLogin' in changes) applyLoginItem(changes.openAtLogin);
    core?.setSettings(saved);
    return settingsView(saved);
  });

  handle('state:get', () => core.snapshot());
  handle('data:load', async () => {
    await core.loadUserData();
    return core.snapshot();
  });

  handle('auth:signIn', ({ email, password }) => data.signIn(email, password));
  handle('auth:signUp', ({ email, password }) => data.signUp(email, password));
  handle('auth:requestPasswordReset', ({ email }) => data.requestPasswordReset(email, AUTH_REDIRECT_URL));
  handle('auth:updatePassword', async ({ password }) => {
    await data.updatePassword(password);
    passwordRecoveryPending = false;
    passwordRecoveryError = null;
  });
  handle('auth:signOut', async () => {
    await data.signOut();
    core.clearUserData();
  });

  handle('profile:save', async (p) => {
    await data.saveProfile(p);
    await core.loadUserData();
    return core.snapshot();
  });
  handle('team:create', async (name) => {
    await data.createTeam(name);
    await core.refreshTeam();
    return core.snapshot();
  });
  handle('team:join', async (code) => {
    await data.joinTeam(code);
    await core.refreshTeam();
    return core.snapshot();
  });
  handle('team:kick', async (playerId) => {
    await data.kickMember(playerId);
    await core.refreshTeam();
    return core.snapshot();
  });
  handle('build:apply', async (parts) => core.applyBuild(parts));
  handle('profile:roles', async (roles) => {
    await data.saveRoles(requireTeamMember(), roles);
    // The window already shows the new roles: the team reload need not hold up the answer
    core.refreshTeam().catch((e) => fileLog.error?.(e));
  });
  handle('team:leave', async () => {
    await data.leaveTeam();
    await core.refreshTeam();
    return core.snapshot();
  });

  handle('pool:upsert', async (entry) => {
    const me = requireTeamMember();
    await data.upsertPool(me.id, entry);
    await core.refreshTeam();
  });
  handle('pool:remove', async (entry) => {
    const me = requireTeamMember();
    await data.removePool(me.id, entry);
    await core.refreshTeam();
  });

  handle('draft:hover', async (championId, kind) => {
    const what = kind === 'ban' ? 'ban' : 'pick';
    try {
      await core.hoverChampion(Number(championId), what);
      fileLog.info('hover', what, championId, 'ok');
      focusClient(core.lcu);
    } catch (err) {
      fileLog.error('hover', what, championId, err);
      throw err;
    }
  });

  // Pick order swap with a teammate: request, accept, decline or cancel (the UI decides when)
  handle('draft:swap', async (swapId, action) => {
    try {
      await core.pickOrderSwap(swapId, action);
      fileLog.info('pick order swap', action, swapId, 'ok');
    } catch (err) {
      fileLog.error('pick order swap', action, swapId, err);
      throw err;
    }
  });

  // A team member's ranked games (default: mine)
  handle('history:list', async (playerId, offset = 0, count = 11) => {
    const me = core.state.me;
    const player = core.state.members.find((m) => m.id === playerId) || me;
    return player ? data.listHistory(player, Math.max(0, Number(offset) || 0), Math.min(51, Math.max(1, Number(count) || 11))) : [];
  });
  handle('history:clear', async () => {
    await data.clearHistory(requireTeamMember());
    await core.refreshTeam();
    return core.snapshot();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
