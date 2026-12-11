'use strict';
// Trafic LAT : les avions Les Ailes Tricolores et les vols des autres compagnies (horaires réels)
// dans Microsoft Flight Simulator 2024, joués par l'IA du simulateur avec les modèles FSLTL.
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const geo = require('./geo');
const schedule = require('./schedule');
const fsltl = require('./fsltl');
const plan = require('./plan');
const { Sim } = require('./sim');
const { Engine } = require('./engine');
const { OpenSky } = require('./opensky');
const { Company } = require('./company');
const AIRLINES = require('./data/compagnies.json');

const dataDir = () => app.getPath('userData');
const DEFAULTS = {
  radiusNm: 80, maxAi: 15, density: 70, others: true, skipBooked: true, stuckMin: 10,
  community: '', openskyId: '', openskySecret: '', extraAirports: '', running: true,
  latTitles: { A320: '', B77W: '' }
};
let settings = Object.assign({}, DEFAULTS);
const settingsFile = () => path.join(dataDir(), 'reglages.json');
function loadSettings() {
  try { settings = Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))); } catch (e) { settings = Object.assign({}, DEFAULTS); }
  settings.latTitles = Object.assign({ A320: '', B77W: '' }, settings.latTitles || {});
}
function saveSettings() { fs.mkdirSync(dataDir(), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); }

let win = null;
let sim, engine, opensky, company;
let models = new fsltl.Models([]);
let fsltlInfo = { found: false, files: [] };
let program = { list: schedule.BUNDLED.flights, source: 'intégré', at: 0 };
let others = new Map();      // aéroport → vols du jour
let othersErr = '';
let lastView = [];
let logLines = [];
const log = (s) => { logLines.push(new Date().toISOString().slice(11, 19) + ' ' + s); if (logLines.length > 200) logLines.shift(); };

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function loadModels() {
  if (!settings.community) settings.community = fsltl.guessCommunity();
  const r = settings.community ? fsltl.loadFromCommunity(settings.community) : { found: false, files: [], models: new fsltl.Models([]) };
  models = r.models; fsltlInfo = { found: r.found, files: r.files };
  if (engine) engine.models = models;
  log(r.found ? 'FSLTL trouvé : ' + models.count.liveries + ' livrées' : 'FSLTL introuvable dans le dossier Community');
}

async function refreshProgram() {
  const r = await company.program();
  if (r.ok) program = { list: r.list, source: 'serveur', at: Date.now() };
  else program = Object.assign({}, program, { at: Date.now(), error: r.error });
}

// aéroports dont on charge les horaires réels : les 3 grands aéroports les plus proches + ceux choisis par le pilote
function airportsToFill(user) {
  const extra = String(settings.extraAirports || '').toUpperCase().split(/[\s,;]+/).filter((s) => /^[A-Z0-9]{4}$/.test(s));
  const near = Object.entries(schedule.BUNDLED.airports)
    .map(([icao, a]) => ({ icao, d: geo.nm(user, a) })).filter((x) => x.d <= Math.max(settings.radiusNm, 40))
    .sort((a, b) => a.d - b.d).slice(0, 3).map((x) => x.icao);
  return [...new Set(near.concat(extra))].slice(0, 6);
}

const loading = new Set();
function loadOthers(user, simNow) {
  if (!settings.others) return;
  const day = new Date(schedule.dayStart(simNow)).toISOString().slice(0, 10);
  for (const icao of airportsToFill(user)) {
    const key = icao + '-' + day;
    if (others.has(key) || loading.has(key)) continue;
    loading.add(key);
    opensky.airportDay(icao, simNow).then((list) => { others.set(key, list); othersErr = ''; log(icao + ' : ' + list.length + ' vols réels chargés'); })
      .catch((e) => { othersErr = String(e.message || e); log('OpenSky ' + icao + ' : ' + othersErr); setTimeout(() => loading.delete(key), 15 * 60000); })
      .finally(() => { if (others.has(key)) loading.delete(key); });
  }
}

// types d'avions inconnus : on les demande à OpenSky, quelques-uns à la fois, pour les vols proches dans le temps
let typing = false;
async function fillTypes(simNow) {
  if (typing) return;
  typing = true;
  try {
    const soon = [...others.values()].flat().filter((f) => !f.type && f.icao24 && f.dep - simNow < 2 * 3600000 && f.arr > simNow).slice(0, 6);
    for (const f of soon) { const t = await opensky.aircraftType(f.icao24); f.type = t || models.usualType(f.airline) || 'A320'; }
  } finally { typing = false; }
}

function allFlights(simNow) {
  const lat = schedule.latFlights(program.list, simNow);
  const day = new Date(schedule.dayStart(simNow)).toISOString().slice(0, 10);
  const rest = [];
  const seen = new Set(lat.map((f) => f.callsign));
  for (const [k, list] of others) {
    if (!k.endsWith(day)) continue;
    for (const f of list) if (!seen.has(f.id)) { seen.add(f.id); rest.push(Object.assign(f, { airlineName: (AIRLINES[f.airline] || f.airline) })); }
  }
  return lat.concat(rest);
}

let ticking = false;
async function loop() {
  if (ticking) return;
  ticking = true;
  try {
    const u = sim.user;
    if (Date.now() - program.at > 10 * 60000) await refreshProgram();
    if (!sim.connected || !u) {
      // simulateur pas encore là : on montre quand même le programme, à l'heure du PC
      engine.setFlights(allFlights(Date.now()));
      lastView = engine.view(Date.now(), null);
      send('state', state());
      return;
    }
    loadOthers(u, u.simTime);
    fillTypes(u.simTime).catch(() => {});
    engine.setFlights(allFlights(u.simTime));
    engine.setBooked(company.flying);
    if (settings.running) lastView = await engine.tick(u.simTime, u, Date.now());
    else lastView = engine.view(u.simTime, u);
    send('state', state());
  } catch (e) { log('erreur : ' + (e.message || e)); }
  finally { ticking = false; }
}

function state() {
  const u = sim && sim.user;
  const flights = lastView;
  const ai = flights.filter((f) => f.kind === 'ai');
  return {
    version: app.getVersion(),
    sim: { connected: !!(sim && sim.connected), user: u ? { lat: u.lat, lon: u.lon, alt: u.alt, simTime: u.simTime } : null },
    running: settings.running,
    program: { source: program.source, at: program.at, error: program.error || '' },
    others: { enabled: settings.others, configured: opensky && opensky.configured, error: othersErr, airports: u ? airportsToFill(u) : [] },
    fsltl: { found: fsltlInfo.found, files: fsltlInfo.files.length, count: models.count },
    counts: { lat: ai.filter((f) => f.lat).length, others: ai.filter((f) => !f.lat).length, booked: flights.filter((f) => f.kind === 'booked').length },
    flights, settings: Object.assign({}, settings, { openskySecret: settings.openskySecret ? '••••••••' : '' }), log: logLines.slice(-40)
  };
}

function modelTable() {
  const rows = new Map();
  for (const f of lastView) {
    const k = (f.lat ? 'LAT' : f.airline) + '|' + (f.type || '?');
    if (rows.has(k)) continue;
    const m = engine.titleFor(f);
    rows.set(k, { airline: f.lat ? 'Les Ailes Tricolores' : (AIRLINES[f.airline] || f.airline), type: f.type || '?', title: m ? m.title : '', livery: !!(m && m.livery), exact: !!(m && m.exact), lat: f.lat });
  }
  return [...rows.values()].sort((a, b) => (b.lat - a.lat) || a.airline.localeCompare(b.airline));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 900, minHeight: 600, title: 'Trafic LAT', backgroundColor: '#EEF1F6',
    icon: path.join(__dirname, '..', 'build-res', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
}

app.whenReady().then(async () => {
  loadSettings();
  opensky = new OpenSky(dataDir());
  opensky.setCredentials(settings.openskyId, settings.openskySecret);
  company = new Company(dataDir());
  sim = new Sim();
  loadModels();
  saveSettings();
  const airports = {};
  for (const [icao, a] of Object.entries(schedule.BUNDLED.airports)) airports[icao] = { icao, name: a.name, lat: a.lat, lon: a.lon, alt: 0 };
  engine = new Engine({
    sim, models, settings, airports, log,
    plans: (f, A, B) => plan.write(path.join(dataDir(), 'plans'), f.callsign, A, B)
  });

  ipcMain.handle('state', () => state());
  ipcMain.handle('models', () => ({ fsltl: { found: fsltlInfo.found, files: fsltlInfo.files, count: models.count, community: settings.community }, rows: modelTable() }));
  ipcMain.handle('rescan', () => { loadModels(); saveSettings(); return { found: fsltlInfo.found, count: models.count }; });
  ipcMain.handle('browse', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Dossier Community de MSFS 2024', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    settings.community = r.filePaths[0]; loadModels(); saveSettings();
    return settings.community;
  });
  ipcMain.handle('save', (_e, s) => {
    const n = s || {};
    const num = (v, lo, hi, d) => { const x = +v; return Number.isFinite(x) ? Math.min(hi, Math.max(lo, Math.round(x))) : d; };
    settings.radiusNm = num(n.radiusNm, 10, 150, settings.radiusNm);
    settings.maxAi = num(n.maxAi, 1, 60, settings.maxAi);
    settings.density = num(n.density, 0, 100, settings.density);
    settings.stuckMin = num(n.stuckMin, 3, 60, settings.stuckMin);
    if ('others' in n) settings.others = !!n.others;
    if ('skipBooked' in n) settings.skipBooked = !!n.skipBooked;
    if (typeof n.extraAirports === 'string') settings.extraAirports = n.extraAirports.slice(0, 60);
    if (typeof n.openskyId === 'string') settings.openskyId = n.openskyId.trim().slice(0, 120);
    if (typeof n.openskySecret === 'string' && n.openskySecret && !/^•+$/.test(n.openskySecret)) settings.openskySecret = n.openskySecret.trim().slice(0, 200);
    if (n.latTitles) for (const t of ['A320', 'B77W']) if (typeof n.latTitles[t] === 'string') settings.latTitles[t] = n.latTitles[t].trim().slice(0, 200);
    opensky.setCredentials(settings.openskyId, settings.openskySecret);
    engine.setSettings(settings);
    saveSettings();
    loop();
    return state();
  });
  ipcMain.handle('run', async (_e, on) => {
    settings.running = !!on; saveSettings();
    if (!settings.running) await engine.removeAll();
    loop();
    return state();
  });

  createWindow();
  sim.on('status', () => send('state', state()));
  sim.start();
  company.on('flying', () => {});
  company.watchPilots().catch(() => {});
  refreshProgram().catch(() => {});
  setInterval(loop, 5000);
  setTimeout(loop, 1500);

  if (app.isPackaged) {
    try {
      const { autoUpdater } = require('electron-updater');
      autoUpdater.autoDownload = true;
      autoUpdater.on('update-downloaded', (i) => send('update', { version: i.version }));
      autoUpdater.checkForUpdates().catch(() => {});
      setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), 4 * 3600000);
      ipcMain.handle('install-update', () => { autoUpdater.quitAndInstall(); });
    } catch (e) { /* pas de mise à jour possible */ }
  }
});

// une erreur imprévue est notée dans le journal au lieu d'afficher une fenêtre d'erreur
process.on('uncaughtException', (e) => { try { log('erreur : ' + (e && e.message ? e.message : e)); } catch (err) { /* rien */ } });
process.on('unhandledRejection', (e) => { try { log('erreur : ' + (e && e.message ? e.message : e)); } catch (err) { /* rien */ } });

let quitting = false;
app.on('before-quit', async (e) => {
  if (quitting || !engine) return;
  e.preventDefault(); quitting = true;
  try { await Promise.race([engine.removeAll(), new Promise((r) => setTimeout(r, 2000))]); } catch (err) { /* rien */ }
  try { sim.stop(); } catch (err) { /* rien */ }
  app.quit();
});
app.on('window-all-closed', () => app.quit());
