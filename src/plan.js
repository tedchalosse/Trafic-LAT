'use strict';
// Plans de vol au format de MSFS (.PLN) donnés aux avions IA.
// La route suit le grand cercle avec des points intermédiaires ; l'IA du simulateur s'occupe
// du repoussage, du roulage, du décollage, de l'atterrissage et du roulage jusqu'au parking.
const fs = require('fs');
const path = require('path');
const geo = require('./geo');

// niveau de croisière réaliste selon la distance (pieds), arrondi au niveau impair/pair selon le sens
function cruiseFeet(distNm, track) {
  let fl;
  if (distNm < 120) fl = 160;
  else if (distNm < 250) fl = 260;
  else if (distNm < 450) fl = 340;
  else if (distNm < 2000) fl = 370;
  else fl = 380;
  // règle semi-circulaire : vers l'est niveaux impairs (FL370), vers l'ouest pairs (FL360)
  const east = track != null ? track < 180 : true;
  const odd = Math.round(fl / 10) % 2 === 1;
  if (east && !odd) fl -= 10;
  if (!east && odd) fl -= 10;
  return fl * 100;
}

// N49° 0' 34.92",E2° 32' 52.44",+000392.00
function dms(v, pos, neg) {
  const h = v >= 0 ? pos : neg;
  const a = Math.abs(v);
  const d = Math.floor(a);
  const mf = (a - d) * 60;
  const m = Math.floor(mf);
  const s = (mf - m) * 60;
  return `${h}${d}° ${m}' ${s.toFixed(2)}"`;
}
function lla(p, altFt) {
  const alt = (altFt >= 0 ? '+' : '-') + String(Math.abs(altFt || 0).toFixed(2)).padStart(9, '0');
  return `${dms(p.lat, 'N', 'S')},${dms(p.lon, 'E', 'W')},${alt}`;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Points intermédiaires tous les ~stepNm (au plus 40), sans compter les aéroports
function waypoints(a, b, stepNm) {
  const d = geo.nm(a, b);
  const n = Math.min(40, Math.max(0, Math.floor(d / (stepNm || 250)) - 1));
  const out = [];
  for (let i = 1; i <= n; i++) out.push(geo.along(a, b, i / (n + 1)));
  return out;
}

// dep / arr : { icao, name, lat, lon, alt }
function build(dep, arr) {
  const dist = geo.nm(dep, arr);
  const cruise = cruiseFeet(dist, geo.bearing(dep, arr));
  const wps = waypoints(dep, arr, 250);
  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<SimBase.Document Type="AceXML" version="1,0">');
  lines.push('    <Descr>AceXML Document</Descr>');
  lines.push('    <FlightPlan.FlightPlan>');
  lines.push(`        <Title>${esc(dep.icao)} to ${esc(arr.icao)}</Title>`);
  lines.push('        <FPType>IFR</FPType>');
  lines.push('        <RouteType>HighAlt</RouteType>');
  lines.push(`        <CruisingAlt>${cruise}</CruisingAlt>`);
  lines.push(`        <DepartureID>${esc(dep.icao)}</DepartureID>`);
  lines.push(`        <DepartureLLA>${lla(dep, dep.alt || 0)}</DepartureLLA>`);
  lines.push(`        <DestinationID>${esc(arr.icao)}</DestinationID>`);
  lines.push(`        <DestinationLLA>${lla(arr, arr.alt || 0)}</DestinationLLA>`);
  lines.push(`        <Descr>${esc(dep.icao)}, ${esc(arr.icao)}</Descr>`);
  lines.push(`        <DepartureName>${esc(dep.name || dep.icao)}</DepartureName>`);
  lines.push(`        <DestinationName>${esc(arr.name || arr.icao)}</DestinationName>`);
  lines.push('        <AppVersion>');
  lines.push('            <AppVersionMajor>11</AppVersionMajor>');
  lines.push('            <AppVersionBuild>282174</AppVersionBuild>');
  lines.push('        </AppVersion>');
  const ap = (p) => {
    lines.push(`        <ATCWaypoint id="${esc(p.icao)}">`);
    lines.push('            <ATCWaypointType>Airport</ATCWaypointType>');
    lines.push(`            <WorldPosition>${lla(p, p.alt || 0)}</WorldPosition>`);
    lines.push(`            <ICAO><ICAOIdent>${esc(p.icao)}</ICAOIdent></ICAO>`);
    lines.push('        </ATCWaypoint>');
  };
  ap(dep);
  wps.forEach((w, i) => {
    lines.push(`        <ATCWaypoint id="WP${String(i + 1).padStart(2, '0')}">`);
    lines.push('            <ATCWaypointType>User</ATCWaypointType>');
    lines.push(`            <WorldPosition>${lla(w, cruise)}</WorldPosition>`);
    lines.push('        </ATCWaypoint>');
  });
  ap(arr);
  lines.push('    </FlightPlan.FlightPlan>');
  lines.push('</SimBase.Document>');
  return { xml: lines.join('\r\n') + '\r\n', cruise, distNm: dist, waypoints: wps.length };
}

// Écrit le plan dans le dossier donné ; renvoie le chemin SANS « .pln » (format attendu par SimConnect)
function write(dir, name, dep, arr) {
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, name.replace(/[^A-Za-z0-9_-]/g, '_'));
  const p = build(dep, arr);
  fs.writeFileSync(base + '.pln', p.xml, 'utf8');
  return Object.assign({ path: base }, p);
}

module.exports = { build, write, cruiseFeet, lla, waypoints };
