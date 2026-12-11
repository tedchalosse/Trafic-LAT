'use strict';
// Interface de Trafic LAT : affiche l'état envoyé par le programme principal toutes les 5 secondes.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hm = (t) => t ? new Date(t).toISOString().slice(11, 16) : '--:--';
let S = null;
let selected = null;
let formLoaded = false;

// ---------- onglets ----------
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.page').forEach((p) => { p.hidden = p.id !== b.dataset.tab; });
  if (b.dataset.tab === 'modeles') loadModels();
  if (b.dataset.tab === 'carte') drawMap();
}));

function statusCell(f) { return `<span class="s-${esc(f.kind)}">${esc(f.status)}</span>`; }

function render(s) {
  S = s;
  const on = s.sim.connected;
  $('simDot').classList.toggle('on', on);
  $('simText').textContent = on ? 'MSFS 2024 connecté' : 'MSFS 2024 : en attente du simulateur…';
  $('progPill').textContent = s.program.source === 'serveur' ? 'Programme synchronisé · ' + hm(s.program.at) : 'Programme intégré';
  const t = s.sim.user ? s.sim.user.simTime : Date.now();
  $('clock').textContent = new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', timeZone: 'UTC' }) + ' · ' + hm(t) + ' UTC' + (s.sim.user ? '' : ' (PC)');

  const lat = s.flights.filter((f) => f.lat), oth = s.flights.filter((f) => !f.lat);
  $('cLat').textContent = s.counts.lat + (s.counts.lat > 1 ? ' avions IA dans le simu' : ' avion IA dans le simu');
  $('cBooked').textContent = s.counts.booked + (s.counts.booked > 1 ? ' vols pris par un pilote' : ' vol pris par un pilote');
  $('cOthers').textContent = s.counts.others + (s.counts.others > 1 ? ' avions dans le simu' : ' avion dans le simu');
  $('tLat').innerHTML = lat.length ? lat.map((f) => `<tr class="${f.kind === 'booked' ? 'booked' : ''}"><td class="cs">${esc(f.callsign)}</td><td>${esc(f.from)} → ${esc(f.to)}</td><td>${hm(f.dep)}</td><td>${hm(f.arr)}</td><td>${esc(f.typeName)}</td><td>${statusCell(f)}</td></tr>`).join('')
    : `<tr class="empty"><td colspan="6">${on ? 'Aucun vol Les Ailes Tricolores dans les 6 prochaines heures.' : 'Lancez MSFS 2024 et chargez un vol : les avions apparaîtront ici.'}</td></tr>`;
  let othMsg = 'Aucun vol pour le moment.';
  if (!s.others.enabled) othMsg = 'Vols des autres compagnies désactivés (Réglages).';
  else if (!s.others.configured) othMsg = 'Ajoutez votre compte OpenSky gratuit dans les Réglages pour charger les horaires réels.';
  else if (s.others.error) othMsg = s.others.error;
  else if (!s.others.airports.length) othMsg = 'Aucun grand aéroport dans votre rayon : ajoutez-en dans les Réglages.';
  $('tOthers').innerHTML = oth.length ? oth.slice(0, 150).map((f) => `<tr><td class="cs">${esc(f.callsign)}</td><td>${esc(f.airlineName || f.airline)}</td><td>${esc(f.from)} → ${esc(f.to)}</td><td>${hm(f.dep)}</td><td>${hm(f.arr)}</td><td>${esc(f.type || '…')}</td><td>${statusCell(f)}</td></tr>`).join('')
    : `<tr class="empty"><td colspan="7">${esc(othMsg)}</td></tr>`;
  $('othersFoot').textContent = 'Horaires : vrais vols du même jour la semaine dernière (OpenSky)' + (s.others.airports.length ? ' · aéroports : ' + s.others.airports.join(', ') : '') + '.';

  const near = s.flights.filter((f) => f.kind === 'ai' && f.dist != null).sort((a, b) => a.dist - b.dist).slice(0, 6);
  $('near').innerHTML = near.length ? near.map((f) => `<div><span><b>${esc(f.callsign)}</b> · ${esc(f.status)}</span><span class="small">${f.dist} NM</span></div>`).join('') : '<div class="small">Aucun avion IA pour l’instant.</div>';
  $('me').textContent = s.sim.user ? 'Votre position : ' + s.sim.user.lat.toFixed(3) + ', ' + s.sim.user.lon.toFixed(3) : 'Position : —';

  $('runBtn').textContent = s.running ? 'Arrêter le trafic' : 'Lancer le trafic';
  $('runBtn').className = 'btn ' + (s.running ? 'red' : 'green');
  $('fsltlState').textContent = s.fsltl.found ? 'FSLTL trouvé dans le dossier Community' : 'FSLTL introuvable : choisissez le dossier Community';
  $('fsltlState').className = 'ok ' + (s.fsltl.found ? 'yes' : 'no');
  $('fsltlCount').textContent = s.fsltl.count.liveries || 0;
  $('sProg').textContent = s.program.source === 'serveur' ? 'Synchronisé avec le serveur' : 'Programme intégré';
  $('sFsltl').textContent = $('fsltlState').textContent; $('sFsltl').className = $('fsltlState').className;
  $('log').textContent = s.log.join('\n');
  quick(s.settings);
  if (!formLoaded) fillForm(s.settings);
  if (!$('carte').hidden) drawMap();
  if (selected) showDetail();
}

// ---------- réglages ----------
function setSel(el, v) { const o = [...el.options].find((x) => +x.value === +v || x.text === String(v)); if (o) el.value = o.value; }
function quick(st) {
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('.side')) return;
  setSel($('qRadius'), st.radiusNm); setSel($('qMax'), st.maxAi); setSel($('qDensity'), st.density);
  $('qOthers').checked = st.others; $('qBooked').checked = st.skipBooked;
}
function fillForm(st) {
  formLoaded = true;
  $('sRadius').value = st.radiusNm; $('sMax').value = st.maxAi; $('sDensity').value = st.density; $('sStuck').value = st.stuckMin;
  $('sOthers').checked = st.others; $('sBooked').checked = st.skipBooked;
  $('sId').value = st.openskyId || ''; $('sSecret').value = st.openskySecret || ''; $('sExtra').value = st.extraAirports || '';
  $('sCommunity').value = st.community || '';
  $('latA320').value = (st.latTitles && st.latTitles.A320) || ''; $('latB77W').value = (st.latTitles && st.latTitles.B77W) || '';
}
async function saveQuick() {
  render(await window.api.save({ radiusNm: +$('qRadius').value, maxAi: +$('qMax').value, density: +$('qDensity').value, others: $('qOthers').checked, skipBooked: $('qBooked').checked }));
  formLoaded = false;
}
['qRadius', 'qMax', 'qDensity', 'qOthers', 'qBooked'].forEach((id) => $(id).addEventListener('change', saveQuick));
$('runBtn').addEventListener('click', async () => render(await window.api.run(!(S && S.running))));
$('save').addEventListener('click', async () => {
  const s = await window.api.save({
    radiusNm: +$('sRadius').value, maxAi: +$('sMax').value, density: +$('sDensity').value, stuckMin: +$('sStuck').value,
    others: $('sOthers').checked, skipBooked: $('sBooked').checked, openskyId: $('sId').value, openskySecret: $('sSecret').value, extraAirports: $('sExtra').value
  });
  formLoaded = false; render(s);
  $('saved').textContent = 'Réglages enregistrés.'; setTimeout(() => { $('saved').textContent = ''; }, 3000);
});
$('browse').addEventListener('click', async () => { const d = await window.api.browse(); if (d) { $('sCommunity').value = d; render(await window.api.state()); } });

// ---------- modèles ----------
async function loadModels() {
  const m = await window.api.models();
  $('mState').textContent = m.fsltl.found ? 'Trouvé dans le dossier Community' : 'Introuvable';
  $('mState').className = 'ok ' + (m.fsltl.found ? 'yes' : 'no');
  $('mTypes').textContent = m.fsltl.count.types; $('mLiv').textContent = m.fsltl.count.liveries;
  $('mDir').textContent = m.fsltl.community ? 'Dossier : ' + m.fsltl.community : 'Dossier Community non trouvé : choisissez-le dans les Réglages.';
  $('tModels').innerHTML = m.rows.length ? m.rows.map((r) => `<tr><td class="cs">${esc(r.airline)}</td><td>${esc(r.type)}</td><td>${esc(r.title || '—')}</td><td>${!r.title ? '<span class="s-error">Aucun modèle</span>' : r.livery ? '<span class="s-ai" style="color:#17663A">Livrée trouvée</span>' : '<span class="s-error">Livrée générique</span>'}</td></tr>`).join('')
    : '<tr class="empty"><td colspan="4">Les modèles s’afficheront quand des vols seront chargés.</td></tr>';
}
$('rescan').addEventListener('click', async () => { await window.api.rescan(); loadModels(); });
$('saveLat').addEventListener('click', async () => { render(await window.api.save({ latTitles: { A320: $('latA320').value, B77W: $('latB77W').value } })); loadModels(); });

// ---------- carte ----------
let hits = [];
function drawMap() {
  const cv = $('map');
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  const dpr = window.devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  const c = cv.getContext('2d'); c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  hits = [];
  if (!S || !S.sim.user) { c.fillStyle = '#4A5468'; c.font = '15px Segoe UI'; c.textAlign = 'center'; c.fillText('En attente de MSFS 2024…', w / 2, h / 2); return; }
  const u = S.sim.user, R = S.settings.radiusNm;
  const scale = (Math.min(w, h) / 2 - 30) / (R * 1.3); // pixels par NM
  const px = (p) => {
    const dy = (p.lat - u.lat) * 60, dx = (p.lon - u.lon) * 60 * Math.cos(u.lat * Math.PI / 180);
    return [w / 2 + dx * scale, h / 2 - dy * scale];
  };
  c.strokeStyle = '#9FB3CF'; c.setLineDash([6, 6]); c.lineWidth = 1.5;
  c.beginPath(); c.arc(w / 2, h / 2, R * scale, 0, Math.PI * 2); c.stroke(); c.setLineDash([]);
  c.fillStyle = '#4A5468'; c.font = '11px Segoe UI'; c.textAlign = 'center'; c.fillText('rayon ' + R + ' NM', w / 2, h / 2 - R * scale - 6);
  for (const f of S.flights) {
    if (!f.pos || f.kind !== 'ai') continue;
    const [x, y] = px(f.pos);
    if (x < -20 || y < -20 || x > w + 20 || y > h + 20) continue;
    const col = f.lat ? '#D6283B' : '#2F5BA8';
    c.fillStyle = col; c.beginPath(); c.arc(x, y, selected === f.id ? 8 : 6, 0, Math.PI * 2); c.fill();
    const label = f.callsign + (f.alt != null && f.status.startsWith('En vol') ? ' · ' + f.status.split('· ')[1] : '');
    c.font = (f.lat ? '600 ' : '') + '12px Segoe UI'; c.textAlign = 'left';
    const tw = c.measureText(label).width;
    c.fillStyle = 'rgba(255,255,255,.92)'; c.fillRect(x + 9, y - 9, tw + 10, 18);
    c.fillStyle = '#1A2233'; c.fillText(label, x + 14, y + 4);
    hits.push({ id: f.id, x, y });
  }
  c.fillStyle = '#fff'; c.strokeStyle = '#0F2547'; c.lineWidth = 3;
  c.beginPath(); c.arc(w / 2, h / 2, 7, 0, Math.PI * 2); c.fill(); c.stroke();
}
$('map').addEventListener('click', (e) => {
  const r = $('map').getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  const h = hits.map((p) => Object.assign(p, { d: Math.hypot(p.x - x, p.y - y) })).sort((a, b) => a.d - b.d)[0];
  selected = h && h.d < 25 ? h.id : null;
  showDetail(); drawMap();
});
window.addEventListener('resize', () => { if (!$('carte').hidden) drawMap(); });
function showDetail() {
  const f = S && S.flights.find((x) => x.id === selected);
  if (!f) { $('detail').innerHTML = '<p class="small">Cliquez sur un avion de la carte pour voir son vol.</p>'; return; }
  $('detail').innerHTML = `
    <div><div class="small" style="color:#A3182A;font-weight:600;text-transform:uppercase">Vol sélectionné</div>
    <h1 style="margin-top:4px">${esc(f.callsign)}</h1><p>${esc(f.from)} → ${esc(f.to)} · ${esc(f.typeName || f.type)}</p></div>
    <div class="kv"><div><span>Départ prévu</span><b>${hm(f.dep)} UTC</b></div><div><span>Arrivée prévue</span><b>${hm(f.arr)} UTC</b></div>
    <div><span>Altitude</span><b>${f.alt != null ? Math.round(f.alt) + ' ft' : '—'}</b></div><div><span>Croisière</span><b>${f.cruise ? 'FL' + Math.round(f.cruise / 100) : '—'}</b></div></div>
    <div class="row"><span>Statut</span><b>${esc(f.status)}</b></div>
    <div class="row"><span>Distance</span><b>${f.dist != null ? f.dist + ' NM' : '—'}</b></div>
    <div class="col"><span class="small">Modèle FSLTL</span><b style="white-space:normal">${esc(f.title || '—')}</b></div>
    <p class="small">Géré par l'IA du simulateur : repoussage, roulage, vol et arrivée.</p>`;
}

// ---------- démarrage ----------
window.api.onState(render);
window.api.onUpdate(() => { $('update').hidden = false; });
$('updBtn').addEventListener('click', () => window.api.installUpdate());
window.api.state().then(render);
