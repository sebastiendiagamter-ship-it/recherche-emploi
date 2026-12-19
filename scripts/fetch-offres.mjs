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
// Entités HTML courantes (é, è, espaces spéciaux…) : « g&eacute;rer » -> « gérer »
const ENTITES = { nbsp: ' ', emsp: ' ', ensp: ' ', thinsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', eacute: 'é', egrave: 'è', ecirc: 'ê', agrave: 'à', acirc: 'â', ccedil: 'ç', ocirc: 'ô', ucirc: 'û', ugrave: 'ù', icirc: 'î', iuml: 'ï', euml: 'ë', rsquo: '’', lsquo: '‘', laquo: '«', raquo: '»', hellip: '…', ndash: '–', mdash: '—', euro: '€', Eacute: 'É' };
const decoderEntites = (s) => String(s || '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITES[n] ?? m).replace(/[\u200b\u200c\u200d\ufeff]/g, '');
const sansHtml = (s) => decoderEntites(String(s || '').replace(/<[^>]*>/g, '')).replace(/\s+\n/g, '\n').trim();
// HTML -> texte en gardant paragraphes et listes
const htmlVersTexte = (s) => sansHtml(String(s || '')
  .replace(/<\s*br\s*\/?>/gi, '\n')
  .replace(/<\s*li[^>]*>/gi, '\n- ')
  .replace(/<\/\s*(p|div|li|ul|ol|h[1-6]|tr)\s*>/gi, '\n')
  .replace(/<\s*(p|div|h[1-6])[^>]*>/gi, '\n'))
  .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const config = JSON.parse(await readFile(new URL('../config.json', import.meta.url), 'utf8'));
const motsCles = (config.motsCles || []).filter(Boolean);
// Employeurs suivis : toutes leurs offres en Gironde, quel que soit le métier (liste dans config.json)
const employeurs = (config.employeurs || []).filter(Boolean);
const motsEmployeur = (nom) => motsSignificatifs(nom).slice(0, 2);
const estEmployeur = (nom, texte) => contientMots(texte, motsEmployeur(nom));
// Chez un employeur suivi, on ne garde que les postes administratifs, de gestion et de finance (ou les métiers de Claire)
const TERTIAIRE = /\b(assistant|assistante|administrati|gestionnaire|gestion|comptab|recouvrement|contentieux|affaires speciales|credit|adv|administration des ventes|secretaire|office manager|ressources humaines|rh|paie|controleur de gestion|financ|juridique|accueil|back office|facturation|tresorerie|relation client|charge de clientele|protection sociale|cotisations|prestations)/;
const posteTertiaire = (titre) => TERTIAIRE.test(norm(titre)) || motsCles.some((e) => contientMots(titre, motsSignificatifs(e)));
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
// Racine d'un mot (masculin/féminin, singulier/pluriel) : « assistante » et « assistant » -> « assista »
const racine = (m) => (m.length > 5 ? m.slice(0, Math.max(5, m.length - 2)) : m);
// Racines acceptées : « coordinatrice » retrouve aussi « coordinateur », « vendeuse » « vendeur », et inversement
const racines = (m) => {
  const autres = [m];
  if (/trices?$/.test(m)) autres.push(m.replace(/trices?$/, 'teur'));
  else if (/teurs?$/.test(m)) autres.push(m.replace(/teurs?$/, 'trice'));
  else if (/euses?$/.test(m)) autres.push(m.replace(/euses?$/, 'eur'));
  else if (/eurs?$/.test(m)) autres.push(m.replace(/eurs?$/, 'euse'));
  return [...new Set(autres.map(racine))];
};
const contientMots = (texte, mots) => { const t = ' ' + norm(texte) + ' '; return mots.every((m) => racines(m).some((r) => t.includes(' ' + r))); };
function contientSuite(texte, mots) {
  const t = norm(texte).split(' ').filter((m) => m.length > 2 && !MOTS_VIDES.has(m));
  const r = mots.map(racines);
  for (let i = 0; i + r.length <= t.length; i++) if (r.every((x, k) => x.some((y) => t[i + k].startsWith(y)))) return true;
  return false;
}
async function eures() {
  if (!motsCles.length) { console.log('EURES : aucun métier dans config.json, source ignorée.'); return []; }
  const eu = { region: 'fri1', departementsNuts: ['FRI12'], pages: 3, ...(config.eures || {}) };
  const limite = Date.now() - joursMax * 864e5;
  const enTete = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'recherche-emploi-perso (usage personnel, 1 passage par jour)' };
  const gardees = new Map();
  const echecsEures = []; let reussitesEures = 0, dernierRefusEures = null;
  const recherches = [...motsCles.map((expr) => ({ expr })), ...employeurs.map((nom) => ({ expr: nom, employeur: nom }))];
  for (const { expr, employeur } of recherches) {
    const mots = motsSignificatifs(expr);
    if (!mots.length) continue;
    for (let page = 1; page <= (employeur ? 2 : eu.pages); page++) {
      const corps = {
        resultsPerPage: 50, page, sortSearch: 'MOST_RECENT', keywords: mots.map((k) => ({ keyword: k, specificSearchCode: 'EVERYWHERE' })),
        publicationPeriod: null, occupationUris: [], skillUris: [], requiredExperienceCodes: [], positionScheduleCodes: [], sectorCodes: [],
        educationAndQualificationLevelCodes: [], positionOfferingCodes: [], locationCodes: [eu.region], euresFlagCodes: [], otherBenefitsCodes: [],
        requiredLanguages: [], minNumberPost: null, sessionId: 'recherche-emploi-' + Date.now(),
      };
      // Une recherche refusée (EURES est parfois indisponible quelques secondes) : nouvel essai, puis on passe à la suivante
      let j = null;
      for (let essai = 1; essai <= 3 && !j; essai++) {
        try {
          const r = await fetch('https://europa.eu/eures/api/jv-searchengine/public/jv-search/search', { method: 'POST', headers: enTete, body: JSON.stringify(corps) });
          if (!r.ok) throw new Error(`EURES ${r.status} : ${(await r.text()).slice(0, 200)}`);
          j = await r.json();
        } catch (err) { dernierRefusEures = err; if (essai < 3) await sleep(4000 * essai); }
      }
      if (!j) { echecsEures.push(expr); break; }
      reussitesEures++;
      const lot = j.jvs || [];
      let recentes = 0;
      for (const x of lot) {
        if ((x.creationDate || 0) < limite) continue;
        recentes++;
        const nuts = (x.locationMap?.FR || []).map((c) => c.toUpperCase());
        if (!nuts.some((c) => eu.departementsNuts.includes(c))) continue;
        if (employeur) {
          // Employeur suivi : l'offre doit bien venir de lui (nom de l'employeur ou mention dans l'annonce)
          // (si l'employeur est indiqué, c'est lui qui compte : une simple mention dans le texte ne suffit pas)
          const nomEmp = sansHtml(x.employer?.name || '');
          if (nomEmp && !/non renseign/i.test(nomEmp) ? !estEmployeur(employeur, nomEmp) : !contientSuite(`${x.title} ${x.description}`, motsEmployeur(employeur))) continue;
          if (!posteTertiaire(x.title)) continue;
          const g = gardees.get(x.id); if (g) { g.employeur = employeur; continue; }
          gardees.set(x.id, { brut: x, expr, employeur });
          continue;
        }
        // Pertinence : tous les mots dans l'intitulé, ou l'expression entière (mots qui se suivent) dans l'annonce
        const dansTitre = contientMots(x.title, mots);
        const dansTexte = contientSuite(`${x.title} ${x.description}`, mots);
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
  for (const { brut, employeur } of gardees.values()) {
    let detail = null;
    try {
      const r = await fetch(`https://europa.eu/eures/api/jv-searchengine/public/jv/id/${encodeURIComponent(brut.id)}?lang=fr`, { headers: enTete });
      if (r.ok) detail = await r.json();
    } catch { /* détail facultatif */ }
    await sleep(400);
    const o = await depuisEures(brut, detail);
    if (employeur || employeurs.find((n) => estEmployeur(n, o.entreprise))) o.employeurSuivi = employeur || employeurs.find((n) => estEmployeur(n, o.entreprise));
    out.push(o);
  }
  // Toutes les recherches refusées : panne (les annonces de la veille seront reprises)
  if (!reussitesEures && dernierRefusEures) throw dernierRefusEures;
  diag.EURES = [`${reussitesEures} recherches réussies`];
  if (echecsEures.length) {
    // Quelques recherches refusées : on complète avec les annonces EURES de la veille
    const deja = new Set(out.map((o) => o.id));
    const reprises = reprendreDeLaVeille('EURES').filter((o) => !deja.has(o.id));
    out.push(...reprises);
    diag.EURES.push(`${echecsEures.length} recherche${echecsEures.length > 1 ? 's' : ''} refusée${echecsEures.length > 1 ? 's' : ''} par EURES (${echecsEures.slice(0, 5).join(', ')}${echecsEures.length > 5 ? '…' : ''}) : ${reprises.length} annonces de la veille conservées`);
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
  const description = htmlVersTexte(p?.description || x.description);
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
  let entreprise = sansHtml(p?.employer?.name || x.employer?.name || '');
  if (!entreprise || /non renseign/i.test(entreprise)) entreprise = ((description.match(/(?:^|\n)\s*(?:Company|Entreprise|Soci[ée]t[ée])\s*:\s*([^\n.]{2,60})/i) || [])[1] || '').trim();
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

/* ================= CHOISIR LE SERVICE PUBLIC (données ouvertes, fonction publique) ================= */
// Fichier CSV hebdomadaire publié sur data.gouv.fr (≈150 Mo) : on garde la Gironde et les métiers recherchés.
// Lecture du CSV au fil de l'eau (le fichier fait ~150 Mo : on ne le garde jamais entier en mémoire)
function lecteurCsv(surLigne, sep = ';') {
  let champ = '', ligne = [], guillemets = false, attente = false;
  return (morceau, fin = false) => {
    for (let i = 0; i < morceau.length; i++) {
      const c = morceau[i];
      if (attente) { attente = false; if (c === '"') { champ += '"'; continue; } guillemets = false; }
      if (guillemets) { if (c === '"') attente = true; else champ += c; continue; }
      if (c === '"') guillemets = true;
      else if (c === sep) { ligne.push(champ); champ = ''; }
      else if (c === '\n') { ligne.push(champ.replace(/\r$/, '')); surLigne(ligne); ligne = []; champ = ''; }
      else champ += c;
    }
    if (fin && (champ || ligne.length)) { ligne.push(champ); surLigne(ligne); }
  };
}
const dateFr = (d) => { const m = String(d || '').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T08:00:00Z`) : null; };
/* ================= CHOISIR LE SERVICE PUBLIC, EN DIRECT ================= */
// Le site officiel des offres des trois fonctions publiques. Il reprend aussi les offres des mairies,
// CCAS, communautés de communes et du Département publiées sur Emploi territorial.
// Recherche par métier, filtrée sur la Gironde (localisation 239), puis lecture de chaque offre retenue.
const CSP = 'https://choisirleservicepublic.gouv.fr';
const MOIS_FR = { janvier: 0, fevrier: 1, mars: 2, avril: 3, mai: 4, juin: 5, juillet: 6, aout: 7, septembre: 8, octobre: 9, novembre: 10, decembre: 11 };
const dateEnLettres = (t) => {
  const m = norm(t).match(/(\d{1,2}) (janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre) (\d{4})/);
  if (m) return new Date(Date.UTC(+m[3], MOIS_FR[m[2]], +m[1], 8));
  const n = String(t).match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return n ? new Date(Date.UTC(+n[3], +n[2] - 1, +n[1], 8)) : null;
};
async function lirePageCsp(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; recherche-emploi/1.0)', 'Accept-Language': 'fr-FR,fr' } });
  if (!r.ok) throw new Error(`Choisir le Service Public ${r.status} sur ${url.replace(CSP, '')}`);
  return r.text();
}
const COLLECTIVITE = /\b(mairie|ville|commune|ccas|cias|sivom|sivu|syndicat|communaute|metropole|departement|conseil departemental|conseil regional|region|centre de gestion|cdg|cnfpt|epci|office|agglomeration)\b/;
async function servicePublicEnDirect() {
  if (!motsCles.length) return [];
  // Les offres publiques restent en ligne jusqu'à la date limite : on remonte à 45 jours
  const joursCsp = Math.max(joursMax, 45), limite = Date.now() - joursCsp * 864e5;
  const retenues = new Map();
  // On parcourt toutes les offres de Gironde (le moteur du site cherche l'expression exacte et en rate beaucoup),
  // puis on garde celles dont l'intitulé correspond à un des métiers.
  const listeMots = motsCles.map((expr) => ({ expr, mots: motsSignificatifs(expr) }));
  let pages = 0, cartesVues = 0, anciennes = 0;
  for (let page = 1; page <= 60; page++) {
    const url = `${CSP}/nos-offres/filtres/localisation/239/${page > 1 ? `page/${page}/` : ''}`;
    const html = await lirePageCsp(url);
    pages++;
    const cartes = html.split('fr-card__content').slice(1);
    for (const c of cartes) {
      const lien = (c.match(/href="([^"]*\/offre-emploi\/[^"]+)"/) || [])[1];
      if (!lien) continue;
      cartesVues++;
      const lignes = htmlVersTexte(c.slice(0, 4000)).split('\n').map((x) => x.trim()).filter(Boolean);
      const titre = sansHtml((c.match(/<a[^>]*\/offre-emploi\/[^>]*>([\s\S]*?)<\/a>/) || [])[1] || lignes[0] || '').replace(/\s+/g, ' ').trim();
      const enLigne = dateEnLettres(lignes.find((x) => /en ligne depuis/i.test(x)) || '');
      if (enLigne && enLigne.getTime() < limite) { anciennes++; continue; }
      const m = listeMots.find(({ mots }) => contientMots(titre, mots) || contientSuite(titre, mots));
      if (!m) continue;
      const url2 = new URL(lien, CSP).href;
      if (!retenues.has(url2)) retenues.set(url2, { titre, enLigne, expr: m.expr });
    }
    if (!cartes.length || !html.includes(`/page/${page + 1}/`)) break;
    await sleep(400);
  }
  console.log(`Service Public : ${pages} pages, ${cartesVues} offres en Gironde, ${anciennes} trop anciennes, ${retenues.size} retenues`);
  const out = [];
  for (const [url, r] of retenues) {
    try {
      const html = await lirePageCsp(url);
      const champs = {};
      for (const m of html.matchAll(/<span class="sr-only">\s*([^<:]+?)\s*:\s*<\/span>\s*([^<]+)</g)) champs[norm(m[1])] = m[2].replace(/\s+/g, ' ').trim();
      const texte = htmlVersTexte(html);
      const valeurApres = (lib) => { const l = texte.split('\n').map((x) => x.trim()); const i = l.findIndex((x) => norm(x).startsWith(norm(lib))); return i >= 0 ? (l[i].split(':').slice(1).join(':').trim() || l[i + 1] || '') : ''; };
      const ref = champs.reference || valeurApres('Référence') || (url.match(/reference-([^/]+)\/?$/) || [])[1] || url;
      const villeNom = (champs.localisation || valeurApres('Localisation')).replace(/\(\d+\)/, '').trim();
      let ville = villeNom && !/^gironde$/i.test(villeNom) ? await geocoderVille(villeNom) : null;
      // « … - MAIRIE DE CASTRES-GIRONDE » : la commune est dans le nom de l'employeur
      const communeTitre = (r.titre.match(/(?:mairie|ville|commune|ccas)\s+(?:de\s+|d'|du\s+)?([A-ZÀ-Ÿa-zà-ÿ' -]+)$/i) || [])[1];
      if (!ville && communeTitre) ville = await geocoderVille(communeTitre.trim().toLowerCase().replace(/(^|[\s'-])\S/g, (m) => m.toUpperCase()));
      const debut = html.search(/<h2>\s*Vos missions/i);
      const fin = html.search(/Des offres d.emplois recommand/i);
      const corps = debut >= 0 ? htmlVersTexte(html.slice(debut, fin > debut ? fin : debut + 30000)).replace(/\n{3,}/g, '\n\n').trim() : '';
      const versant = valeurApres('Fonction publique') || champs['fonction publique'] || '';
      const employeurChamp = champs.employeur || valeurApres('Employeur');
      // Employeur écrit en fin d'intitulé : « … - MAIRIE DE SAINT-JEAN-D'ILLAC » (les tirets du nom sont gardés)
      const suffixe = (r.titre.match(/\s[-–]\s((?:(?!\s[-–]\s).)+)$/) || [])[1] || '';
      const employeur = suffixe && COLLECTIVITE.test(norm(suffixe)) ? suffixe.trim() : employeurChamp;
      const nature = valeurApres('Nature de l’emploi') || valeurApres("Nature de l'emploi");
      const limiteCand = valeurApres('Date limite de candidature');
      const postuler = (html.match(/<a[^>]*href="([^"]+)"[^>]*>\s*(?:<[^>]+>\s*)*Postuler/i) || [])[1] || '';
      const pub = r.enLigne || new Date();
      out.push({
        id: 'CSP' + ref,
        source: 'Choisir le Service Public',
        intitule: r.titre,
        description: [
          `${versant || 'Fonction publique'}${nature ? ' · ' + nature : ''}${limiteCand ? ' · Date limite de candidature : ' + limiteCand : ''}`,
          corps || 'Le texte complet de l’annonce est sur Choisir le Service Public.',
          postuler && !postuler.startsWith(CSP) ? `Candidature : ${postuler}` : '',
        ].filter(Boolean).join('\n\n'),
        texteComplet: !!corps,
        entreprise: employeur || '',
        entrepriseDescription: '', entrepriseUrl: '',
        lieu: ville?.nom || villeNom || 'Gironde',
        codePostal: '', lat: ville?.lat || null, lng: ville?.lng || null,
        zoneLarge: !ville,
        typeContrat: /cdi\b|indetermin/i.test(nature + corps.slice(0, 600)) ? 'CDI' : /cdd\b|determin|remplacement|temporaire/i.test(nature + corps.slice(0, 600)) ? 'CDD' : '',
        typeContratLibelle: nature || versant,
        dureeTravail: /temps (non )?complet|temps partiel/i.test(corps) ? (/temps (non complet|partiel)/i.test(corps) ? 'Temps partiel' : 'Temps plein') : '',
        salaire: '', experience: valeurApres('Expérience souhaitée'), metier: r.expr,
        dateCreation: pub.toISOString(), dateActualisation: pub.toISOString(),
        url,
      });
    } catch (e) { console.warn(`Service Public : offre illisible (${e.message})`); }
    await sleep(500);
  }
  diag['Choisir le Service Public'] = [`${pages} pages lues, ${cartesVues} offres en Gironde, ${anciennes} de plus de ${joursCsp} jours`, `${retenues.size} offres retenues (${out.filter((o) => COLLECTIVITE.test(norm(o.entreprise))).length} de collectivités : mairies, CCAS, communautés de communes…)`];
  console.log(`Choisir le Service Public (en direct) : ${out.length} offres`);
  return out;
}
// Ancienne source (fichier data.gouv, lourd et mis à jour toutes les 2-3 semaines) : gardée en secours
async function servicePublicFichier() {
  if (!motsCles.length) return [];
  const csp = { dataset: '6322e99e12175f7eb26ff465', departement: 'Gironde (33)', joursMax: Math.max(joursMax, 45), ...(config.servicePublic || {}) };
  const ds = await (await fetch(`https://www.data.gouv.fr/api/1/datasets/${csp.dataset}/`)).json();
  const res = (ds.resources || []).filter((r) => r.format === 'csv' && /offres/i.test(r.title || '') && (r.filesize || 0) > 5e6)
    .sort((a, b) => (b.last_modified || '').localeCompare(a.last_modified || ''))[0];
  if (!res) throw new Error('fichier CSV introuvable sur data.gouv.fr');
  console.log(`Choisir le Service Public : ${res.title} (${Math.round(res.filesize / 1e6)} Mo, mis à jour le ${res.last_modified?.slice(0, 10)})`);
  let entete = null;
  const lignes = [];
  const lire = lecteurCsv((l) => { if (!entete) entete = l; else if (l.includes(csp.departement)) lignes.push(l); });
  const flux = (await fetch(res.url)).body;
  const decodeur = new TextDecoder('utf-8');
  for await (const bloc of flux) lire(decodeur.decode(bloc, { stream: true }));
  lire(decodeur.decode(), true);
  console.log(`Choisir le Service Public : ${lignes.length} offres en Gironde dans le fichier`);
  const col = (nom) => entete.findIndex((h) => norm(h) === norm(nom));
  const C = { ref: col('Référence'), org: col('Organisme de rattachement'), metier: col('Métier'), titre: col('Intitulé du poste'), loc: col('Localisation du poste'), lieu: col("Lieu d'affectation"), lieuSimple: col("Lieu d'affectation (sans géolocalisation)"), employeur: col('Employeur'), cat: col('Catégorie'), plein: col('Temps Plein'), nature: col("Nature de l'emploi"), contrat: col('Nature de contrat'), duree: col('Durée du contrat'), pub: col('Date de première publication'), fin: col('Date de fin de publication par défaut'), competences: col('Compétences attendues'), versant: col('Versant'), teletravail: col('Télétravail'), experience: col('Niveau d\'expérience min. requis') };
  const limite = Date.now() - csp.joursMax * 864e5;
  const listeMots = motsCles.map(motsSignificatifs).filter((m) => m.length);
  const out = [];
  for (const l of lignes) {
    if (l.length < 5 || l[C.loc] !== csp.departement) continue;
    const pub = dateFr(l[C.pub]);
    const fin = dateFr(l[C.fin]);
    if (pub && pub.getTime() < limite) continue;
    if (fin && fin.getTime() < Date.now() - 864e5) continue;
    if (!listeMots.some((mots) => contientMots(`${l[C.titre]} ${l[C.metier]}`, mots))) continue;
    const lieuTxt = l[C.lieuSimple] || (l[C.lieu] || '').split(':').pop().trim();
    const cp = (`${l[C.lieu]} ${l[C.lieuSimple]}`.match(/\b(33\d{3})\b/) || [])[1] || '';
    // « MERIGNAC 33 MERIGNAC », « 3 RUE FONDAUDEGE 33074 BORDEAUX CEDEX » -> nom de commune
    const apresCp = cp ? `${l[C.lieu]} ${l[C.lieuSimple]}`.split(cp)[1]?.replace(/cedex.*$/i, '').trim() : '';
    const villeNom = (apresCp || lieuTxt.replace(/^[^A-Za-zÀ-ÿ]*/, '').replace(/\s+\d.*$/, '')).trim();
    const ville = (cp && await geocoderVille('', cp)) || (villeNom && await geocoderVille(villeNom)) || null;
    out.push({
      id: 'CSP' + l[C.ref],
      source: 'Choisir le Service Public',
      intitule: sansHtml(l[C.titre]),
      description: [
        `Offre de la ${l[C.versant] || 'fonction publique'}${l[C.cat] ? ' – ' + l[C.cat] : ''}.`,
        l[C.metier] ? `Métier : ${l[C.metier]}.` : '',
        l[C.nature] ? `${l[C.nature]}.` : '',
        l[C.competences] ? `Compétences attendues : ${l[C.competences]}` : '',
        l[C.teletravail] ? `Télétravail : ${l[C.teletravail]}.` : '',
        'Le texte complet de l’annonce est sur Choisir le Service Public.',
      ].filter(Boolean).join('\n'),
      entreprise: sansHtml(l[C.employeur] || l[C.org] || ''),
      entrepriseDescription: sansHtml(l[C.org] || ''),
      entrepriseUrl: '',
      lieu: ville?.nom || villeNom || 'Gironde',
      codePostal: cp,
      lat: ville?.lat || null,
      lng: ville?.lng || null,
      zoneLarge: !ville,
      typeContrat: /cdi/i.test(l[C.contrat]) ? 'CDI' : /cdd|contractuel/i.test(`${l[C.contrat]} ${l[C.duree]}`) ? 'CDD' : '',
      typeContratLibelle: l[C.contrat] || l[C.nature] || '',
      dureeTravail: /oui/i.test(l[C.plein]) ? 'Temps plein' : /non/i.test(l[C.plein]) ? 'Temps partiel' : '',
      salaire: '',
      experience: l[C.experience] || '',
      metier: l[C.metier] || '',
      dateCreation: (pub || new Date()).toISOString(),
      dateActualisation: (pub || new Date()).toISOString(),
      url: `https://choisirleservicepublic.gouv.fr/nos-offres/filtres/mot-cles/${encodeURIComponent(l[C.ref])}/`,
    });
  }
  console.log(`Choisir le Service Public : ${out.length} offres retenues en Gironde`);
  return out;
}

/* ================= JOOBLE (agrégateur, clé gratuite : secret JOOBLE_CLE) ================= */
const diag = {};
let joobleDejaInterroge = false;
async function jooble() {
  const cle = process.env.JOOBLE_CLE;
  if (!cle) { console.log('Jooble : clé absente (secret JOOBLE_CLE), source ignorée.'); diag.Jooble = 'clé absente'; return []; }
  diag.Jooble = [];
  if (!motsCles.length) return [];
  // La clé Jooble a une limite de demandes par jour : un seul passage complet par jour (celui du matin).
  // Les passages suivants du même jour reprennent ses annonces.
  const avant = fichierPrecedent.etat?.Jooble;
  if (fichierPrecedent.genere && jourParis(fichierPrecedent.genere) === jourParis(Date.now()) && avant && (avant.offres > 0 || avant.dejaInterroge || / 429 /.test(avant.erreur || ''))) {
    const reprises = reprendreDeLaVeille('Jooble');
    diag.Jooble = [/ 429 /.test(avant.erreur || '') ? 'limite du jour atteinte ce matin : annonces conservées, nouvel essai demain matin' : 'déjà interrogé aujourd’hui : annonces du passage précédent conservées (un seul passage Jooble par jour)'];
    joobleDejaInterroge = true;
    return reprises;
  }
  const jb = { lieu: 'Léognan', rayonKm: '26', pages: 2, ...(config.jooble || {}) };
  const depuis = new Date(Date.now() - joursMax * 864e5).toISOString().slice(0, 10);
  // Jooble a un site par pays : la clé est en général rattachée à fr.jooble.org.
  const appel = async (hote, corps) => {
    const r = await fetch(`https://${hote}/api/${encodeURIComponent(cle)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corps),
    });
    if (!r.ok) throw new Error(`Jooble ${hote} ${r.status} : ${(await r.text()).slice(0, 200)}`);
    return r.json();
  };
  // Choix du réglage qui répond, testé sur le premier métier.
  const essais = [];
  for (const hote of [...new Set([jb.hote, 'fr.jooble.org', 'jooble.org'].filter(Boolean))]) {
    for (const lieu of [...new Set([jb.lieu, 'Bordeaux', 'Gironde'])]) {
      for (const avecDate of [true, false]) essais.push({ hote, lieu, avecDate });
    }
  }
  let reglage = null, dernierRefus = null;
  for (const e of essais) {
    try {
      const j = await appel(e.hote, { keywords: motsCles[0], location: e.lieu, radius: String(jb.rayonKm), page: '1', ...(e.avecDate ? { datecreatedfrom: depuis } : {}) });
      diag.Jooble.push(`essai ${e.hote} « ${e.lieu} »${e.avecDate ? '' : ' sans date'} : ${j.totalCount ?? '?'}`);
      if ((j.totalCount || (j.jobs || []).length) > 0) { reglage = e; break; }
    } catch (err) {
      dernierRefus = err;
      if (/ 429 /.test(err.message)) { diag.Jooble.push(`essai ${e.hote} : ${String(err.message).slice(0, 120)}`); throw err; }
      diag.Jooble.push(`essai ${e.hote} : ${String(err.message).slice(0, 120)}`);
    }
    await sleep(500);
  }
  if (!reglage) {
    // Toutes les requêtes refusées (limite du jour, clé…) : c'est une panne, pas « aucune annonce »
    if (dernierRefus && diag.Jooble.every((x) => /^essai .* : Jooble /.test(x))) throw dernierRefus;
    return [];
  }
  const out = [];
  let ecartees = 0;
  // Employeurs suivis : une page chacun (la limite quotidienne de Jooble est vite atteinte)
  for (const nom of employeurs) {
    try {
      const j = await appel(reglage.hote, { keywords: nom, location: reglage.lieu, radius: String(jb.rayonKm), page: '1', ResultOnPage: '50' });
      let n = 0;
      for (const o of j.jobs || []) {
        if (o.company ? !estEmployeur(nom, o.company) : !contientSuite(`${o.title} ${sansHtml(o.snippet)}`, motsEmployeur(nom))) continue;
        if (!posteTertiaire(o.title)) continue;
        n++;
        const villeNom = String(o.location || '').split(',')[0].replace(/\(\d+\)/, '').trim();
        const ville = villeNom ? await geocoderVille(villeNom) : null;
        const t = norm(`${o.title} ${o.snippet} ${o.type}`);
        out.push({
          id: 'JB' + o.id, source: o.source ? `Jooble (${o.source})` : 'Jooble', employeurSuivi: nom,
          intitule: sansHtml(o.title),
          description: sansHtml(o.snippet) + '\n\n(Extrait de l’annonce, le texte complet est sur la page d’origine.)',
          entreprise: sansHtml(o.company) || nom, entrepriseDescription: '', entrepriseUrl: '',
          lieu: ville?.nom || o.location || '', codePostal: '', lat: ville?.lat || null, lng: ville?.lng || null,
          zoneLarge: !ville && /gironde|\(33\)|bordeaux/i.test(o.location || ''),
          typeContrat: /\bcdi\b/.test(t) ? 'CDI' : /\bcdd\b/.test(t) ? 'CDD' : /interim/.test(t) ? 'MIS' : '',
          typeContratLibelle: o.type || '', dureeTravail: /temps partiel|part/.test(t) ? 'Temps partiel' : /temps plein|full/.test(t) ? 'Temps plein' : '',
          salaire: o.salary || '', experience: '', metier: '',
          dateCreation: o.updated ? new Date(o.updated).toISOString() : new Date().toISOString(),
          dateActualisation: o.updated ? new Date(o.updated).toISOString() : new Date().toISOString(),
          url: o.link,
        });
      }
      diag.Jooble.push(`employeur ${nom} : ${n}`);
    } catch (e) { diag.Jooble.push(`employeur ${nom} : ${String(e.message).slice(0, 60)}`); if (/ 429 /.test(e.message)) break; }
    await sleep(500);
  }
  for (const expr of motsCles) {
    for (let page = 1; page <= jb.pages; page++) {
      const j = await appel(reglage.hote, {
        keywords: expr, location: reglage.lieu, radius: String(jb.rayonKm), page: String(page), ResultOnPage: '50',
        ...(reglage.avecDate ? { datecreatedfrom: depuis } : {}),
      });
      const lot = j.jobs || [];
      console.log(`Jooble « ${expr} » page ${page} : ${lot.length} / ${j.totalCount ?? '?'}`);
      diag.Jooble.push(`${expr} p${page} : ${lot.length}/${j.totalCount ?? '?'}`);
      const motsExpr = motsSignificatifs(expr);
      for (const o of lot) {
        // Jooble ratisse large : même règle de pertinence que pour EURES
        if (!contientMots(o.title, motsExpr) && !contientSuite(`${o.title} ${sansHtml(o.snippet)}`, motsExpr)) { ecartees++; continue; }
        const villeNom = String(o.location || '').split(',')[0].replace(/\(\d+\)/, '').trim();
        const ville = villeNom ? await geocoderVille(villeNom) : null;
        const t = norm(`${o.title} ${o.snippet} ${o.type}`);
        out.push({
          id: 'JB' + o.id,
          source: o.source ? `Jooble (${o.source})` : 'Jooble',
          intitule: sansHtml(o.title),
          description: sansHtml(o.snippet) + '\n\n(Extrait de l’annonce, le texte complet est sur la page d’origine.)',
          entreprise: sansHtml(o.company),
          entrepriseDescription: '', entrepriseUrl: '',
          lieu: ville?.nom || o.location || '',
          codePostal: '',
          lat: ville?.lat || null, lng: ville?.lng || null,
          zoneLarge: !ville && /gironde|\(33\)|bordeaux/i.test(o.location || ''),
          typeContrat: /\bcdi\b/.test(t) ? 'CDI' : /\bcdd\b/.test(t) ? 'CDD' : /interim/.test(t) ? 'MIS' : '',
          typeContratLibelle: o.type || '',
          dureeTravail: /temps partiel|part/.test(t) ? 'Temps partiel' : /temps plein|full/.test(t) ? 'Temps plein' : '',
          salaire: o.salary || '',
          experience: '', metier: '',
          dateCreation: o.updated ? new Date(o.updated).toISOString() : new Date().toISOString(),
          dateActualisation: o.updated ? new Date(o.updated).toISOString() : new Date().toISOString(),
          url: o.link,
        });
      }
      if (lot.length < 50) break;
      await sleep(1000);
    }
  }
  diag.Jooble.push(`${out.length} gardées, ${ecartees} écartées (hors métier)`);
  console.log(`Jooble : ${out.length} gardées, ${ecartees} écartées (hors métier)`);
  return out;
}

/* ================= ALERTES E-MAIL (boîte dédiée : secrets ALERTES_EMAIL, ALERTES_MOT_DE_PASSE) ================= */
// Lit, sans les modifier, les alertes envoyées par les sites d'emploi et en extrait les annonces.
const SITES_ALERTES = [
  ['lasecurecrute', 'La Sécu recrute'], ['apec.fr', 'APEC'], ['indeed', 'Indeed'], ['linkedin', 'LinkedIn'],
  ['welcometothejungle', 'Welcome to the Jungle'], ['hellowork', 'Hellowork'], ['francetravail', 'France Travail'],
  ['emploi-territorial', 'Emploi territorial'], ['jobteaser', 'JobTeaser'], ['monster', 'Monster'], ['meteojob', 'Meteojob'], ['cadremploi', 'Cadremploi'],
  ['mobmi.interieur', 'Ministère de l’Intérieur (MobMI)'], ['jooble', 'Jooble'],
];
// Liens des e-mails d'alerte qui ne sont pas des annonces (réglages, appli, articles de la newsletter…)
const PAS_UNE_ANNONCE = /pr[ée]f[ée]rences|d[ée]sabonner|d[ée]sinscri|mes alertes|g[ée]rer|conditions d|google play|app ?store|questions et contacts|aide et contact|vous avez un message|rechercher|derniers jours|depuis hier|afficher tous|tous les emplois|t[ée]l[ée]charge|recruteur veut|c'est fou|^non ?\?|\?$|\s:\s/i;
const LIBELLES_A_IGNORER = /^(voir|postuler|consulter|d[ée]couvrir|se d[ée]sabonner|d[ée]sabonnement|g[ée]rer|modifier|param[eè]tres|afficher|plus d|toutes les|mon compte|connexion|t[ée]l[ée]charger|confidentialit|aide|contact|cliquez|ici$|en savoir|apply|view|see all|unsubscribe|manage)/i;
// Les alertes passent par des liens de suivi propres au destinataire : on suit la redirection
// pour ne garder que l'adresse de l'annonce (data/offres.json est public), sans paramètres de suivi.
async function lienFinal(lien) {
  let u = lien;
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(u, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0' } });
      const loc = r.headers.get('location');
      if (!loc || r.status < 300 || r.status >= 400) break;
      u = new URL(loc, u).href;
    } catch { break; }
  }
  try {
    const x = new URL(u);
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|mc_|pk_|trk|tracking|token|email|e$|uid|u$|sid)/i.test(k)) x.searchParams.delete(k);
    // Emploi territorial : /offre/<numéro-intitulé>/1/<jeton du destinataire> → adresse publique de l'offre
    if (/emploi-territorial\.fr$/.test(x.hostname)) { const m = x.pathname.match(/^\/offre\/[^/]+/); if (m) { x.pathname = m[0]; x.search = ''; } }
    return x.href;
  } catch { return u; }
}
async function alertesEmail() {
  const { ALERTES_EMAIL: user, ALERTES_MOT_DE_PASSE: pass } = process.env;
  if (!user || !pass) { console.log('Alertes e-mail : boîte non configurée, source ignorée.'); diag['Alertes e-mail'] = 'boîte non configurée'; return []; }
  const d = (diag['Alertes e-mail'] = []);
  const { ImapFlow } = await import('imapflow');
  const { simpleParser } = await import('mailparser');
  const hote = config.alertes?.serveur || (/@(gmail|googlemail)\./i.test(user) ? 'imap.gmail.com' : /@(outlook|hotmail|live)\./i.test(user) ? 'outlook.office365.com' : 'imap.mail.me.com');
  const client = new ImapFlow({ host: hote, port: 993, secure: true, auth: { user, pass }, logger: false });
  await client.connect();
  d.push(`connexion ${hote} réussie`);
  const out = [];
  const parSite = {};
  const inconnus = new Set();
  const lock = await client.getMailboxLock('INBOX', { readOnly: true });
  try {
    const depuis = new Date(Date.now() - joursMax * 864e5);
    const uids = await client.search({ since: depuis }, { uid: true });
    console.log(`Alertes e-mail : ${uids.length} messages depuis le ${depuis.toISOString().slice(0, 10)}`);
    d.push(`${uids.length} e-mails reçus depuis le ${depuis.toISOString().slice(0, 10)}`);
    for await (const msg of client.fetch(uids, { source: true, envelope: true }, { uid: true })) {
      const exp = (msg.envelope?.from || []).map((f) => f.address || '').join(' ').toLowerCase();
      let site = SITES_ALERTES.find(([cle]) => exp.includes(cle));
      let mail = null;
      if (!site) {
        // E-mail transféré à la main : on reconnaît le site d'après les liens du message
        mail = await simpleParser(msg.source);
        const hotes = [...String(mail.html || '').matchAll(/href=["']?https?:\/\/([^/"'?>\s]+)/gi), ...String(mail.text || '').matchAll(/https?:\/\/([^/\s"'>?]+)/gi)].map((m) => m[1].toLowerCase());
        const corps = `${hotes.join(' ')} ${mail.subject || ''} ${(mail.text || '').slice(0, 3000)}`.toLowerCase();
        site = SITES_ALERTES.find(([cle]) => corps.includes(cle));
        if (!site) {
          inconnus.add(exp.split('@')[1] || exp);
          const freq = {}; for (const h of hotes) freq[h] = (freq[h] || 0) + 1;
          const top = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([h, n]) => `${h}×${n}`).join(', ');
          // Jamais le sujet ni le contenu : data/offres.json est public. Seulement les sites des liens.
          d.push(`e-mail non reconnu (liens vers : ${top || 'aucun'})`);
          continue;
        }
      }
      mail = mail || (await simpleParser(msg.source));
      const html = mail.html || '';
      const avant = out.length;
      // « > » : lignes citées d'un e-mail transféré
      const lignesTexte = (mail.text || sansHtml(html)).split(/\n+/).map((x) => x.replace(/^(\s*>)+/, '').trim()).filter(Boolean);
      const vus = new Set();
      for (const m of html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
        const lien = m[1].replace(/&amp;/g, '&');
        // Certaines alertes (Jooble) mettent toute la carte dans le lien : intitulé, salaire, employeur, lieu
        // dans des éléments séparés. On les découpe : la 1re ligne est l'intitulé, les suivantes complètent.
        const separe = site[1] === 'Jooble' ? /<[^>]+>/g : /<(?:br|\/?(?:div|p|td|tr|li|table|h\d))\b[^>]*>/gi;
        const blocs = sansHtml(m[2].replace(separe, '\n')).split('\n').map((x) => x.replace(/\s+/g, ' ').trim())
          .filter((x) => x && /[\p{L}\d]/u.test(x) && !/^[•·|-]$/.test(x));
        const libelle = (blocs.length > 1 ? blocs[0] : sansHtml(m[2])).replace(/\s+/g, ' ').trim();
        const blocsSuite = blocs.slice(1).map((x) => x.replace(/^[•·]\s*/, '').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\uFE0F?/gu, '').trim()).filter((x) => x.length > 1 && !/^sugg[ée]r[ée]$/i.test(x));
        if (libelle.length < 6 || libelle.length > 140 || LIBELLES_A_IGNORER.test(libelle) || !/^https?:/.test(lien)) continue;
        if (PAS_UNE_ANNONCE.test(libelle)) continue;
        if (/^[\w.-]+\.[a-z]{2,4}$/i.test(libelle) || /espace personnel|formulaire|connect|mot de passe|politique|mentions l|cgu|cookies|cliquez|abonnement|newsletter/i.test(libelle)) continue;
        if (/unsubscribe|desabonn|preferences|privacy|confidential|mailto:|trustpilot|onelink\.me|help\.jooble|apps\.apple|play\.google|\/(settings|subscriptions?|alerts?)\b/i.test(lien)) continue;
        const cle = norm(libelle);
        if (vus.has(cle)) continue;
        vus.add(cle);
        const i = lignesTexte.findIndex((x) => norm(x).includes(cle));
        const suite = blocsSuite.length ? blocsSuite.slice(0, 5) : i >= 0 ? lignesTexte.slice(i + 1, i + 4).filter((x) => !/^https?:|^\[|^\(http/.test(x)) : [];
        const etiquette = (re) => { const l = suite.find((x) => re.test(x)); return l ? l.replace(re, '').trim() : ''; };
        // Une ligne « 12,51 € de l’heure » est un salaire, pas un employeur ni un lieu
        const estSalaire = (x) => /\d[\d\s\u202f\u00a0.,]*\s?(k\s?)?(€|eur\b|euros?)/i.test(x);
        const RE_LIEU = /\(\d{2,3}\)|\b33\d{3}\b|gironde|bordeaux|m[ée]rignac|pessac|talence|b[eè]gles|l[ée]ognan|gradignan|villenave|cestas|t[ée]l[ée]travail/i;
        const candidatsLieu = suite.filter((x) => !estSalaire(x) && RE_LIEU.test(x));
        // Une ligne qui n'est qu'une ville (« Bordeaux », « Pessac, Gironde ») ou une durée (« 13 min ») n'est pas un employeur
        const pasEmployeur = (x) => /,\s*gironde\b/i.test(x) || /^\d+\s*(min|h|km|jours?|semaines?|mois)\b/i.test(x)
          || (RE_LIEU.test(x) && x.split(/\s+/).length <= 3 && !/\b(sas|sa|sarl|rh|interim|intérim|groupe|services?)\b/i.test(x));
        let lieuBrut = etiquette(/^lieu( de travail)?\s*:\s*/i)
          || candidatsLieu.find((x) => /,\s*gironde\b|\(\d{2,3}\)\s*$/i.test(x)) || candidatsLieu.find(pasEmployeur) || candidatsLieu[0] || '';
        const salaire = etiquette(/^(salaire|r[ée]mun[ée]ration)\s*:\s*/i) || suite.find((x) => estSalaire(x) && x.length < 80) || '';
        let entreprise = etiquette(/^(employeur|entreprise|soci[ée]t[ée]|recruteur)\s*:\s*/i)
          || suite.find((x) => x !== lieuBrut && x !== salaire && x.length < 60 && !/:\s*/.test(x) && !estSalaire(x) && !pasEmployeur(x)) || '';
        if (estSalaire(entreprise)) entreprise = '';
        // Indeed : « Employeur - Ville (33) » sur une seule ligne
        const employeurVille = !entreprise && lieuBrut.match(/^(.+?)\s+-\s+([^-]+\(\d{2,3}\))\s*$/);
        if (employeurVille) { entreprise = employeurVille[1].trim(); lieuBrut = employeurVille[2].trim(); }
        const villeNom = lieuBrut.split(/[,·•|]| - /)[0].replace(/\((gironde|\d+)\)/i, '').replace(/\b\d{5}\b/, '').trim();
        const ville = villeNom ? await geocoderVille(villeNom) : null;
        out.push({
          id: 'AL' + Buffer.from(site[1] + cle).toString('base64url').slice(0, 40),
          source: `${site[1]} (alerte e-mail)`,
          intitule: libelle,
          description: `Annonce reçue par alerte e-mail ${site[1]} le ${new Date(mail.date || msg.envelope?.date || Date.now()).toLocaleDateString('fr-FR')}.${entreprise ? '\nEmployeur : ' + entreprise : ''}${salaire ? '\nSalaire : ' + salaire : ''}${lieuBrut ? '\nLieu : ' + lieuBrut : ''}\nOuvre l’annonce pour lire le texte complet et le coller ici pour la lettre.`,
          entreprise, entrepriseDescription: '', entrepriseUrl: '',
          lieu: ville?.nom || lieuBrut || '',
          codePostal: '', lat: ville?.lat || null, lng: ville?.lng || null,
          zoneLarge: !ville, // les alertes sont déjà réglées sur la zone choisie
          typeContrat: /\bcdi\b/i.test(suite.join(' ')) ? 'CDI' : /\bcdd\b/i.test(suite.join(' ')) ? 'CDD' : '',
          typeContratLibelle: '', dureeTravail: '', salaire, experience: '', metier: '',
          dateCreation: new Date(mail.date || Date.now()).toISOString(),
          dateActualisation: new Date(mail.date || Date.now()).toISOString(),
          url: await lienFinal(lien),
        });
      }
      parSite[site[1]] = (parSite[site[1]] || 0) + (out.length - avant);
    }
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
  for (const [nom, n] of Object.entries(parSite)) d.push(`${nom} : ${n} annonces`);
  if (inconnus.size) d.push(`expéditeurs non reconnus : ${[...inconnus].slice(0, 10).join(', ')}`);
  console.log(`Alertes e-mail : ${out.length} annonces extraites`);
  return out;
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
// Fichier de la veille : sert à garder les annonces d'une source en panne et à réutiliser les textes complets
let precedent = [], fichierPrecedent = {};
try { fichierPrecedent = JSON.parse(await readFile(new URL('../data/offres.json', import.meta.url), 'utf8')); precedent = fichierPrecedent.offres || []; } catch {}
const deLaSource = (nom, o) => [o.source, ...(o.autresSources || []).map((x) => x.source)].some((s) =>
  nom === 'Alertes e-mail' ? /alerte e-mail/.test(s || '') : String(s || '').startsWith(nom) && !/alerte e-mail/.test(s || ''));
// Annonces d'une source dans le fichier de la veille (encore récentes), sans les fusions de doublons
function reprendreDeLaVeille(nom) {
  const limite = Date.now() - joursMax * 864e5;
  return precedent.filter((o) => deLaSource(nom, o) && new Date(o.dateCreation || 0).getTime() >= limite)
    .map(({ autresIds, autresSources, ...o }) => (autresSources || []).find((x) => deLaSource(nom, x)) && !deLaSource(nom, { source: o.source }) ? null : o).filter(Boolean);
}
const jourParis = (d) => new Date(d).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
// Rapport par source, écrit dans data/offres.json (le journal de GitHub n'est pas toujours lisible).
const etat = {};
const masquer = (t) => [process.env.JOOBLE_CLE, process.env.ALERTES_MOT_DE_PASSE, process.env.FT_CLIENT_SECRET]
  .filter(Boolean).reduce((acc, x) => acc.split(x).join('***'), String(t));
for (const [nom, fn] of [['EURES', eures], ['Choisir le Service Public', servicePublicEnDirect], ['Jooble', jooble], ['Alertes e-mail', alertesEmail], ['France Travail', franceTravail], ['Adzuna', adzuna]]) {
  try {
    const l = await fn();
    if (l.length) { offres.push(...l); sources.push(nom); }
    etat[nom] = { offres: l.length, ...(nom === 'Jooble' && joobleDejaInterroge ? { dejaInterroge: true } : {}), ...(diag[nom] ? { detail: diag[nom] } : {}) };
  } catch (e) {
    console.warn(`${nom} ignoré : ${masquer(e.message)}`);
    // Source en panne : on garde ses annonces de la veille plutôt que de les faire disparaître
    const gardees = reprendreDeLaVeille(nom);
    if (gardees.length) { offres.push(...gardees); sources.push(nom); }
    etat[nom] = { erreur: masquer(e.message).slice(0, 300), repris: gardees.length, ...(diag[nom] ? { detail: diag[nom] } : {}) };
  }
}
if (!offres.length) {
  console.log('Aucune offre récupérée (pas de source automatique disponible) : data/offres.json est conservé tel quel.');
  process.exit(0);
}

/* ---------- Texte complet des annonces dont on n'a qu'un extrait (Jooble, alertes e-mail) ---------- */
// On lit la page publique de l'annonce et on y cherche la fiche « JobPosting » (schema.org) que la plupart
// des sites d'emploi publient pour Google. Les textes déjà récupérés les jours précédents sont réutilisés.
const ancien = {};
for (const o of precedent) if (o.texteComplet) ancien[o.id] = o;
function trouverJobPosting(html) {
  for (const m of String(html).matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let j; try { j = JSON.parse(m[1].trim()); } catch { continue; }
    const pile = [j];
    while (pile.length) {
      const x = pile.shift();
      if (!x || typeof x !== 'object') continue;
      if (Array.isArray(x)) { pile.push(...x); continue; }
      const t = [].concat(x['@type'] || []);
      if (t.includes('JobPosting') && x.description) return x;
      if (x['@graph']) pile.push(x['@graph']);
    }
  }
  return null;
}
const raisonsLecture = {};
const noterRaison = (url, r) => { let h = ''; try { h = new URL(url).hostname.replace(/^www\./, ''); } catch {} const k = `${h} : ${r}`; raisonsLecture[k] = (raisonsLecture[k] || 0) + 1; };
// Lecture de secours : le bloc de la page qui ressemble à la description de l'offre
function texteDeSecours(html) {
  let h = String(html).replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<img\b[^>]*>/gi, ' ');
  const blocs = [];
  for (const m of h.matchAll(/<(div|section|article|main)\b[^>]*(?:class|id)=["'][^"']*(descri|detail|offre|annonce|job|mission|poste|content)[^"']*["'][^>]*>/gi)) {
    // On prend le texte qui suit l'ouverture du bloc, borné à 20 000 caractères de HTML
    const morceau = h.slice(m.index, m.index + 20000).replace(/<[^>]*$/, '');
    const t = htmlVersTexte(morceau).replace(/\n{3,}/g, '\n\n').trim();
    const paragraphes = (morceau.match(/<(p|li)\b/gi) || []).length;
    if (t.length > 400 && paragraphes >= 3) blocs.push({ t, score: paragraphes * 50 + Math.min(t.length, 6000) });
  }
  if (!blocs.length) return null;
  blocs.sort((a, b) => b.score - a.score);
  const propre = blocs[0].t.split('\n').map((l) => l.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((l) => l && l !== '-' && !/^-?\s*(retour recherche|exporter en pdf|imprimer|partager sur|ajouter au panier|signaler|aide contextuelle|fermer|×)/i.test(l))
    .join('\n');
  const entites = (t) => t.replace(/&#0*39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
  if (/page non trouv|n'existe pas|erreur 404|offre (n'est plus|a été) (disponible|pourvue|dépubliée)/i.test(propre.slice(0, 600))) return null;
  return { description: entites(propre).slice(0, 8000).replace(/\n/g, '<br>') };
}
async function lireAnnonce(url) {
  const ctrl = new AbortController(); const minuteur = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; recherche-emploi/1.0)', 'Accept-Language': 'fr-FR,fr' } });
    if (!r.ok) { noterRaison(r.url || url, 'erreur ' + r.status); return null; }
    if (!/html/i.test(r.headers.get('content-type') || '')) { noterRaison(r.url || url, 'pas une page'); return null; }
    if (/(^|\.)jooble\./i.test(new URL(r.url || url).hostname)) { noterRaison(r.url || url, 'page Jooble (extrait seulement)'); return null; }
    const html = await r.text();
    const jp = trouverJobPosting(html) || texteDeSecours(html);
    if (!jp) { noterRaison(r.url || url, /window\.location|http-equiv=["']?refresh/i.test(html) ? 'redirection en JavaScript' : 'pas de fiche JobPosting'); return null; }
    const texte = htmlVersTexte(jp.description).replace(/\n{3,}/g, '\n\n').trim();
    if (texte.length < 300) { noterRaison(r.url || url, 'texte trop court'); return null; }
    noterRaison(r.url || url, 'lue');
    const lieu = [].concat(jp.jobLocation || [])[0]?.address;
    return { texte, entreprise: jp.hiringOrganization?.name || '', ville: lieu?.addressLocality || '', cp: lieu?.postalCode || '' };
  } catch (e) { noterRaison(url, e.name === 'AbortError' ? 'trop lente' : 'injoignable'); return null; } finally { clearTimeout(minuteur); }
}
{
  // Les pages Jooble refusent la lecture (403) : seules les annonces des alertes e-mail sont complétées
  const aCompleter = offres.filter((o) => /alerte e-mail/.test(o.source || ''));
  let repris = 0, lus = 0, echecs = 0;
  const file = [];
  for (const o of aCompleter) {
    const a = ancien[o.id];
    if (a) { o.description = a.description; o.texteComplet = true; if (!o.entreprise && a.entreprise) o.entreprise = a.entreprise; repris++; }
    else file.push(o);
  }
  const max = 150;
  const travail = file.slice(0, max);
  const ouvrier = async () => {
    while (travail.length) {
      const o = travail.shift();
      const r = await lireAnnonce(o.url);
      if (!r) { echecs++; continue; }
      lus++;
      const alerte = /alerte e-mail/.test(o.source);
      o.description = r.texte + (alerte ? `\n\n(Annonce reçue par alerte e-mail ${o.source.replace(' (alerte e-mail)', '')}.)` : '');
      o.texteComplet = true;
      if (!o.entreprise && r.entreprise) o.entreprise = r.entreprise;
      if (!o.lat && r.ville) { const v = await geocoderVille(r.ville, r.cp); if (v) Object.assign(o, { lieu: v.nom, lat: v.lat, lng: v.lng, zoneLarge: false }); }
      await sleep(300);
    }
  };
  await Promise.all([ouvrier(), ouvrier(), ouvrier(), ouvrier()]);
  const msg = `${aCompleter.length} annonces à compléter : ${repris} déjà connues, ${lus} lues sur le site, ${echecs} sans texte lisible${file.length > max ? `, ${file.length - max} reportées à demain` : ''}`;
  console.log('Texte complet : ' + msg);
  etat['Texte complet'] = { detail: [msg, ...Object.entries(raisonsLecture).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k} (${n})`)] };
}

/* ---------- Commune lue dans le texte, pour les annonces sans lieu précis (souvent EURES : « Gironde ») ---------- */
// Les communes de Gironde viennent de geo.api.gouv.fr. On retient d'abord une commune annoncée comme lieu
// (« poste basé à Libourne », « Lieu : Mérignac », « Pessac (33) »), sinon la première citée clairement.
// Les noms qui sont aussi des appellations de vin ne comptent que s'ils sont annoncés comme lieu.
const AMBIGUES = new Set(['salles', 'margaux', 'pauillac', 'pomerol', 'sauternes', 'saint emilion', 'barsac', 'fronsac', 'cadillac', 'loupiac', 'saint estephe', 'saint julien beychevelle', 'listrac medoc', 'moulis en medoc', 'lalande de pomerol', 'blaye', 'bourg', 'graves', 'mios', 'tresses', 'gours']);
const LIEU_ANNONCE = /(bas[ée]e?s?|situ[ée]e?s?|localis[ée]e?s?|implant[ée]e?s?|poste|agence|site|si[èe]ge|lieu(?: de travail)?|ville|secteur|commune|r[ée]sidence|[ée]tablissement|magasin|bureaux?|au sein de|sur)\s*(?::|à|a|de|d'|du|sur|en)?\s*(?:la commune de |l'agence de |notre agence de |notre site de )?$/i;
const PAS_LE_LIEU = /(min(?:utes)?|km|heures?|proche|pr[èe]s|portes?|sud|nord|est|ouest|autour|environs|r[ée]gion|m[ée]tropole|agglom[ée]ration|rive droite|rive gauche|entre|et|ou|vers)\s*(?:de|d'|du|des)?\s*$/i;
let communes33 = null;
async function chargerCommunes() {
  if (communes33) return communes33;
  try {
    const l = await (await fetch('https://geo.api.gouv.fr/departements/33/communes?fields=nom,centre')).json();
    communes33 = l.filter((c) => c.centre).map((c) => {
      const motif = c.nom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[- ]/g, '[- ]').replace(/^Saint\b/, '(?:Saint|St)').replace(/^Sainte\b/, '(?:Sainte|Ste)');
      return { nom: c.nom, cle: norm(c.nom), lat: c.centre.coordinates[1], lng: c.centre.coordinates[0],
        re: new RegExp(`(?<![\\p{L}-])(?:${motif}|${motif.toUpperCase()})(?![\\p{L}]|[-–]\\p{L})`, 'gu') };
    }).sort((a, b) => b.nom.length - a.nom.length);
  } catch { communes33 = []; }
  return communes33;
}
function communeDansTexte(titre, texte, liste) {
  // Le lieu écrit dans l'intitulé (« … - 33 - Bordeaux », « … à Pessac ») passe avant le texte
  for (const c of liste) {
    for (const m of String(titre || '').matchAll(c.re)) {
      const avant = titre.slice(Math.max(0, m.index - 40), m.index);
      if (!PAS_LE_LIEU.test(avant) && (!AMBIGUES.has(c.cle) || LIEU_ANNONCE.test(avant))) return c;
    }
  }
  const t = String(texte || '');
  let loin = null;
  for (const c of liste) {
    for (const m of t.matchAll(c.re)) {
      const avant = t.slice(Math.max(0, m.index - 40), m.index), apres = t.slice(m.index + m[0].length, m.index + m[0].length + 8);
      if (PAS_LE_LIEU.test(avant)) continue;
      const annonce = LIEU_ANNONCE.test(avant) || /^\s*\(\s*33/.test(apres) || /33\d{3}\s*$/.test(avant);
      if (annonce) return c;
      if (AMBIGUES.has(c.cle)) continue;
      if (c.cle === 'bordeaux' && !/(?:^|\s)(à|a)\s*$/i.test(avant)) continue;
      if (!loin || m.index < loin.pos) loin = { c, pos: m.index };
    }
  }
  return loin?.c || null;
}
{
  const sansLieu = offres.filter((o) => !o.lat);
  if (sansLieu.length) {
    const liste = await chargerCommunes();
    let trouves = 0;
    for (const o of sansLieu) {
      const c = communeDansTexte(o.intitule, o.description || '', liste);
      if (c) { Object.assign(o, { lieu: c.nom, lat: c.lat, lng: c.lng, zoneLarge: false, lieuDuTexte: true }); trouves++; }
    }
    const msg = `${sansLieu.length} annonces sans commune : ${trouves} placées grâce à la commune citée dans le texte, ${sansLieu.length - trouves} restent « Gironde »${liste.length ? '' : ' (liste des communes indisponible)'}`;
    console.log('Lieux : ' + msg);
    etat['Lieux'] = { detail: [msg] };
  }
}

// Annonce qui exige une langue étrangère (Claire n'en parle pas) : « anglais courant », « bilingue », niveau B2…
// Une langue seulement « appréciée » ou « un plus » ne compte pas. Une annonce rédigée en anglais compte.
const LANGUES = /\b(anglais|anglaise|english|allemand|espagnol|italien|portugais|neerlandais|chinois|mandarin|arabe|russe|japonais|langues? etrangeres?|bilingue|trilingue|multilingue)\b/;
const FACULTATIF = /\b(un plus|apprecie|appreciee|appreciees|serait un|atout|souhaite|souhaitee|souhaitable|idealement|bonus|serait apprecie|est un plus|constitue un plus)\b/;
const EXIGE = /(bilingue|trilingue|courant|exig|obligatoire|indispensable|maitris|professionnel|fluent|requis|imperati|necessaire|operationnel|toeic|toefl|aisance|capacite a|pratique|natif|native|langue de travail|connaissance|\b(niveau|lu|ecrit|parle|oral|orale|basique|notions|b1|b2|c1|c2)\b)/;
function exigeLangue(o, normer) {
  if (/\b(bilingue|trilingue)\b/.test(normer(o.intitule || ''))) return 'bilingue';
  const t = normer(`${o.intitule || ''} ${o.description || ''}`);
  const re = new RegExp(LANGUES.source, 'g');
  for (const m of t.matchAll(re)) {
    // Fenêtre autour de la langue citée : ce qui est dit juste avant et juste après
    const avant = t.slice(Math.max(0, m.index - 70), m.index), apres = t.slice(m.index, m.index + 90);
    const fenetre = avant.slice(-45) + ' ' + apres;
    if (FACULTATIF.test(fenetre)) continue;
    if (/^(bilingue|trilingue|multilingue)$/.test(m[1]) || EXIGE.test(fenetre)) return fenetre.trim().replace(/\s+/g, ' ').slice(0, 110);
  }
// Annonce rédigée en anglais
  const mots = normer(o.description || '').split(/\s+/);
  const en = mots.filter((w) => /^(the|and|you|your|with|our|for|will|are|we|of|to|in|is|be)$/.test(w)).length;
  if (mots.length > 60 && en / mots.length > 0.08) return 'annonce rédigée en anglais';
  return '';
}

/* ---------- Exclusions posées dans l'appli (fenêtre « Pourquoi écarter ? ») ---------- */
{
  const ex = config.exclusions || {};
  const mots = (ex.mots || []).map(norm).filter(Boolean), emp = (ex.employeurs || []).map(norm).filter(Boolean);
  const siteDe = (src) => (/alerte e-mail/.test(src) ? '' : (/^Jooble \((.+)\)/.exec(src) || [])[1]) || String(src).replace(/ \(alerte e-mail\)$/, '');
  const avant = offres.length;
  for (let i = offres.length - 1; i >= 0; i--) {
    const o = offres[i], t = ` ${norm(o.intitule)} `, e = norm(o.entreprise);
    if (mots.some((m) => t.includes(` ${m} `) || t.includes(m))
      || (e && emp.some((m) => e.includes(m)))
      || (ex.contrats || []).includes(o.typeContrat)
      || (ex.tempsPartiel && /partiel/i.test(o.dureeTravail || ''))
      || (ex.sites || []).includes(siteDe(o.source))
      || (ex.langues !== false && exigeLangue(o, (x) => norm(x).replace(/[^a-z0-9]+/g, ' ')))) offres.splice(i, 1);
  }
  if (avant !== offres.length) console.log(`Exclusions : ${avant - offres.length} annonces écartées selon les règles de l'appli`);
  etat['Exclusions'] = { detail: [`${avant - offres.length} annonces non récupérées (règles posées dans l'appli)`] };
}

/* ---------- Doublons entre sources : une seule annonce, avec toutes ses sources ---------- */
const PRIORITE = (o) => (/^EURES/.test(o.source) ? 0 : /Service Public/.test(o.source) ? 1 : /alerte e-mail/.test(o.source) ? 2 : /^Jooble/.test(o.source) ? 3 : 4);
const MOTS_GENRE = new Set(['h', 'f', 'x', 'hf', 'fh', 'hfx', 'fhx', 'e', 'cdi', 'cdd', 'interim', 'alternance', 'stage']);
const cleTitre = (t) => norm(t).split(' ').filter((m) => m && !MOTS_GENRE.has(m)).map((m) => racine(m)).join(' ');
const cleLieu = (o) => norm(String(o.lieu || '').replace(/\(.*?\)/g, '').replace(/\b\d{5}\b/, '')).replace(/ cedex.*$/, '');
const memeEmployeur = (a, b) => {
  const x = norm(a.entreprise), y = norm(b.entreprise);
  if (!x || !y) return true;
  const sans = (s) => s.replace(/\b(mairie|ville|commune|de|du|la|le|les|sas|sa|sarl|groupe)\b/g, '').replace(/\s+/g, ' ').trim();
  const u = sans(x), v = sans(y);
  return u === v || u.includes(v) || v.includes(u) || u.slice(0, 10) === v.slice(0, 10);
};
const vusId = new Set();
const parCle = new Map();
const uniques = [];
let fusionnees = 0;
for (const o of [...offres].sort((a, b) => PRIORITE(a) - PRIORITE(b) || String(a.id).localeCompare(String(b.id)))) {
  if (vusId.has(o.id)) continue;
  vusId.add(o.id);
  const cle = `${cleTitre(o.intitule)}|${cleLieu(o)}`;
  const groupe = parCle.get(cle) || [];
  // Deux annonces d'une même source sont deux postes distincts : on ne fusionne qu'entre sources différentes.
  const groupeSrc = (x) => PRIORITE(x);
  const principale = groupe.find((p) => memeEmployeur(p, o) && groupeSrc(p) !== groupeSrc(o) && !(p.autresSources || []).some((x) => groupeSrc(x) === groupeSrc(o)));
  if (principale) {
    fusionnees++;
    principale.autresIds = [...(principale.autresIds || []), o.id];
    principale.autresSources = [...(principale.autresSources || []), { source: o.source, url: o.url }];
    if (!principale.entreprise && o.entreprise) principale.entreprise = o.entreprise;
    if (!principale.employeurSuivi && o.employeurSuivi) principale.employeurSuivi = o.employeurSuivi;
    if (!principale.lat && o.lat) Object.assign(principale, { lieu: o.lieu, lat: o.lat, lng: o.lng, zoneLarge: false });
    if ((o.description || '').length > (principale.description || '').length + 200 && !principale.texteComplet) principale.description = o.description;
    continue;
  }
  groupe.push(o); parCle.set(cle, groupe); uniques.push(o);
}
{
  const parEmp = {};
  for (const o of uniques) if (o.employeurSuivi) parEmp[o.employeurSuivi] = (parEmp[o.employeurSuivi] || 0) + 1;
  etat['Employeurs suivis'] = { offres: Object.values(parEmp).reduce((a, b) => a + b, 0), detail: employeurs.map((n) => `${n} : ${parEmp[n] || 0}`) };
}
console.log(`Doublons : ${fusionnees} annonces fusionnées avec la même offre d'une autre source`);
etat['Doublons'] = { detail: [`${fusionnees} annonces fusionnées`] };
uniques.sort((a, b) => (b.dateCreation || '').localeCompare(a.dateCreation || ''));

await mkdir(new URL('../data/', import.meta.url), { recursive: true });
await writeFile(
  new URL('../data/offres.json', import.meta.url),
  JSON.stringify({ genere: new Date().toISOString(), demo, sources, etat, motsCles, nombre: uniques.length, offres: uniques }, null, 1),
);
console.log(`${uniques.length} offres écrites (${sources.join(' + ')})${demo ? ' — mode démonstration : métier non renseigné' : ''}`);
