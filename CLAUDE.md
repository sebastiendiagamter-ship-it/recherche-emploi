# Projet : Ma recherche d'emploi (Claire)

Web app statique sur GitHub Pages, utilisée sur iPhone et PC. Tout est en français, y compris le code (noms de fonctions et commentaires).

- `index.html` : toute l'appli (HTML + CSS + JS vanilla, Leaflet via cdnjs). Pas de build ni de framework.
- État dans `localStorage` (`rechercheEmploi.v1`). Les réglages propres à l'appareil (clé Claude, jeton GitHub, phrase) sont dans `rechercheEmploi.appareil` et ne sont jamais synchronisés.
- Synchro : état chiffré AES-GCM (PBKDF2) dans un Gist secret ; `fusionner()` fusionne par `maj` (candidatures, offres manuelles), par `m` (tri des offres) et par `majReglages` (profil, zone).
- Bilan : calculé depuis `S.journal` (`vue`, `gardee`, `envoi`, `relance`, `entretien`), un seul événement par offre ou candidature, sauf pour `relance`.
- Recherche : pas d'API Indeed ; l'onglet Offres propose des recherches pré-remplies (Indeed, France Travail, LinkedIn, Hellowork) par métier et cercle (`liensRecherche`), et « Ajouter une offre » analyse un lien ou un texte partagé (`analyserCollage`). Bouton favori (`codeFavori`, bookmarklet) : sur une page Indeed (testids `vj-job-title`, `company-info-metadata`, description `.simple-job-description-html` / `#jobDescriptionText`), il ouvre l'appli sur `#ajout=<JSON>` et le formulaire se pré-remplit (`router`). Pas d'extraction automatique d'Indeed (pas d'API, conditions d'utilisation). Commune du centre : `S.zone.commune` (geo.api.gouv.fr).
- Offres automatiques : `data/offres.json` (vide pour l'instant, cron du workflow en pause), régénéré chaque matin par `.github/workflows/offres.yml` → `scripts/fetch-offres.mjs`. Source principale : API Adzuna (secrets `ADZUNA_APP_ID` / `ADZUNA_APP_KEY`, descriptions = résumés). France Travail (`FT_CLIENT_ID` / `FT_CLIENT_SECRET`) est essayé en plus mais son API Offres d'emploi n'est plus en libre-service (accès sur demande) : l'échec est ignoré. Le filtre du cercle se fait dans l'appli.
- CV : import (pdf.js et mammoth chargés à la demande depuis cdnjs), étude par Claude → `S.profil.analyse` (métiers, mots-clés). « Chercher des offres pour ces métiers » remplit `profil.motsCles` et, avec le jeton GitHub, réécrit `config.json` via l'API puis relance le workflow.
- Ne jamais mettre de données personnelles (CV, candidatures) dans le dépôt.
