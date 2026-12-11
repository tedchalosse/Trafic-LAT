'use strict';
// Connexion à Microsoft Flight Simulator 2024 par SimConnect : position et heure du pilote,
// coordonnées des aéroports, création / plan de vol / retrait des avions IA, et suivi de leur position.
// Se reconnecte tout seul si le simulateur est fermé ou pas encore lancé.
const { EventEmitter } = require('events');
const { open, Protocol, SimConnectDataType, SimConnectPeriod, SimConnectConstants } = require('node-simconnect');

const DEF_USER = 1, REQ_USER = 1;
const DEF_AI = 2;
const DEF_FAC = 3;
let nextReq = 100;
const newReq = () => { nextReq = nextReq >= 1e6 ? 100 : nextReq + 1; return nextReq; };

class Sim extends EventEmitter {
  constructor() {
    super();
    this.handle = null; this.connected = false; this.simName = '';
    this.user = null;              // { lat, lon, alt, simTime }
    this.live = new Map();         // objectId → { lat, lon, alt, gs, onGround, at }
    this.pending = new Map();      // requestId → { resolve, reject, timer }
    this.sends = new Map();        // sendId (paquet) → requestId, pour relier une erreur du simu à sa demande
    this.facReq = new Map();       // requestId → { resolve, data }
    this.objReq = new Map();       // objectId → requestId de son suivi
    this.stopped = false;
  }

  start() { this.stopped = false; this.connect(); }
  stop() { this.stopped = true; clearTimeout(this.retry); try { this.handle && this.handle.close(); } catch (e) { /* rien */ } }

  async connect() {
    if (this.stopped) return;
    try {
      const { recvOpen, handle } = await open('Trafic LAT', Protocol.KittyHawk);
      this.handle = handle; this.connected = true; this.simName = recvOpen.applicationName;
      this.setup(handle);
      this.emit('status', this.status());
    } catch (e) {
      this.connected = false;
      this.emit('status', this.status());
      clearTimeout(this.retry); this.retry = setTimeout(() => this.connect(), 5000);
    }
  }

  status() { return { connected: this.connected, name: this.simName, user: this.user }; }

  setup(h) {
    // pilote : position et heure UTC du simulateur
    for (const [n, u] of [['PLANE LATITUDE', 'degrees'], ['PLANE LONGITUDE', 'degrees'], ['PLANE ALTITUDE', 'feet'], ['E:ZULU TIME', 'seconds'],
      ['E:ZULU DAY OF MONTH', 'number'], ['E:ZULU MONTH OF YEAR', 'number'], ['E:ZULU YEAR', 'number']]) {
      h.addToDataDefinition(DEF_USER, n, u, SimConnectDataType.FLOAT64);
    }
    h.requestDataOnSimObject(REQ_USER, DEF_USER, SimConnectConstants.OBJECT_ID_USER, SimConnectPeriod.SECOND);
    // avions IA : position, vitesse sol, au sol ou non
    for (const [n, u] of [['PLANE LATITUDE', 'degrees'], ['PLANE LONGITUDE', 'degrees'], ['PLANE ALTITUDE', 'feet'], ['GROUND VELOCITY', 'knots'], ['SIM ON GROUND', 'bool']]) {
      h.addToDataDefinition(DEF_AI, n, u, SimConnectDataType.FLOAT64);
    }
    // aéroports : coordonnées lues dans la base du simulateur
    for (const f of ['OPEN AIRPORT', 'LATITUDE', 'LONGITUDE', 'ALTITUDE', 'CLOSE AIRPORT']) h.addToFacilityDefinition(DEF_FAC, f);

    h.on('simObjectData', (d) => {
      const b = d.data;
      if (d.requestID === REQ_USER) {
        const lat = b.readFloat64(), lon = b.readFloat64(), alt = b.readFloat64(), zulu = b.readFloat64();
        const day = b.readFloat64(), month = b.readFloat64(), year = b.readFloat64();
        const simTime = Date.UTC(year, month - 1, day) + Math.round(zulu * 1000);
        this.user = { lat, lon, alt, simTime: Number.isFinite(simTime) ? simTime : Date.now() };
        this.emit('user', this.user);
        return;
      }
      const lat = b.readFloat64(), lon = b.readFloat64(), alt = b.readFloat64(), gs = b.readFloat64(), ground = b.readFloat64();
      this.live.set(d.objectID, { lat, lon, alt, gs, onGround: ground > 0.5, at: Date.now() });
    });
    h.on('assignedObjectID', (r) => {
      const p = this.pending.get(r.requestID);
      if (!p) return;
      this.pending.delete(r.requestID); clearTimeout(p.timer);
      this.watch(r.objectID);
      p.resolve(r.objectID);
    });
    h.on('facilityData', (d) => {
      const p = this.facReq.get(d.userRequestId);
      if (!p) return;
      try { p.data = { lat: d.data.readFloat64(), lon: d.data.readFloat64(), altM: d.data.readFloat64() }; } catch (e) { /* format inattendu */ }
    });
    h.on('facilityDataEnd', (d) => {
      const p = this.facReq.get(d.userRequestId);
      if (!p) return;
      this.facReq.delete(d.userRequestId); clearTimeout(p.timer);
      p.resolve(p.data || null);
    });
    h.on('exception', (ex) => {
      const reqId = this.sends.get(ex.sendId);
      if (reqId == null) return;
      this.sends.delete(ex.sendId);
      const p = this.pending.get(reqId);
      if (p) { this.pending.delete(reqId); clearTimeout(p.timer); p.reject(new Error(explain(ex.exceptionName))); }
      const f = this.facReq.get(reqId);
      if (f) { this.facReq.delete(reqId); clearTimeout(f.timer); f.resolve(null); }
    });
    const lost = () => {
      if (this.handle !== h) return;
      this.connected = false; this.handle = null; this.user = null; this.live.clear(); this.objReq.clear();
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('Simulateur déconnecté')); }
      this.pending.clear();
      this.emit('status', this.status());
      clearTimeout(this.retry); this.retry = setTimeout(() => this.connect(), 5000);
    };
    h.on('quit', lost); h.on('close', lost); h.on('error', lost);
  }

  // suivi de la position d'un avion IA (toutes les 5 s)
  watch(objectId) {
    if (!this.handle) return;
    const req = newReq();
    this.objReq.set(objectId, req);
    this.handle.requestDataOnSimObject(req, DEF_AI, objectId, SimConnectPeriod.SECOND, 0, 0, 4);
  }

  objects() { return this.live; }

  wait(reqId, sendId, ms, what) {
    this.sends.set(sendId, reqId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(what + ' : pas de réponse du simulateur')); }, ms);
      this.pending.set(reqId, { resolve, reject, timer });
    });
  }

  createParked(title, tail, icao) {
    if (!this.handle) return Promise.reject(new Error('Simulateur non connecté'));
    const req = newReq();
    const send = this.handle.aICreateParkedATCAircraft(title, tail, icao, req);
    return this.wait(req, send, 20000, 'Création au parking');
  }

  createEnroute(title, tail, flightNumber, planPath, fraction) {
    if (!this.handle) return Promise.reject(new Error('Simulateur non connecté'));
    const req = newReq();
    const send = this.handle.aICreateEnrouteATCAircraft(title, tail, flightNumber, planPath, fraction, false, req);
    return this.wait(req, send, 20000, 'Création en vol');
  }

  // le simu ne confirme pas un plan de vol accepté : sans erreur après 2 s, c'est bon
  setPlan(objectId, planPath) {
    if (!this.handle) return Promise.reject(new Error('Simulateur non connecté'));
    const req = newReq();
    const send = this.handle.aISetAircraftFlightPlan(objectId, planPath, req);
    const p = this.wait(req, send, 60000, 'Plan de vol');
    setTimeout(() => { const x = this.pending.get(req); if (x) { this.pending.delete(req); clearTimeout(x.timer); x.resolve(true); } }, 2000);
    return p;
  }

  remove(objectId) {
    const req = this.objReq.get(objectId);
    this.live.delete(objectId); this.objReq.delete(objectId);
    if (!this.handle) return Promise.resolve();
    try { if (req != null) this.handle.requestDataOnSimObject(req, DEF_AI, objectId, SimConnectPeriod.NEVER); } catch (e) { /* rien */ }
    try { this.handle.aIRemoveObject(objectId, newReq()); } catch (e) { /* déjà parti */ }
    return Promise.resolve();
  }

  // coordonnées d'un aéroport depuis la base du simulateur
  airport(icao) {
    if (!this.handle) return Promise.resolve(null);
    const req = newReq();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.facReq.delete(req); resolve(null); }, 10000);
      this.facReq.set(req, { resolve: (d) => resolve(d && Number.isFinite(d.lat) && (d.lat || d.lon) ? { icao, name: icao, lat: d.lat, lon: d.lon, alt: Math.round((d.altM || 0) * 3.28084) } : null), timer });
      try { const send = this.handle.requestFacilityData(DEF_FAC, req, icao); this.sends.set(send, req); } catch (e) { clearTimeout(timer); this.facReq.delete(req); resolve(null); }
    });
  }
}

function explain(name) {
  const n = String(name || '');
  if (/CREATE_OBJECT_FAILED|OBJECT_CONTAINER/i.test(n)) return 'modèle d’avion introuvable dans le simulateur';
  if (/NO_PARKING|PARKING|ATC_FAILED/i.test(n)) return 'aucune place de parking libre';
  if (/FLIGHT_PLAN/i.test(n)) return 'plan de vol refusé par le simulateur';
  return 'refusé par le simulateur (' + n + ')';
}

module.exports = { Sim, explain };
