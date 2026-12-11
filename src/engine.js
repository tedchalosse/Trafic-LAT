'use strict';
// Le chef d'orchestre : à chaque tour (toutes les quelques secondes), il regarde l'heure du simulateur
// et la position du pilote, décide quels avions doivent exister autour de lui, les crée, leur donne
// leur plan de vol au bon moment, et retire ceux qui sont arrivés, trop loin ou bloqués.
// Il ne parle au simulateur qu'à travers l'objet « sim » (voir sim.js), ce qui permet de le tester sans MSFS.
const geo = require('./geo');
const { phase, progress, PHASE_LABEL } = require('./schedule');

const MAX_CREATE_PER_TICK = 2;
const GONE_AFTER = 45000;         // un avion que le simu ne montre plus depuis 45 s est considéré comme disparu
const ARRIVED_PARKED = 6 * 60000; // arrivé, garé et immobile depuis 6 min : on le retire
const PLAN_GRACE = 10 * 60000;    // après le plan de vol, on laisse 10 min avant de juger un avion bloqué

class Engine {
  constructor(opts) {
    this.sim = opts.sim;
    this.models = opts.models;          // fsltl.Models
    this.plans = opts.plans;            // (flight, dep, arr) => { path, cruise }
    this.settings = Object.assign({ radiusNm: 80, maxAi: 15, density: 70, others: true, skipBooked: true, stuckMin: 10, latTitles: {} }, opts.settings || {});
    this.airports = opts.airports || {}; // icao → { icao, name, lat, lon, alt }
    this.flights = [];                  // vols de la journée (LAT + autres)
    this.state = new Map();             // id du vol → { objectId, planned, createdAt, planAt, lastMoveAt, status, error, title }
    this.booked = new Set();            // indicatifs LAT pris par de vrais pilotes
    this.pendingAirports = new Set();
    this.log = opts.log || (() => {});
  }

  setFlights(list) { this.flights = list || []; }
  setSettings(s) { Object.assign(this.settings, s || {}); }
  setBooked(list) { this.booked = new Set((list || []).map((s) => String(s).toUpperCase())); }

  airport(icao) {
    const a = this.airports[icao];
    if (a) return a;
    if (!this.pendingAirports.has(icao) && this.sim && this.sim.airport) {
      this.pendingAirports.add(icao);
      Promise.resolve(this.sim.airport(icao)).then((r) => { if (r) this.airports[icao] = r; })
        .catch(() => {}).finally(() => setTimeout(() => this.pendingAirports.delete(icao), 5 * 60000));
    }
    return null;
  }

  // garde une partie des autres vols selon la densité (toujours les mêmes vols pour une densité donnée)
  kept(f) {
    if (f.lat) return true;
    if (!this.settings.others) return false;
    const d = Math.max(0, Math.min(100, this.settings.density));
    let h = 0; for (const c of f.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return (h % 100) < d;
  }

  // Où se trouve le vol d'après son horaire ? (position estimée, utile pour savoir s'il est près du pilote)
  where(f, now) {
    const ph = phase(f, now);
    const A = this.airport(f.from), B = this.airport(f.to);
    if (ph === 'parking' || ph === 'embarquement') return A ? { ph, pos: A } : { ph, pos: null };
    if (ph === 'vol') return A && B ? { ph, pos: geo.along(A, B, progress(f, now)) } : { ph, pos: null };
    if (ph === 'arrive') return B ? { ph, pos: B } : { ph, pos: null };
    return { ph, pos: null };
  }

  titleFor(f) {
    if (f.lat && this.settings.latTitles && this.settings.latTitles[f.type]) return { title: this.settings.latTitles[f.type], livery: true, exact: true, type: f.type };
    if (!this.models) return null;
    const type = f.type || this.models.usualType(f.airline) || 'A320';
    return this.models.pick(f.lat ? '' : f.airline, type, f.callsign);
  }

  // Un tour de décision. simNow : heure UTC du simu (ms) ; user : { lat, lon } ; realNow : heure du PC (ms)
  async tick(simNow, user, realNow) {
    const now = simNow, rt = realNow ?? Date.now();
    const R = this.settings.radiusNm;
    const live = this.sim.objects ? this.sim.objects() : new Map(); // objectId → { lat, lon, alt, gs, onGround, seen }

    // 1. évaluer chaque vol
    const rows = [];
    for (const f of this.flights) {
      if (!this.kept(f)) continue;
      const st = this.state.get(f.id);
      const w = this.where(f, now);
      let dist = null;
      if (st && st.objectId != null && live.get(st.objectId)) { const o = live.get(st.objectId); dist = user ? geo.nm(user, o) : null; }
      else if (w.pos && user) dist = geo.nm(user, w.pos);
      rows.push({ f, st, ph: w.ph, dist });
    }

    // 2. avions existants : faut-il les retirer ? leur donner le plan de vol ?
    for (const r of rows) {
      const st = r.st;
      if (!st || st.objectId == null) continue;
      const o = live.get(st.objectId);
      if (!o) {
        if (rt - (st.seenAt ?? st.createdAt) > GONE_AFTER) await this.remove(r.f, st, 'disparu du simulateur');
        continue;
      }
      st.seenAt = rt;
      if (o.gs > 3 || !o.onGround) st.lastMoveAt = rt;
      let why = '';
      if (r.ph === 'termine' || r.ph === 'programme') why = 'terminé';
      else if (r.dist != null && r.dist > R * 1.5) why = 'trop loin';
      else if (this.booked.has(r.f.callsign) && this.settings.skipBooked) why = 'pris par un pilote';
      else if (r.ph === 'arrive' && o.onGround && o.gs < 1 && rt - (st.lastMoveAt ?? rt) > ARRIVED_PARKED) why = 'arrivé et garé';
      else if (st.planned && o.onGround && rt - st.planAt > PLAN_GRACE && rt - (st.lastMoveAt ?? st.planAt) > this.settings.stuckMin * 60000 && r.ph !== 'arrive') why = 'bloqué';
      if (why) { await this.remove(r.f, st, why); continue; }
      if (!st.planned && (r.ph === 'embarquement' || r.ph === 'vol')) {
        try {
          const p = this.plan(r.f);
          if (p) { await this.sim.setPlan(st.objectId, p.path); st.planned = true; st.planAt = rt; st.lastMoveAt = rt; st.cruise = p.cruise; }
        } catch (e) { st.error = 'plan de vol refusé : ' + (e.message || e); }
      }
    }

    // 3. avions à créer : près du pilote, dans les bonnes phases, en respectant le maximum
    const active = rows.filter((r) => r.st && r.st.objectId != null).length;
    let room = Math.max(0, this.settings.maxAi - active);
    const want = rows.filter((r) => (!r.st || r.st.objectId == null) && !(r.st && r.st.noRetryUntil > rt)
      && (r.ph === 'parking' || r.ph === 'embarquement' || r.ph === 'vol') && r.dist != null && r.dist <= R
      && !(this.settings.skipBooked && this.booked.has(r.f.callsign)))
      .sort((a, b) => (b.f.lat - a.f.lat) || (a.dist - b.dist));
    let created = 0;
    for (const r of want) {
      if (room <= 0 || created >= MAX_CREATE_PER_TICK) break;
      const ok = await this.spawn(r.f, r.ph, now, rt);
      if (ok) { room--; created++; }
    }
    return this.view(now, user);
  }

  plan(f) {
    const A = this.airport(f.from), B = this.airport(f.to);
    if (!A || !B) return null;
    return this.plans(f, A, B);
  }

  async spawn(f, ph, now, rt) {
    const st = this.state.get(f.id) || {};
    this.state.set(f.id, st);
    const m = this.titleFor(f);
    if (!m) { st.status = 'model'; st.error = 'aucun modèle FSLTL pour ' + (f.type || '?'); st.noRetryUntil = rt + 30 * 60000; return false; }
    st.title = m.title; st.livery = m.livery; st.error = '';
    try {
      if (ph === 'vol') {
        const p = this.plan(f);
        if (!p) return false;
        const frac = Math.min(0.97, Math.max(0.03, progress(f, now)));
        st.objectId = await this.sim.createEnroute(m.title, f.callsign, f.num || 0, p.path, frac);
        st.planned = true; st.planAt = rt; st.cruise = p.cruise;
      } else {
        st.objectId = await this.sim.createParked(m.title, f.callsign, f.from);
        st.planned = false;
      }
      st.createdAt = rt; st.seenAt = rt; st.lastMoveAt = rt; st.status = 'ai';
      this.log('créé ' + f.callsign + ' (' + m.title + ')');
      return true;
    } catch (e) {
      st.objectId = null; st.status = 'error'; st.error = String((e && e.message) || e);
      st.noRetryUntil = rt + 10 * 60000;
      this.log('échec ' + f.callsign + ' : ' + st.error);
      return false;
    }
  }

  async remove(f, st, why) {
    try { await this.sim.remove(st.objectId); } catch (e) { /* déjà parti */ }
    this.log('retiré ' + f.callsign + ' : ' + why);
    st.objectId = null; st.status = 'removed'; st.removedWhy = why;
    st.noRetryUntil = Number.MAX_SAFE_INTEGER; // un vol retiré ne réapparaît pas
  }

  async removeAll() {
    for (const [id, st] of this.state) if (st.objectId != null) { try { await this.sim.remove(st.objectId); } catch (e) { /* rien */ } st.objectId = null; }
    this.state.clear();
  }

  // Ce que l'interface affiche
  view(now, user) {
    const live = this.sim.objects ? this.sim.objects() : new Map();
    const out = [];
    for (const f of this.flights) {
      if (!this.kept(f)) continue;
      const ph = phase(f, now);
      if (ph === 'programme' && f.dep - now > 6 * 3600000) continue; // on montre les 6 prochaines heures
      if (ph === 'termine') continue;
      const st = this.state.get(f.id);
      const o = st && st.objectId != null ? live.get(st.objectId) : null;
      let status = PHASE_LABEL[ph], kind = 'wait';
      if (o) {
        kind = 'ai';
        if (!o.onGround) status = 'En vol · FL' + String(Math.round((o.alt || 0) / 100)).padStart(3, '0');
        else if (o.gs > 3) status = 'Roulage';
        else status = st.planned ? (ph === 'arrive' ? 'Arrivé · au parking' : 'Repoussage / attente') : 'Au parking';
      } else if (this.booked.has(f.callsign) && f.lat) { status = 'Pris par un pilote'; kind = 'booked'; }
      else if (st && st.status === 'removed') { status = PHASE_LABEL[ph] + ' · retiré (' + st.removedWhy + ')'; kind = 'removed'; }
      else if (st && (st.status === 'model' || st.status === 'error')) { status = st.error; kind = 'error'; }
      const w = this.where(f, now);
      const pos = o ? { lat: o.lat, lon: o.lon } : w.pos;
      out.push({
        id: f.id, callsign: f.callsign, airline: f.airline, lat: f.lat, from: f.from, to: f.to, dep: f.dep, arr: f.arr,
        type: f.type, typeName: f.typeName || f.type, phase: ph, status, kind, title: st && st.title, livery: st && st.livery,
        pos, alt: o ? o.alt : null, dist: pos && user ? Math.round(geo.nm(user, pos)) : null, cruise: st && st.cruise
      });
    }
    return out;
  }
}

module.exports = { Engine };
