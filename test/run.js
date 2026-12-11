'use strict';
// Tests du moteur de trafic (sans MSFS) : node test/run.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const geo = require('../src/geo');
const plan = require('../src/plan');
const schedule = require('../src/schedule');
const fsltl = require('../src/fsltl');
const { toFlights, dedupe, OpenSky } = require('../src/opensky');
const { Engine } = require('../src/engine');

let n = 0;
const test = async (name, fn) => { await fn(); n++; console.log('ok  ' + name); };
const LFPG = { icao: 'LFPG', name: 'Paris-CDG', lat: 49.0097, lon: 2.5479, alt: 392 };
const LFML = { icao: 'LFML', name: 'Marseille', lat: 43.4393, lon: 5.2214, alt: 74 };
const KJFK = { icao: 'KJFK', name: 'New York JFK', lat: 40.6398, lon: -73.7789, alt: 13 };
const T0 = Date.UTC(2026, 11, 11, 0, 0); // vendredi 11 déc. 2026, 00:00 UTC

(async () => {
  await test('distances et grand cercle', () => {
    const d = geo.nm(LFPG, LFML);
    assert(d > 345 && d < 360, 'CDG–Marseille ≈ 352 NM, trouvé ' + d);
    const mid = geo.along(LFPG, LFML, 0.5);
    assert(Math.abs(geo.nm(LFPG, mid) - d / 2) < 1);
    assert(geo.nm(LFPG, geo.along(LFPG, LFPG, 0.5)) < 0.01);
  });

  await test('plan de vol .PLN valide pour MSFS', () => {
    const p = plan.build(LFPG, LFML);
    assert(p.xml.includes('<DepartureID>LFPG</DepartureID>') && p.xml.includes('<DestinationID>LFML</DestinationID>'));
    assert(p.xml.includes('<FPType>IFR</FPType>'));
    assert.strictEqual((p.xml.match(/<ATCWaypointType>Airport<\/ATCWaypointType>/g) || []).length, 2);
    assert(/N49° 0' 34\.\d\d",E2° 32' 52\.\d\d",\+000392\.00/.test(p.xml), plan.lla(LFPG, 392));
    assert(p.cruise >= 26000 && p.cruise <= 34000, 'croisière ' + p.cruise);
    const long = plan.build(LFPG, KJFK);
    assert(long.waypoints >= 8, 'transat avec points intermédiaires');
    assert.strictEqual(long.cruise % 2000, 0, 'vers l’ouest : niveau pair (' + long.cruise + ')');
    assert.strictEqual(plan.cruiseFeet(1000, 90) % 2000, 1000, 'vers l’est : niveau impair');
    assert(plan.lla({ lat: -33.5, lon: -70.25 }, 0).startsWith('S33° 30\' 0.00",W70° 15\''));
  });

  await test('écriture du plan : chemin sans extension', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trafic-'));
    const r = plan.write(dir, 'LAT 1204/x', LFPG, LFML);
    assert(!r.path.endsWith('.pln') && fs.existsSync(r.path + '.pln'));
  });

  await test('programme LAT : vols du jour, jours de la semaine, vols de la veille encore en l’air', () => {
    const prog = [
      { number: 'LAT1204', from: 'LFPG', to: 'LFML', dep: '06:10', block: 80, type: 'A320' },
      { number: 'LAT027', from: 'RJTT', to: 'LFPG', dep: '20:30', block: 870, type: 'B77W' },
      { number: 'LAT9', from: 'LFPG', to: 'LFML', dep: '10:00', block: 80, type: 'A320', days: [1] }
    ];
    const now = T0 + 7 * 3600000; // 07:00
    const l = schedule.latFlights(prog, now);
    assert(l.find((f) => f.callsign === 'LAT1204' && f.from === 'LFPG'));
    assert(l.find((f) => f.callsign === 'LAT027'), 'vol de nuit parti la veille toujours affiché');
    assert(!l.find((f) => f.callsign === 'LAT9'), 'pas le vendredi');
    const f = l.find((x) => x.callsign === 'LAT1204');
    assert.strictEqual(schedule.phase(f, f.dep - 50 * 60000), 'programme');
    assert.strictEqual(schedule.phase(f, f.dep - 30 * 60000), 'parking');
    assert.strictEqual(schedule.phase(f, f.dep - 5 * 60000), 'embarquement');
    assert.strictEqual(schedule.phase(f, f.dep + 30 * 60000), 'vol');
    assert.strictEqual(schedule.phase(f, f.arr + 10 * 60000), 'arrive');
    assert.strictEqual(schedule.phase(f, f.arr + 60 * 60000), 'termine');
    assert.strictEqual(schedule.splitCallsign('AFR1534').airline, 'AFR');
    assert.strictEqual(schedule.splitCallsign('FHLAT'), null);
  });

  await test('programme du serveur converti', () => {
    const l = schedule.fromRows([{ number: 'lat1002', dep_airport: 'LFPO', arr_airport: 'LFMN', dep_utc: '05:40', block_min: 85, aircraft_type: 'A320', days: null },
      { number: 'LAT5', dep_airport: 'LFPO', arr_airport: 'LFMN', dep_utc: '05:40', block_min: 85, active: false }]);
    assert.strictEqual(l.length, 1); assert.strictEqual(l[0].number, 'LAT1002'); assert.deepStrictEqual(l[0].days, [1, 2, 3, 4, 5, 6, 7]);
  });

  const VMR = `<?xml version="1.0"?><ModelMatchRuleSet>
    <ModelMatchRule CallsignPrefix="AFR" TypeCode="A320" ModelName="FSLTL_A320_AFR-Air France//FSLTL_A320_AFR-Air France 2" />
    <ModelMatchRule CallsignPrefix="EZY" TypeCode="A20N" ModelName="FSLTL_A20N_EZY-easyJet" />
    <ModelMatchRule TypeCode="A320" ModelName="FSLTL_A320_ZZZZ-Generic" />
    <ModelMatchRule TypeCode="B77W" ModelName="FSLTL_B77W_ZZZZ-Generic" />
    <ModelMatchRule CallsignPrefix="UPS" TypeCode="B763" ModelName="FSLTL_B763_UPS" />
  </ModelMatchRuleSet>`;
  await test('règles FSLTL : bonne livrée, générique, type voisin', () => {
    const m = new fsltl.Models(fsltl.parseVmr(VMR));
    assert.strictEqual(m.count.rules, 5);
    const a = m.pick('AFR', 'A320', 'AFR1534');
    assert(a.livery && a.exact && a.title.startsWith('FSLTL_A320_AFR'));
    assert.strictEqual(m.pick('AFR', 'A320', 'AFR1534').title, a.title, 'toujours la même livrée pour un vol');
    const b = m.pick('XXX', 'A320', 'XXX1');
    assert(!b.livery && b.title === 'FSLTL_A320_ZZZZ-Generic');
    const c = m.pick('EZY', 'A320', 'EZY1');
    assert(c.livery && c.title === 'FSLTL_A20N_EZY-easyJet' && !c.exact, 'A320 easyJet → A20N easyJet');
    const d = m.pick('', 'B77W', 'LAT012');
    assert(d.title === 'FSLTL_B77W_ZZZZ-Generic');
    assert.strictEqual(m.pick('XXX', 'C172', 'x'), null);
    assert.strictEqual(m.usualType('UPS'), 'B763');
  });

  await test('FSLTL trouvé dans le dossier Community', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-'));
    fs.mkdirSync(path.join(dir, 'fsltl-traffic-base', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'fsltl-traffic-base', 'rules', 'FSLTL_Rules.vmr'), VMR);
    fs.mkdirSync(path.join(dir, 'autre-addon'));
    const r = fsltl.loadFromCommunity(dir);
    assert(r.found && r.models.count.rules === 5);
    assert(!fsltl.loadFromCommunity(path.join(dir, 'nexiste-pas')).found);
  });

  await test('horaires réels : vols de la semaine passée rejoués aujourd’hui', () => {
    const lastWeek = T0 - 7 * schedule.DAY;
    const rows = [
      { icao24: '3965a1', callsign: 'AFR1534 ', estDepartureAirport: 'LFPG', estArrivalAirport: 'LIRF', firstSeen: (lastWeek + 6 * 3600000) / 1000, lastSeen: (lastWeek + 8 * 3600000) / 1000 },
      { icao24: '3965a1', callsign: 'AFR1534', estDepartureAirport: 'LFPG', estArrivalAirport: 'LIRF', firstSeen: (lastWeek + 6 * 3600000) / 1000, lastSeen: (lastWeek + 8 * 3600000) / 1000 },
      { icao24: 'abc', callsign: 'FHBXY', estDepartureAirport: 'LFPG', estArrivalAirport: 'LFPN', firstSeen: 1, lastSeen: 2 },
      { icao24: 'abd', callsign: 'EZY12', estDepartureAirport: 'LFPG', estArrivalAirport: null, firstSeen: 1, lastSeen: 2 }
    ];
    const l = dedupe(toFlights(rows, 7 * schedule.DAY, { '3965a1': { type: 'A320' } }));
    assert.strictEqual(l.length, 1);
    assert.strictEqual(l[0].type, 'A320');
    assert.strictEqual(new Date(l[0].arr).toISOString(), '2026-12-11T08:00:00.000Z');
    assert(l[0].dep < T0 + 6 * 3600000, 'départ de la porte avant le décollage vu');
  });

  await test('OpenSky : connexion, requêtes et cache', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'os-'));
    const calls = [];
    const fake = async (url, o) => {
      calls.push(url);
      if (url.includes('/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'abc', expires_in: 1800 }) };
      if (url.includes('/metadata/')) return { ok: true, status: 200, text: async () => JSON.stringify({ typecode: 'a320', registration: 'F-GKXA' }) };
      assert.strictEqual(o.headers.Authorization, 'Bearer abc');
      const lw = T0 - 7 * schedule.DAY;
      return { ok: true, status: 200, text: async () => JSON.stringify(url.includes('departure')
        ? [{ icao24: 'aa', callsign: 'AFR10', estDepartureAirport: 'LFPG', estArrivalAirport: 'LFML', firstSeen: (lw + 9 * 3600000) / 1000, lastSeen: (lw + 10.2 * 3600000) / 1000 }] : []) };
    };
    const os1 = new OpenSky(dir, { fetch: fake });
    os1.setCredentials('id', 'secret');
    const l = await os1.airportDay('LFPG', T0 + 3600000);
    assert.strictEqual(l.length, 1);
    const before = calls.length;
    await os1.airportDay('LFPG', T0 + 7200000);
    assert.strictEqual(calls.length, before, 'deuxième lecture depuis le cache');
    assert.strictEqual(await os1.aircraftType('AA'), 'A320');
    assert.strictEqual(await os1.aircraftType('aa'), 'A320');
    assert.strictEqual(calls.filter((u) => u.includes('/metadata/')).length, 1);
  });

  // ---- moteur avec un faux simulateur ----
  function fakeSim() {
    let id = 10;
    const s = {
      live: new Map(), created: [], plans: [], removed: [], failTitle: null,
      objects: () => s.live,
      createParked: async (title, tail, icao) => { if (title === s.failTitle) throw new Error('modèle introuvable'); const o = ++id; s.created.push({ o, title, tail, icao, kind: 'parked' }); const a = icao === 'LFPG' ? LFPG : LFML; s.live.set(o, { lat: a.lat, lon: a.lon, alt: 300, gs: 0, onGround: true }); return o; },
      createEnroute: async (title, tail, num, p, frac) => { const o = ++id; s.created.push({ o, title, tail, frac, kind: 'enroute', num }); const pos = geo.along(LFPG, LFML, frac); s.live.set(o, { lat: pos.lat, lon: pos.lon, alt: 33000, gs: 450, onGround: false }); return o; },
      setPlan: async (o, p) => { s.plans.push({ o, p }); },
      remove: async (o) => { s.removed.push(o); s.live.delete(o); },
      airport: async () => null
    };
    return s;
  }
  const models = new fsltl.Models(fsltl.parseVmr(VMR));
  const mkEngine = (sim, settings) => new Engine({ sim, models, settings: Object.assign({ radiusNm: 80, maxAi: 15, density: 100 }, settings || {}), airports: { LFPG, LFML }, plans: (f, A, B) => ({ path: 'C:/plans/' + f.callsign, cruise: 33000 }) });
  const flight = (cs, depMin, opts) => Object.assign({ id: cs + '-x', callsign: cs, airline: cs.slice(0, 3), num: 1, from: 'LFPG', to: 'LFML', dep: T0 + depMin * 60000, arr: T0 + (depMin + 80) * 60000, type: 'A320', lat: cs.startsWith('LAT') }, opts || {});
  const user = { lat: LFPG.lat + 0.05, lon: LFPG.lon };

  await test('moteur : avion au parking 45 min avant, plan de vol 8 min avant', async () => {
    const sim = fakeSim(); const e = mkEngine(sim);
    e.setFlights([flight('LAT1204', 600)]);
    await e.tick(T0 + 540 * 60000, user, 1000);           // 60 min avant : rien
    assert.strictEqual(sim.created.length, 0);
    await e.tick(T0 + 560 * 60000, user, 2000);           // 40 min avant : au parking
    assert.strictEqual(sim.created.length, 1); assert.strictEqual(sim.created[0].kind, 'parked'); assert.strictEqual(sim.created[0].icao, 'LFPG');
    assert.strictEqual(sim.created[0].title, 'FSLTL_A320_ZZZZ-Generic', 'LAT sans titre réglé : A320 générique');
    assert.strictEqual(sim.plans.length, 0);
    const v = await e.tick(T0 + 594 * 60000, user, 3000); // 6 min avant : plan de vol
    assert.strictEqual(sim.plans.length, 1);
    assert.strictEqual(v[0].kind, 'ai');
  });

  await test('moteur : vol en cours créé en l’air à la bonne position', async () => {
    const sim = fakeSim(); const e = mkEngine(sim, { radiusNm: 150 });
    e.setFlights([flight('AFR10', 0)]);
    await e.tick(T0 + 20 * 60000, user, 1000); // 1/4 du vol
    assert.strictEqual(sim.created.length, 1);
    assert.strictEqual(sim.created[0].kind, 'enroute');
    assert(Math.abs(sim.created[0].frac - 0.25) < 0.01);
    assert(sim.created[0].title.startsWith('FSLTL_A320_AFR'));
  });

  await test('moteur : hors du rayon rien n’est créé, et trop loin on retire', async () => {
    const sim = fakeSim(); const e = mkEngine(sim, { radiusNm: 30 });
    e.setFlights([flight('AFR11', 0)]);
    await e.tick(T0 + 40 * 60000, user, 1000); // au milieu, loin du pilote
    assert.strictEqual(sim.created.length, 0);
    const e2 = mkEngine(sim, { radiusNm: 30 });
    e2.setFlights([flight('AFR12', 600)]);
    await e2.tick(T0 + 570 * 60000, user, 1000);
    assert.strictEqual(sim.created.length, 1);
    await e2.tick(T0 + 571 * 60000, { lat: 45, lon: 3 }, 2000); // le pilote est parti loin
    assert.strictEqual(sim.removed.length, 1);
  });

  await test('moteur : maximum d’avions, LAT en priorité, 2 créations par tour', async () => {
    const sim = fakeSim(); const e = mkEngine(sim, { maxAi: 3 });
    e.setFlights([flight('AFR1', 600), flight('AFR2', 600), flight('LAT3', 610), flight('AFR4', 600)]);
    await e.tick(T0 + 580 * 60000, user, 1000);
    assert.strictEqual(sim.created.length, 2);
    assert.strictEqual(sim.created[0].tail, 'LAT3');
    await e.tick(T0 + 580 * 60000, user, 2000);
    assert.strictEqual(sim.created.length, 3, 'pas plus que le maximum');
  });

  await test('moteur : vol pris par un pilote, pas d’IA', async () => {
    const sim = fakeSim(); const e = mkEngine(sim);
    e.setFlights([flight('LAT1204', 600)]); e.setBooked(['lat1204']);
    const v = await e.tick(T0 + 570 * 60000, user, 1000);
    assert.strictEqual(sim.created.length, 0);
    assert.strictEqual(v[0].kind, 'booked');
  });

  await test('moteur : avion bloqué retiré, modèle manquant signalé', async () => {
    const sim = fakeSim(); const e = mkEngine(sim, { stuckMin: 5 });
    e.setFlights([flight('AFR20', 600)]);
    await e.tick(T0 + 570 * 60000, user, 0);
    await e.tick(T0 + 595 * 60000, user, 60000);              // plan donné
    await e.tick(T0 + 610 * 60000, user, 60000 + 16 * 60000); // toujours immobile 16 min plus tard
    assert.strictEqual(sim.removed.length, 1);
    const sim2 = fakeSim(); sim2.failTitle = 'FSLTL_A320_ZZZZ-Generic';
    const e2 = mkEngine(sim2);
    e2.setFlights([flight('XXX1', 600)]);
    const v = await e2.tick(T0 + 570 * 60000, user, 1000);
    assert.strictEqual(v[0].kind, 'error');
    assert(/introuvable/.test(v[0].status));
  });

  await test('moteur : arrivé et garé, puis retiré', async () => {
    const sim = fakeSim(); const e = mkEngine(sim, { radiusNm: 400 });
    const f = flight('AFR30', 0);
    e.setFlights([f]);
    await e.tick(T0 + 40 * 60000, user, 0);
    const o = sim.created[0].o;
    sim.live.set(o, { lat: LFML.lat, lon: LFML.lon, alt: 70, gs: 0, onGround: true });
    await e.tick(f.arr + 2 * 60000, user, 60000);
    assert.strictEqual(sim.removed.length, 0);
    await e.tick(f.arr + 10 * 60000, user, 60000 + 7 * 60000);
    assert.strictEqual(sim.removed.length, 1);
  });

  await test('moteur : densité des vols', () => {
    const e = mkEngine(fakeSim(), { density: 30 });
    const l = []; for (let i = 0; i < 400; i++) l.push(flight('AFR' + i, 0));
    const kept = l.filter((f) => e.kept(f)).length;
    assert(kept > 80 && kept < 160, 'environ 30 % gardés : ' + kept);
    assert(e.kept(flight('LAT1', 0)), 'les vols LAT sont toujours gardés');
    e.setSettings({ others: false });
    assert(!e.kept(flight('AFR1', 0)));
  });

  console.log('\n' + n + ' tests réussis');
})().catch((e) => { console.error(e); process.exit(1); });
