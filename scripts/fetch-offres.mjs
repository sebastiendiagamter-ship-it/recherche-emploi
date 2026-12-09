// Récupère les offres d'emploi France Travail selon config.json
// et écrit data/offres.json (lu par l'appli).
// Lancé chaque matin par GitHub Actions. Node 20+ (fetch natif), aucune dépendance.
//
// Variables d'environnement (secrets GitHub) :
//   FT_CLIENT_ID, FT_CLIENT_SECRET  -> identifiants de l'application créée sur francetravail.io

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const TOKEN_URL = 'https://entreprise.francetravail.fr/connexion/oauth2/access_token?realm=%2Fpartenaire';
const SEARCH_URL = 'https://api.francetravail.io/partenaire/offresdemploi/v2/offres/search';
const PAGE = 150;          // taille max d'une page
const MAX_INDEX = 1149;    // l'API ne renvoie pas au-delà du 1150e résultat d'une requête
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { FT_CLIENT_ID, FT_CLIENT_SECRET } = process.env;
if (!FT_CLIENT_ID || !FT_CLIENT_SECRET) {
  console.error('FT_CLIENT_ID / FT_CLIENT_SECRET manquants (secrets GitHub).');
  process.exit(1);
}

const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));

async function getToken() {
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: FT_CLIENT_ID,
    client_secret: FT_CLIENT_SECRET,
    scope: 'api_offresdemploiv2 o2dsoffre',
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) throw new Error(`Jeton refusé (${res.status}) : ${await res.text()}`);
  return (await res.json()).access_token;
}

async function search(token, params) {
  const out = [];
  for (let start = 0; start <= MAX_INDEX; start += PAGE) {
    const end = Math.min(start + PAGE - 1, MAX_INDEX);
    const qs = new URLSearchParams({ ...params, range: `${start}-${end}` });
    let res;
    for (let essai = 0; essai < 4; essai++) {
      res = await fetch(`${SEARCH_URL}?${qs}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      if (res.status !== 429) break;
      await sleep(1500 * (essai + 1));
    }
    if (res.status === 204) break;                       // aucun résultat
    if (!res.ok) throw new Error(`Recherche ${qs} : ${res.status} ${await res.text()}`);
    const data = await res.json();
    const lot = data.resultats || [];
    out.push(...lot);
    // Content-Range: offres 0-149/2345
    const total = Number((res.headers.get('content-range') || '').split('/')[1] || 0);
    if (lot.length < PAGE || (total && end + 1 >= total)) break;
    await sleep(350);
  }
  return out;
}

// Coordonnées manquantes : centre de la commune via geo.api.gouv.fr
const cacheCommunes = new Map();
async function centreCommune(code) {
  if (!code) return null;
  if (cacheCommunes.has(code)) return cacheCommunes.get(code);
  let centre = null;
  try {
    const r = await fetch(`https://geo.api.gouv.fr/communes/${code}?fields=centre`);
    if (r.ok) {
      const j = await r.json();
      const [lng, lat] = j.centre?.coordinates || [];
      if (lat && lng) centre = { lat, lng };
    }
  } catch { /* on laisse sans coordonnées */ }
  cacheCommunes.set(code, centre);
  return centre;
}

function urlOffre(o) {
  return o.origineOffre?.urlOrigine
    || `https://candidat.francetravail.fr/offres/recherche/detail/${o.id}`;
}

async function simplifier(o) {
  let lat = Number(o.lieuTravail?.latitude);
  let lng = Number(o.lieuTravail?.longitude);
  if (!lat || !lng) {
    const c = await centreCommune(o.lieuTravail?.commune);
    if (c) ({ lat, lng } = c);
  }
  return {
    id: o.id,
    source: 'France Travail',
    intitule: o.intitule,
    description: o.description || '',
    entreprise: o.entreprise?.nom || '',
    entrepriseDescription: o.entreprise?.description || '',
    entrepriseUrl: o.entreprise?.url || '',
    lieu: o.lieuTravail?.libelle || '',
    codePostal: o.lieuTravail?.codePostal || '',
    lat: lat || null,
    lng: lng || null,
    typeContrat: o.typeContrat || '',
    typeContratLibelle: o.typeContratLibelle || '',
    dureeTravail: o.dureeTravailLibelleConverti || o.dureeTravailLibelle || '',
    salaire: o.salaire?.libelle || o.salaire?.commentaire || '',
    experience: o.experienceLibelle || '',
    metier: o.appellationlibelle || o.romeLibelle || '',
    dateCreation: o.dateCreation,
    dateActualisation: o.dateActualisation || o.dateCreation,
    url: urlOffre(o),
  };
}

const token = await getToken();
const base = { publieeDepuis: String(config.publieeDepuis || 31) };
if (config.typesContrat?.length) base.typeContrat = config.typesContrat.join(',');

const requetes = [];
const demo = !(config.motsCles?.length || config.codesROME?.length);
for (const dep of config.departements || ['33']) {
  if (demo) {
    requetes.push({ ...base, departement: dep, publieeDepuis: '1' });
    continue;
  }
  for (const mc of config.motsCles || []) {
    // Les mots d'une expression doivent tous être présents : on les sépare par des virgules
    const mots = mc.split(/\s+/).filter((m) => m.length > 1).join(',');
    if (mots) requetes.push({ ...base, departement: dep, motsCles: mots });
  }
  if (config.codesROME?.length) {
    requetes.push({ ...base, departement: dep, codeROME: config.codesROME.join(',') });
  }
}

const parId = new Map();
for (const p of requetes) {
  const res = await search(token, p);
  console.log(`${JSON.stringify(p)} -> ${res.length} offres`);
  for (const o of res) parId.set(o.id, o);
  await sleep(350);
}

const offres = [];
for (const o of parId.values()) offres.push(await simplifier(o));
offres.sort((a, b) => (b.dateCreation || '').localeCompare(a.dateCreation || ''));

await mkdir(new URL('../data/', import.meta.url), { recursive: true });
await writeFile(
  new URL('../data/offres.json', import.meta.url),
  JSON.stringify({ genere: new Date().toISOString(), demo, nombre: offres.length, offres }, null, 1),
);
console.log(`${offres.length} offres écrites dans data/offres.json${demo ? ' (mode démonstration : métier non renseigné)' : ''}`);
