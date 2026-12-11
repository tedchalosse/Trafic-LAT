'use strict';
// Serveur de la compagnie Les Ailes Tricolores (le même que le tracker) :
// - programme des vols, modifiable par la direction (sinon programme fixe intégré) ;
// - pilotes en vol en ce moment (lecture seule) : leur vol n'est pas doublé par un avion IA.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const CFG = require('./data/serveur.json');
const { fromRows } = require('./schedule');

function fileStorage(file) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { /* première fois */ }
  const save = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); } catch (e) { /* rien */ } };
  return { getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => { data[k] = v; save(); }, removeItem: (k) => { delete data[k]; save(); } };
}

class Company extends EventEmitter {
  constructor(dir, opts) {
    super();
    this.dir = dir;
    this.createClient = (opts && opts.createClient) || require('@supabase/supabase-js').createClient;
    this.sb = null; this.ch = null;
    this.flying = []; // indicatifs des vrais pilotes en vol
    this.error = '';
  }

  async session() {
    if (!this.sb) {
      this.sb = this.createClient(CFG.url, CFG.key, {
        auth: { storage: fileStorage(path.join(this.dir, 'session-serveur.json')), persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
      });
    }
    const { data: { session } } = await this.sb.auth.getSession();
    if (!session) { const r = await this.sb.auth.signInAnonymously(); if (r.error) throw r.error; }
    return this.sb;
  }

  // → { ok, list } (programme au format de schedule.js)
  async program() {
    try {
      const sb = await this.session();
      const r = await sb.from('company_flights').select('number,dep_airport,arr_airport,dep_utc,block_min,aircraft_type,days,active');
      if (r.error) throw r.error;
      const list = fromRows(r.data);
      this.error = '';
      return { ok: list.length > 0, list };
    } catch (e) {
      this.error = String((e && e.message) || e).slice(0, 200);
      return { ok: false, list: [], error: this.error };
    }
  }

  // écoute la présence « vols-lat » du tracker sans s'y montrer
  async watchPilots() {
    if (this.ch) return;
    try {
      const sb = await this.session();
      const ch = sb.channel('vols-lat');
      ch.on('presence', { event: 'sync' }, () => {
        const st = ch.presenceState();
        const now = Date.now();
        this.flying = Object.values(st).map((arr) => arr[arr.length - 1]).filter((x) => x && x.cs && (!x.at || now - x.at < 3 * 60000))
          .map((x) => String(x.cs).trim().toUpperCase().slice(0, 12));
        this.emit('flying', this.flying);
      });
      ch.subscribe((s) => {
        if ((s === 'CHANNEL_ERROR' || s === 'TIMED_OUT') && this.ch === ch) {
          this.ch = null; try { sb.removeChannel(ch); } catch (e) { /* rien */ }
          setTimeout(() => this.watchPilots(), 30000);
        }
      });
      this.ch = ch;
    } catch (e) {
      this.error = String((e && e.message) || e).slice(0, 200);
      setTimeout(() => this.watchPilots(), 60000);
    }
  }
}

module.exports = { Company };
