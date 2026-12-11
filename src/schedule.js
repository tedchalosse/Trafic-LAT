'use strict';
// Vols de la journée : programme Les Ailes Tricolores (horaires UTC, jours de la semaine)
// et vols des autres compagnies (horaires réels de la semaine passée), dans un même format.
const BUNDLED = require('./data/vols.json');

const DAY = 86400000;
const dayStart = (t) => Math.floor(t / DAY) * DAY;
const isoDay = (t) => { const d = new Date(t).getUTCDay(); return d === 0 ? 7 : d; }; // 1 = lundi … 7 = dimanche
const TYPE_NAME = { A320: 'A320', B77W: '777-300ER' };

// lignes du serveur de la compagnie → format du programme
function fromRows(rows) {
  return (rows || []).filter((r) => r && r.active !== false && r.number && r.dep_airport && r.arr_airport && r.dep_utc).map((r) => ({
    number: String(r.number).toUpperCase(), from: String(r.dep_airport).toUpperCase(), to: String(r.arr_airport).toUpperCase(),
    dep: r.dep_utc, block: +r.block_min || 60, type: r.aircraft_type || 'A320',
    days: Array.isArray(r.days) && r.days.length ? r.days : [1, 2, 3, 4, 5, 6, 7]
  }));
}

// « LAT1204 » → { airline: 'LAT', num: 1204 }
function splitCallsign(cs) {
  const m = /^([A-Z]{3})(\d{1,4})([A-Z]{0,2})$/.exec(String(cs || '').trim().toUpperCase());
  return m ? { airline: m[1], num: +m[2], suffix: m[3] } : null;
}

// Vols LAT du jour (et ceux de la veille encore en l'air) à l'instant « now » (heure UTC du simulateur)
function latFlights(program, now) {
  const out = [];
  const today = dayStart(now);
  for (const offset of [-1, 0]) {
    const base = today + offset * DAY;
    for (const f of program || []) {
      if (f.days && !f.days.includes(isoDay(base))) continue;
      const [h, m] = String(f.dep).split(':').map(Number);
      if (!Number.isFinite(h) || !Number.isFinite(m)) continue;
      const dep = base + (h * 60 + m) * 60000;
      const arr = dep + (f.block || 60) * 60000;
      if (arr + 60 * 60000 < now) continue; // arrivé depuis plus d'une heure
      const cs = splitCallsign(f.number);
      out.push({
        id: f.number + '-' + new Date(base).toISOString().slice(0, 10),
        callsign: f.number, airline: 'LAT', airlineName: 'Les Ailes Tricolores', num: cs ? cs.num : 0,
        from: f.from, to: f.to, dep, arr, type: f.type || 'A320', typeName: TYPE_NAME[f.type] || f.type,
        lat: true, source: 'programme'
      });
    }
  }
  return out.sort((a, b) => a.dep - b.dep);
}

// Statut d'un vol à l'instant « now » selon ses horaires (avant que l'IA du simulateur prenne le relais)
const PARK_BEFORE = 45 * 60000;   // l'avion apparaît à la porte 45 min avant le départ
const PUSH_BEFORE = 8 * 60000;    // le plan de vol est donné 8 min avant : repoussage puis roulage
const STAY_AFTER = 25 * 60000;    // retiré environ 25 min après l'heure d'arrivée (une fois garé)
function phase(f, now) {
  if (now < f.dep - PARK_BEFORE) return 'programme';
  if (now < f.dep - PUSH_BEFORE) return 'parking';
  if (now < f.dep) return 'embarquement';
  if (now < f.arr) return 'vol';
  if (now < f.arr + STAY_AFTER) return 'arrive';
  return 'termine';
}
const PHASE_LABEL = {
  programme: 'Programmé', parking: 'Au parking', embarquement: 'Embarquement', vol: 'En vol', arrive: 'Arrivé', termine: 'Terminé'
};

// fraction du trajet parcourue (0 à 1) selon l'heure
function progress(f, now) {
  if (now <= f.dep) return 0;
  if (now >= f.arr) return 1;
  return (now - f.dep) / (f.arr - f.dep);
}

module.exports = { BUNDLED, fromRows, latFlights, phase, progress, splitCallsign, PHASE_LABEL, PARK_BEFORE, PUSH_BEFORE, STAY_AFTER, DAY, dayStart, isoDay };
