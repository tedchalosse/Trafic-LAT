'use strict';
// Horaires réels des autres compagnies, à partir de l'historique gratuit d'OpenSky Network.
// On prend les vrais vols du même jour la semaine dernière (les compagnies refont presque le même programme
// chaque semaine) et on les rejoue à la même heure aujourd'hui. Aucune position en direct n'est utilisée.
const fs = require('fs');
const path = require('path');
const { splitCallsign, DAY, dayStart } = require('./schedule');

const API = 'https://opensky-network.org/api';
const AUTH = 'https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token';
const TAXI_OUT = 12 * 60000; // OpenSky voit l'avion vers le décollage : départ de la porte ~12 min avant

// Indicatifs qui ne sont pas des vols de ligne (écoles, police, militaires…) : on les ignore
const IGNORE = new Set(['LAT', 'FMY', 'CTM', 'RCH', 'NAF', 'GAF', 'BAF', 'IAM', 'SUI', 'SHL', 'DCM']);

// Convertit des lignes OpenSky (vols d'un aéroport) en vols rejoués « aujourd'hui »
// shift : décalage à ajouter (7 jours)
function toFlights(rows, shift, known) {
  const out = [];
  for (const r of rows || []) {
    const cs = splitCallsign(r.callsign);
    if (!cs || IGNORE.has(cs.airline)) continue;
    const from = (r.estDepartureAirport || '').toUpperCase(), to = (r.estArrivalAirport || '').toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(from) || !/^[A-Z0-9]{4}$/.test(to) || from === to) continue;
    if (!r.firstSeen || !r.lastSeen || r.lastSeen <= r.firstSeen) continue;
    const dep = r.firstSeen * 1000 + shift - TAXI_OUT;
    const arr = r.lastSeen * 1000 + shift;
    if (arr - dep < 20 * 60000 || arr - dep > 20 * 3600000) continue;
    const callsign = String(r.callsign).trim().toUpperCase();
    const meta = known && known[String(r.icao24 || '').toLowerCase()];
    out.push({
      id: callsign + '-' + new Date(dep).toISOString().slice(0, 10), callsign, airline: cs.airline, num: cs.num,
      from, to, dep, arr, icao24: String(r.icao24 || '').toLowerCase(), type: meta && meta.type ? meta.type : '',
      lat: false, source: 'horaires réels'
    });
  }
  return out;
}

// Garde un seul vol par indicatif et par jour (un vol vu au départ et à l'arrivée apparaît deux fois)
function dedupe(list) {
  const m = new Map();
  for (const f of list) if (!m.has(f.id)) m.set(f.id, f); else if (!m.get(f.id).type && f.type) m.set(f.id, f);
  return [...m.values()].sort((a, b) => a.dep - b.dep);
}

class OpenSky {
  constructor(dir, opts) {
    this.dir = dir;
    this.fetch = (opts && opts.fetch) || globalThis.fetch;
    this.creds = { id: '', secret: '' };
    this.token = null; this.tokenUntil = 0;
    this.metaFile = path.join(dir, 'avions-opensky.json');
    try { this.meta = JSON.parse(fs.readFileSync(this.metaFile, 'utf8')); } catch (e) { this.meta = {}; }
    this.lookups = 0; this.lookupDay = 0;
    this.error = '';
  }
  setCredentials(id, secret) {
    if (id !== this.creds.id || secret !== this.creds.secret) { this.token = null; this.tokenUntil = 0; }
    this.creds = { id: String(id || '').trim(), secret: String(secret || '').trim() };
  }
  get configured() { return !!(this.creds.id && this.creds.secret); }

  async auth() {
    if (this.token && Date.now() < this.tokenUntil) return this.token;
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.creds.id, client_secret: this.creds.secret });
    const r = await this.fetch(AUTH, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    if (!r.ok) throw new Error(r.status === 401 || r.status === 400 ? 'Identifiants OpenSky refusés : vérifie le client_id et le client_secret.' : 'Connexion à OpenSky impossible (' + r.status + ').');
    const j = await r.json();
    this.token = j.access_token;
    this.tokenUntil = Date.now() + Math.max(60, (j.expires_in || 1800) - 60) * 1000;
    return this.token;
  }
  async get(url) {
    const headers = {};
    if (this.configured) headers.Authorization = 'Bearer ' + await this.auth();
    const r = await this.fetch(url, { headers });
    if (r.status === 404) return [];
    if (r.status === 429) throw new Error('OpenSky : quota du jour atteint, nouvel essai plus tard.');
    if (!r.ok) throw new Error('OpenSky a répondu ' + r.status + '.');
    const t = await r.text();
    return t ? JSON.parse(t) : [];
  }

  cacheFile(icao, day) { return path.join(this.dir, 'horaires', icao + '-' + new Date(day).toISOString().slice(0, 10) + '.json'); }

  // Vols d'un aéroport pour la journée UTC contenant « now » (rejoués depuis la semaine passée)
  async airportDay(icao, now) {
    const today = dayStart(now);
    const file = this.cacheFile(icao, today);
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* pas encore en cache */ }
    const shift = 7 * DAY;
    const begin = Math.floor((today - shift - 6 * 3600000) / 1000); // + la soirée de la veille (vols encore en l'air)
    const end = Math.floor((today - shift + DAY) / 1000);
    const [dep, arr] = await Promise.all([
      this.get(`${API}/flights/departure?airport=${icao}&begin=${begin}&end=${end}`),
      this.get(`${API}/flights/arrival?airport=${icao}&begin=${begin}&end=${end}`)
    ]);
    const list = dedupe(toFlights([].concat(dep || [], arr || []), shift, this.meta));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(list));
    return list;
  }

  // Type d'avion d'un appareil (base de données OpenSky), gardé sur le PC pour toujours
  async aircraftType(icao24) {
    const k = String(icao24 || '').toLowerCase();
    if (!k) return '';
    if (this.meta[k]) return this.meta[k].type || '';
    const day = dayStart(Date.now());
    if (this.lookupDay !== day) { this.lookupDay = day; this.lookups = 0; }
    if (this.lookups >= 300) return ''; // on ménage le quota gratuit
    this.lookups++;
    try {
      const j = await this.get(`${API}/metadata/aircraft/icao/${k}`);
      this.meta[k] = { type: String((j && (j.typecode || j.typeCode)) || '').toUpperCase().slice(0, 4), reg: (j && j.registration) || '' };
    } catch (e) { this.meta[k] = { type: '' }; }
    try { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.metaFile, JSON.stringify(this.meta)); } catch (e) { /* rien */ }
    return this.meta[k].type;
  }
}

module.exports = { OpenSky, toFlights, dedupe, TAXI_OUT };
