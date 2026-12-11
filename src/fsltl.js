'use strict';
// Modèles d'avions du trafic FSLTL : on lit ses règles (fichiers .vmr dans le dossier Community)
// qui disent quel modèle et quelle livrée utiliser pour une compagnie (préfixe de l'indicatif) et un type d'avion.
const fs = require('fs');
const path = require('path');

// Équivalences quand FSLTL n'a pas exactement le type demandé
const SIMILAR = {
  A20N: ['A320', 'A321'], A21N: ['A321', 'A20N', 'A320'], A321: ['A21N', 'A320'], A320: ['A20N', 'A319', 'A321'], A319: ['A320', 'A318'],
  A318: ['A319', 'A320'], A19N: ['A319', 'A320'], BCS3: ['BCS1', 'A319'], BCS1: ['BCS3', 'A319'],
  B738: ['B38M', 'B737', 'B739'], B38M: ['B738', 'B39M'], B737: ['B738', 'B736'], B739: ['B738', 'B39M'], B39M: ['B38M', 'B739'],
  B77W: ['B77L', 'B772', 'B789'], B77L: ['B77W', 'B772'], B772: ['B77W', 'B77L'], B788: ['B789', 'B78X'], B789: ['B788', 'B78X'], B78X: ['B789'],
  A332: ['A333', 'A339'], A333: ['A332', 'A339'], A339: ['A333'], A359: ['A35K', 'A333'], A35K: ['A359'], A388: ['B748', 'B77W'],
  B748: ['B744', 'A388'], B744: ['B748'], B763: ['B764', 'B762'], B752: ['B753', 'B763'], E190: ['E195', 'E175'], E195: ['E190'], E175: ['E170', 'E190'],
  CRJ9: ['CRJ7', 'E175'], CRJ7: ['CRJ9', 'CRJ2'], AT76: ['AT75', 'DH8D'], DH8D: ['AT76'], B77F: ['B77L', 'B77W'], MD11: ['B77L', 'A333']
};

function attr(tag, name) {
  const m = new RegExp('\\b' + name + '\\s*=\\s*"([^"]*)"', 'i').exec(tag);
  return m ? m[1].trim() : '';
}

// Lit le texte d'un fichier .vmr → liste de règles { prefix, type, models: [titres] }
function parseVmr(text) {
  const rules = [];
  const re = /<ModelMatchRule\b[^>]*\/?>/gi;
  let m;
  while ((m = re.exec(text))) {
    const tag = m[0];
    const type = attr(tag, 'TypeCode').toUpperCase();
    const models = attr(tag, 'ModelName').split('//').map((s) => s.trim()).filter(Boolean);
    if (!type || !models.length) continue;
    rules.push({ prefix: attr(tag, 'CallsignPrefix').toUpperCase(), type, models });
  }
  return rules;
}

// petit hachage stable : un même vol garde toujours la même livrée
function hash(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }

class Models {
  constructor(rules) { this.load(rules || []); }
  load(rules) {
    this.rules = rules;
    this.byKey = new Map(); this.byType = new Map(); this.generic = new Map();
    for (const r of rules) {
      const k = r.prefix + '|' + r.type;
      this.byKey.set(k, (this.byKey.get(k) || []).concat(r.models));
      this.byType.set(r.type, (this.byType.get(r.type) || []).concat(r.models));
      if (!r.prefix) this.generic.set(r.type, (this.generic.get(r.type) || []).concat(r.models));
    }
  }
  get count() { return { rules: this.rules.length, types: this.byType.size, liveries: new Set(this.rules.flatMap((r) => r.models)).size }; }

  // → { title, exact: true si la vraie livrée de la compagnie existe, type utilisé } ou null
  pick(airline, type, seed) {
    const T = String(type || '').toUpperCase(), A = String(airline || '').toUpperCase();
    const types = [T].concat(SIMILAR[T] || []);
    const choose = (list) => list[hash(seed || A + T) % list.length];
    for (const t of types) { const l = this.byKey.get(A + '|' + t); if (l && l.length) return { title: choose(l), exact: t === T, livery: true, type: t }; }
    for (const t of types) { const l = this.generic.get(t); if (l && l.length) return { title: choose(l), exact: false, livery: false, type: t }; }
    for (const t of types) { const l = this.byType.get(t); if (l && l.length) return { title: choose(l), exact: false, livery: false, type: t }; }
    return null;
  }
  // type d'avion le plus courant chez une compagnie (quand le vrai type est inconnu)
  usualType(airline) {
    const A = String(airline || '').toUpperCase();
    const counts = {};
    for (const r of this.rules) if (r.prefix === A) counts[r.type] = (counts[r.type] || 0) + r.models.length;
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return best ? best[0] : null;
  }
}

// Cherche FSLTL dans le dossier Community : dossiers « fsltl… » puis fichiers .vmr (pas trop profond)
function findVmr(community) {
  const out = [];
  let tops = [];
  try { tops = fs.readdirSync(community, { withFileTypes: true }); } catch (e) { return out; }
  const walk = (dir, depth) => {
    let items = [];
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isFile() && /\.vmr$/i.test(it.name)) out.push(p);
      else if ((it.isDirectory() || it.isSymbolicLink()) && depth < 3 && !/^(SimObjects|texture|model|scenery)$/i.test(it.name)) walk(p, depth + 1);
    }
  };
  for (const t of tops) if (/fsltl/i.test(t.name)) walk(path.join(community, t.name), 0);
  return out;
}

function loadFromCommunity(community) {
  const files = findVmr(community);
  const rules = [];
  for (const f of files) { try { rules.push(...parseVmr(fs.readFileSync(f, 'utf8'))); } catch (e) { /* fichier illisible */ } }
  return { found: files.length > 0, files, models: new Models(rules) };
}

// Dossier Community de MSFS 2024 : lu dans UserCfg.opt (version Microsoft Store ou Steam)
function guessCommunity(env) {
  const e = env || process.env;
  const cands = [];
  if (e.LOCALAPPDATA) cands.push(path.join(e.LOCALAPPDATA, 'Packages', 'Microsoft.Limitless_8wekyb3d8bbwe', 'LocalCache', 'UserCfg.opt'));
  if (e.APPDATA) cands.push(path.join(e.APPDATA, 'Microsoft Flight Simulator 2024', 'UserCfg.opt'));
  for (const c of cands) {
    try {
      const m = /InstalledPackagesPath\s+"([^"]+)"/.exec(fs.readFileSync(c, 'utf8'));
      if (m) return path.join(m[1], 'Community');
    } catch (err) { /* pas cette version */ }
  }
  return '';
}

module.exports = { parseVmr, Models, findVmr, loadFromCommunity, guessCommunity, SIMILAR };
