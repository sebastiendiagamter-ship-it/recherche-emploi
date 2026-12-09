// Récupère les offres d'emploi selon config.json et écrit data/offres.json (lu par l'appli).
// Lancé chaque matin par GitHub Actions. Node 20+ (fetch natif), aucune dépendance.
//
// Sources :
//   - EURES (portail officiel de l'Union européenne, sans clé) : offres publiées en France par
//     France Travail et ses partenaires, filtrées sur la Gironde -> source principale
// Sources facultatives (utilisées si leurs secrets GitHub sont présents) :
//   - Adzuna (source principale)  : ADZUNA_APP_ID, ADZUNA_APP_KEY  -> developer.adzuna.com
//   - France Travail (facultatif) : FT_CLIENT_ID, FT_CLIENT_SECRET -> francetravail.io
//   - La Bonne Boîte (mêmes identifiants France Travail) : entreprises à fort potentiel
//     d'embauche dans les 6 mois -> data/entreprises.json (candidatures spontanées)
//     L'API « Offres d'emploi » n'est plus en libre-service : sans habilitation, cette source
//     est simplement ignorée.
// Si aucune source ne répond, le fichier existant est conservé.

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sansHtml = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+\n/g, '\n').trim();
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const motsCles = (config.motsCles || []).filter(Boolean);
const demo = !(motsCles.length || config.codesROME?.length);
const joursMax = Number(config.publieeDepuis || 31);

/* ================= ADZUNA ================= */
async function adzuna() {
  const { ADZUNA_APP_ID: id, ADZUNA_APP_KEY: cle } = process.env;
  if (!id || !cle) { console.log('Adzuna : secrets absents, source ignorée.'); return []; }
  const az = { ou: 'Bordeaux', rayonKm: 60, pagesParRecherche: 4, ...(config.adzuna || {}) };
  const recherches = demo ? [{ what: '', pages: 6, jours: 2 }] : motsCles.map((m) => ({ what: m, pages: az.pagesParRecherche, jours: joursMax }));
  const out = [];
  for (const r of recherches) {
    for (let page = 1; page <= r.pages; page++) {
      const qs = new URLSearchParams({
        app_id: id, app_key: cle, results_per_page: '50', where: az.ou, distance: String(az.rayonKm),
        max_days_old: String(r.jours), sort_by: 'date', 'content-type': 'application/json',
      });
      if (r.what) qs.set('what', r.what);
      let res;
      for (let essai = 0; essai < 3; essai++) {
        res = await fetch(`https://api.adzuna.com/v1/api/jobs/fr/search/${page}?${qs}`);
        if (res.status !== 429) break;
        await sleep(10000 * (essai + 1));
      }
      if (!res.ok) throw new Error(`Adzuna ${res.status} : ${(await res.text()).slice(0, 200)}`);
      const lot = (await res.json()).results || [];
      out.push(...lot.map(depuisAdzuna));
      console.log(`Adzuna « ${r.what || 'toutes offres'} » page ${page} : ${lot.length}`);
      if (lot.length < 50) break;
      await sleep(2500); // l'offre gratuite limite le nombre d'appels par minute
    }
  }
  return out;
}
function depuisAdzuna(o) {
  const contrat = { permanent: 'CDI', contract: 'CDD' }[o.contract_type] || '';
  const temps = { full_time: 'Temps plein', part_time: 'Temps partiel' }[o.contract_time] || '';
  let salaire = '';
  if (o.salary_min && !Number(o.salary_is_predicted)) {
    const f = (n) => Math.round(n).toLocaleString('fr-FR');
    salaire = o.salary_max && o.salary_max !== o.salary_min ? `${f(o.salary_min)} à ${f(o.salary_max)} € par an` : `${f(o.salary_min)} € par an`;
  }
  const zone = o.location?.area || [];
  return {
    id: 'AZ' + o.id,
    source: 'Adzuna',
    intitule: sansHtml(o.title),
    description: sansHtml(o.description) + '\n\n(Résumé de l’annonce : le texte complet est sur la page d’origine.)',
    entreprise: sansHtml(o.company?.display_name),
    entrepriseDescription: '',
    entrepriseUrl: '',
    lieu: zone.length ? zone[zone.length - 1] : sansHtml(o.location?.display_name),
    codePostal: '',
    lat: Number(o.latitude) || null,
    lng: Number(o.longitude) || null,
    typeContrat: contrat,
    typeContratLibelle: contrat === 'CDI' ? 'CDI' : contrat ? 'CDD / contrat temporaire' : '',
    dureeTravail: temps,
    salaire,
    experience: '',
    metier: o.category?.label && o.category.label !== 'Unknown' ? o.category.label : '',
    dateCreation: o.created,
    dateActualisation: o.created,
    url: o.redirect_url,
  };
}

/* ================= EURES (portail européen de l'emploi) ================= */
const MOTS_VIDES = new Set(['de', 'des', 'du', 'la', 'le', 'les', 'en', 'et', 'a', 'au', 'aux', 'un', 'une', 'pour', 'dans', 'sur', 'l', 'd', 'h', 'f']);
const motsSignificatifs = (expr) => norm(expr).split(' ').filter((m) => m.length > 2 && !MOTS_VIDES.has(m));
async function eures() {
  if (!motsCles.length) { console.log('EURES : aucun métier dans config.json, source ignorée.'); return []; }
  const eu = { region: 'fri1', departementsNuts: ['FRI12'], pages: 3, ...(config.eures || {}) };
  const limite = Date.now() - joursMax * 864e5;
  const enTete = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'recherche-emploi-perso (usage personnel, 1 passage par jour)' };
  const gardees = new Map();
  for (const expr of motsCles) {
    const mots = motsSignificatifs(expr);
    if (!mots.length) continue;
    for (let page = 1; page <= eu.pages; page++) {
      const corps = {
        resultsPerPage: 50, page, sortSearch: 'MOST_RECENT', keywords: mots.map((k) => ({ keyword: k, specificSearchCode: 'EVERYWHERE' })),
        publicationPeriod: null, occupationUris: [], skillUris: [], requiredExperienceCodes: [], positionScheduleCodes: [], sectorCodes: [],
        educationAndQualificationLevelCodes: [], positionOfferingCodes: [], locationCodes: [eu.region], euresFlagCodes: [], otherBenefitsCodes: [],
        requiredLanguages: [], minNumberPost: null, sessionId: 'recherche-emploi-' + Date.now(),
      };
      const r = await fetch('https://europa.eu/eures/api/jv-searchengine/public/jv-search/search', { method: 'POST', headers: enTete, body: JSON.stringify(corps) });
      if (!r.ok) throw new Error(`EURES ${r.status} : ${(await r.text()).slice(0, 200)}`);
      const j = await r.json();
      const lot = j.jvs || [];
      let recentes = 0;
      for (const x of lot) {
        if ((x.creationDate || 0) < limite) continue;
        recentes++;
        const nuts = (x.locationMap?.FR || []).map((c) => c.toUpperCase());
        if (!nuts.some((c) => eu.departementsNuts.includes(c))) continue;
        // Pertinence : tous les mots dans l'intitulé, ou l'expression entière (mots qui se suivent) dans l'annonce
        const titre = norm(x.title);
        const suite = (t) => ' ' + norm(t).split(' ').filter((m) => m.length > 2 && !MOTS_VIDES.has(m)).join(' ') + ' ';
        const dansTitre = mots.every((m) => titre.includes(m));
        const dansTexte = suite(`${x.title} ${x.description}`).includes(' ' + mots.join(' ') + ' ');
        if (!dansTitre && !dansTexte) continue;
        if (!gardees.has(x.id)) gardees.set(x.id, { brut: x, expr });
      }
      console.log(`EURES « ${expr} » page ${page} : ${lot.length} offres (${j.numberRecords} au total), ${gardees.size} retenues en Gironde`);
      if (lot.length < 50 || recentes === 0) break;
      await sleep(800);
    }
    await sleep(800);
  }
  const out = [];
  for (const { brut } of gardees.values()) {
    let detail = null;
    try {
      const r = await fetch(`https://europa.eu/eures/api/jv-searchengine/public/jv/id/${encodeURIComponent(brut.id)}?lang=fr`, { headers: enTete });
      if (r.ok) detail = await r.json();
    } catch { /* détail facultatif */ }
    await sleep(400);
    out.push(await depuisEures(brut, detail));
  }
  return out;
}
const cacheVilles = new Map();
async function geocoderVille(nom, cp) {
  const cle = `${nom}|${cp || ''}`;
  if (cacheVilles.has(cle)) return cacheVilles.get(cle);
  let res = null;
  try {
    const qs = new URLSearchParams({ fields: 'nom,centre,codesPostaux,codeDepartement', limit: '1', boost: 'population' });
    if (cp) qs.set('codePostal', cp); else qs.set('nom', nom);
    if (!cp) qs.set('codeDepartement', '33');
    const l = await (await fetch(`https://geo.api.gouv.fr/communes?${qs}`)).json();
    const ok = l[0]?.centre && (cp || norm(l[0].nom) === norm(nom));
    if (ok) res = { nom: l[0].nom, lat: l[0].centre.coordinates[1], lng: l[0].centre.coordinates[0] };
  } catch { /* sans coordonnées */ }
  cacheVilles.set(cle, res);
  return res;
}
async function depuisEures(x, d) {
  const p = d ? (d.jvProfiles?.[d.preferredLanguage] || Object.values(d.jvProfiles || {})[0]) : null;
  const titre = sansHtml(p?.title || x.title);
  const description = sansHtml(p?.description || x.description);
  const lieuDetail = p?.locations?.[0] || {};
  // Ville : celle de l'offre, sinon celle écrite dans l'intitulé (« … - Bordeaux (H/F) »)
  let ville = null;
  if (lieuDetail.cityName || lieuDetail.postalCode) ville = await geocoderVille(lieuDetail.cityName || '', lieuDetail.postalCode || '');
  if (!ville) {
    const m = titre.match(/[-–]\s*([A-ZÉÈÀÂÎa-zéèàâêîôûç' -]{3,40}?)\s*(\(|$)/);
    if (m && !/h\/?f|f\/?h/i.test(m[1])) ville = await geocoderVille(m[1].trim());
  }
  const instructions = JSON.stringify(p?.applicationInstructions || '');
  const lienCandidature = (instructions.match(/https?:\/\/[^"\\\s<]+/) || [''])[0].replace('candidat.pole-emploi.fr', 'candidat.francetravail.fr');
  const t = norm(`${titre} ${description}`);
  const contrat = /\bcdi\b/.test(t) ? 'CDI' : /\bcdd\b/.test(t) ? 'CDD' : /interim/.test(t) ? 'MIS' : { directhire: 'CDI', temporary: 'CDD', contract: 'CDD', seasonal: 'SAI' }[p?.positionOfferingCode || x.positionOfferingCode] || '';
  const horaires = [...(p?.positionScheduleCodes || x.positionScheduleCodes || [])];
  const temps = horaires.includes('fulltime') ? 'Temps plein' : horaires.includes('parttime') ? 'Temps partiel' : /temps partiel/.test(t) ? 'Temps partiel' : /temps plein/.test(t) ? 'Temps plein' : '';
  const salaire = (description.match(/(salaire[^.\n]{0,25})?[0-9][0-9\s .,]*\s?(k€|€)[^.\n]{0,40}(brut|an|annuel|mois|mensuel)/i) || [''])[0].trim();
  const entreprise = sansHtml(p?.employer?.name || x.employer?.name || '');
  return {
    id: 'EU' + x.id,
    source: 'EURES',
    intitule: titre,
    description,
    entreprise: /non renseign/i.test(entreprise) ? '' : entreprise,
    entrepriseDescription: sansHtml(p?.employer?.description || ''),
    entrepriseUrl: p?.employer?.website || '',
    lieu: ville?.nom || 'Gironde',
    codePostal: lieuDetail.postalCode || '',
    lat: ville?.lat || null,
    lng: ville?.lng || null,
    zoneLarge: !ville, // ville non précisée : offre en Gironde
    typeContrat: contrat,
    typeContratLibelle: contrat,
    dureeTravail: temps,
    salaire: salaire.length < 90 ? salaire : '',
    experience: p?.requiredYearsOfExperience ? `${p.requiredYearsOfExperience} an(s) d'expérience` : '',
    metier: '',
    dateCreation: new Date(x.creationDate).toISOString(),
    dateActualisation: new Date(x.lastModificationDate || x.creationDate).toISOString(),
    url: lienCandidature || `https://europa.eu/eures/portal/jv-se/jv-details/${encodeURIComponent(x.id)}?lang=fr`,
  };
}

/* ================= FRANCE TRAVAIL (si habilitation) ================= */
async function franceTravail() {
  const { FT_CLIENT_ID, FT_CLIENT_SECRET } = process.env;
  if (!FT_CLIENT_ID || !FT_CLIENT_SECRET) return [];
  const jeton = await fetch('https://entreprise.francetravail.fr/connexion/oauth2/access_token?realm=%2Fpartenaire', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: FT_CLIENT_ID, client_secret: FT_CLIENT_SECRET, scope: 'api_offresdemploiv2 o2dsoffre' }),
  });
  if (!jeton.ok) throw new Error(`jeton refusé (${jeton.status}) : l'application n'est sans doute pas habilitée à l'API Offres d'emploi`);
  const token = (await jeton.json()).access_token;
  const base = { publieeDepuis: String(joursMax) };
  if (config.typesContrat?.length) base.typeContrat = config.typesContrat.join(',');
  const requetes = [];
  for (const dep of config.departements || ['33']) {
    if (demo) { requetes.push({ ...base, departement: dep, publieeDepuis: '1' }); continue; }
    for (const mc of motsCles) {
      const mots = mc.split(/\s+/).filter((m) => m.length > 1).join(',');
      if (mots) requetes.push({ ...base, departement: dep, motsCles: mots });
    }
    if (config.codesROME?.length) requetes.push({ ...base, departement: dep, codeROME: config.codesROME.join(',') });
  }
  const brutes = [];
  for (const p of requetes) {
    for (let debut = 0; debut <= 1149; debut += 150) {
      const fin = Math.min(debut + 149, 1149);
      const r = await fetch(`https://api.francetravail.io/partenaire/offresdemploi/v2/offres/search?${new URLSearchParams({ ...p, range: `${debut}-${fin}` })}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
      if (r.status === 204) break;
      if (!r.ok) throw new Error(`recherche refusée (${r.status})`);
      const lot = (await r.json()).resultats || [];
      brutes.push(...lot);
      const total = Number((r.headers.get('content-range') || '').split('/')[1] || 0);
      if (lot.length < 150 || (total && fin + 1 >= total)) break;
      await sleep(350);
    }
  }
  const out = [];
  for (const o of brutes) {
    let lat = Number(o.lieuTravail?.latitude), lng = Number(o.lieuTravail?.longitude);
    if ((!lat || !lng) && o.lieuTravail?.commune) {
      try {
        const g = await (await fetch(`https://geo.api.gouv.fr/communes/${o.lieuTravail.commune}?fields=centre`)).json();
        [lng, lat] = g.centre?.coordinates || [];
      } catch { /* sans coordonnées */ }
    }
    out.push({
      id: o.id, source: 'France Travail', intitule: o.intitule, description: o.description || '',
      entreprise: o.entreprise?.nom || '', entrepriseDescription: o.entreprise?.description || '', entrepriseUrl: o.entreprise?.url || '',
      lieu: o.lieuTravail?.libelle || '', codePostal: o.lieuTravail?.codePostal || '', lat: lat || null, lng: lng || null,
      typeContrat: o.typeContrat || '', typeContratLibelle: o.typeContratLibelle || '',
      dureeTravail: o.dureeTravailLibelleConverti || o.dureeTravailLibelle || '', salaire: o.salaire?.libelle || '',
      experience: o.experienceLibelle || '', metier: o.appellationlibelle || o.romeLibelle || '',
      dateCreation: o.dateCreation, dateActualisation: o.dateActualisation || o.dateCreation,
      url: o.origineOffre?.urlOrigine || `https://candidat.francetravail.fr/offres/recherche/detail/${o.id}`,
    });
  }
  return out;
}

/* ================= LA BONNE BOÎTE (entreprises qui recrutent) ================= */
async function laBonneBoite() {
  const { FT_CLIENT_ID, FT_CLIENT_SECRET } = process.env;
  if (!FT_CLIENT_ID || !FT_CLIENT_SECRET) { console.log('La Bonne Boîte : identifiants France Travail absents.'); return null; }
  const jeton = await fetch('https://authentification-partenaire.francetravail.io/connexion/oauth2/access_token?realm=%2Fpartenaire', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: FT_CLIENT_ID, client_secret: FT_CLIENT_SECRET, scope: 'search office api_labonneboitev2' }),
  });
  if (!jeton.ok) throw new Error(`jeton La Bonne Boîte refusé (${jeton.status}) : ${(await jeton.text()).slice(0, 200)}`);
  const token = (await jeton.json()).access_token;
  const z = { lat: 44.7286, lng: -0.6003, rayonKm: 30, ...(config.zone || {}) };
  const metiers = motsCles.length ? motsCles : [''];
  const parSiret = new Map();
  let premier = true;
  for (const job of metiers) {
    for (let page = 1; page <= 2; page++) {
      const qs = new URLSearchParams({ latitude: String(z.lat), longitude: String(z.lng), distance: String(z.rayonKm), page: String(page), page_size: '100', sort_by: 'hiring_potential', sort_direction: 'desc' });
      if (job) qs.set('job', job);
      else for (const g of 'ABCDEFGHIJKLMN') qs.append('granddomain', g); // métier pas encore choisi : tous les secteurs
      let r;
      for (let essai = 0; essai < 3; essai++) {
        r = await fetch(`https://api.francetravail.io/partenaire/labonneboite/v2/recherche?${qs}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
        if (r.status !== 429) break;
        await sleep(2000 * (essai + 1));
      }
      if (r.status === 204) break;
      if (!r.ok) throw new Error(`recherche La Bonne Boîte ${r.status} : ${(await r.text()).slice(0, 300)}`);
      const j = await r.json();
      const items = j.items || [];
      if (premier && items[0]) { console.log('Exemple de réponse La Bonne Boîte :', JSON.stringify(items[0]).slice(0, 600)); premier = false; }
      const libelle = job ? (j.resolved_params?.jobs?.map((x) => x.display).filter(Boolean).join(', ') || job) : 'tous secteurs';
      console.log(`La Bonne Boîte « ${job || 'tous métiers'} » (${libelle || '-'}) page ${page} : ${items.length} / ${j.hits ?? '?'}`);
      for (const e of items) {
        const cle = e.siret || String(e.id);
        const x = parSiret.get(cle);
        const potentiel = Number(e.hiring_potential) || 0;
        if (x) { x.potentiel = Math.max(x.potentiel, potentiel); if (job && !x.metiers.includes(job)) x.metiers.push(job); continue; }
        const eff = [e.headcount_min, e.headcount_max].filter((v) => v !== null && v !== undefined && v !== '' && Number(v) > 0);
        parSiret.set(cle, {
          id: 'LBB' + cle,
          siret: e.siret || '',
          nom: sansHtml(e.company_name || e.office_name || 'Entreprise'),
          enseigne: e.office_name && e.office_name !== e.company_name ? sansHtml(e.office_name) : '',
          secteur: e.naf_label || '',
          effectif: eff.length === 2 && eff[0] !== eff[1] ? `${eff[0]} à ${eff[1]} salariés` : eff.length ? `${eff[eff.length - 1]} salariés` : '',
          ville: e.city || '',
          codePostal: e.postcode || '',
          lat: Number(e.location?.lat ?? e.location?.latitude) || null,
          lng: Number(e.location?.lon ?? e.location?.longitude) || null,
          potentiel,
          fort: !!e.is_high_potential,
          metiers: job ? [job] : [],
          url: e.siret ? `https://annuaire-entreprises.data.gouv.fr/etablissement/${e.siret}` : '',
        });
      }
      if (items.length < 100) break;
      await sleep(600); // 2 appels par seconde au maximum
    }
    await sleep(600);
  }
  const entreprises = [...parSiret.values()].sort((a, b) => b.potentiel - a.potentiel);
  await mkdir(new URL('../data/', import.meta.url), { recursive: true });
  await writeFile(new URL('../data/entreprises.json', import.meta.url), JSON.stringify({
    genere: new Date().toISOString(), source: 'La Bonne Boîte – France Travail', metiers: motsCles, nombre: entreprises.length, entreprises,
  }, null, 1));
  console.log(`${entreprises.length} entreprises écrites dans data/entreprises.json`);
  return entreprises.length;
}

try { await laBonneBoite(); } catch (e) { console.warn('La Bonne Boîte ignorée : ' + e.message); }

/* ================= ASSEMBLAGE ================= */
const offres = [];
const sources = [];
for (const [nom, fn] of [['EURES', eures], ['France Travail', franceTravail], ['Adzuna', adzuna]]) {
  try {
    const l = await fn();
    if (l.length) { offres.push(...l); sources.push(nom); }
  } catch (e) {
    console.warn(`${nom} ignoré : ${e.message}`);
  }
}
if (!offres.length) {
  console.log('Aucune offre récupérée (pas de source automatique disponible) : data/offres.json est conservé tel quel.');
  process.exit(0);
}

// Dédoublonnage (même id, ou même poste chez le même employeur au même endroit)
const vus = new Set();
const uniques = offres.filter((o) => {
  const k1 = o.id, k2 = `${norm(o.intitule)}|${norm(o.entreprise)}|${norm(o.lieu)}`;
  if (vus.has(k1) || (o.entreprise && vus.has(k2))) return false;
  vus.add(k1); vus.add(k2); return true;
});
uniques.sort((a, b) => (b.dateCreation || '').localeCompare(a.dateCreation || ''));

await mkdir(new URL('../data/', import.meta.url), { recursive: true });
await writeFile(
  new URL('../data/offres.json', import.meta.url),
  JSON.stringify({ genere: new Date().toISOString(), demo, sources, nombre: uniques.length, offres: uniques }, null, 1),
);
console.log(`${uniques.length} offres écrites (${sources.join(' + ')})${demo ? ' — mode démonstration : métier non renseigné' : ''}`);
