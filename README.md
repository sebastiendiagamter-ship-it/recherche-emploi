# Ma recherche d'emploi

Web app (iPhone + PC) pour la recherche d'emploi de Claire :
offres du jour (Adzuna) dans un cercle réglable autour de la maison, suivi des candidatures avec relances, lettre de motivation et préparation d'entretien avec Claude, bilan de la semaine.

## Contenu

| Fichier | Rôle |
|---|---|
| `index.html` | L'appli (une seule page, aucune installation) |
| `data/offres.json` | Les offres affichées. Contient d'abord des **offres d'exemple**, remplacées au premier lancement de la récupération |
| `config.json` | Métier(s) et départements à surveiller |
| `scripts/fetch-offres.mjs` | Récupère les offres via l'API Adzuna (et France Travail si l'accès est accordé) |
| `.github/workflows/offres.yml` | Lance la récupération chaque matin (~6 h) |
| `manifest.webmanifest`, `*.png` | Icône et installation sur l'écran d'accueil |

## Mise en route (≈ 20 min)

1. **Dépôt GitHub** : créer un dépôt (ex. `recherche-emploi`) et y déposer tous les fichiers, dossiers `.github` et `data` compris.
2. **GitHub Pages** : Settings → Pages → *Deploy from a branch* → `main` / `(root)`. L'adresse de l'appli s'affiche après une minute.
3. **Compte Adzuna** (source des offres) : sur <https://developer.adzuna.com/signup>, créer un compte gratuit (usage « Personal job search »). Le tableau de bord affiche l'**App ID** et l'**App Key**.
4. **Secrets** : dans le dépôt, Settings → Secrets and variables → Actions → *New repository secret* :
   - `ADZUNA_APP_ID` = App ID
   - `ADZUNA_APP_KEY` = App Key
   - (facultatif) `FT_CLIENT_ID` / `FT_CLIENT_SECRET` : identifiants francetravail.io. L'API « Offres d'emploi » de France Travail n'est plus en libre-service (accès sur demande via le formulaire de contact de francetravail.io) ; tant qu'elle n'est pas accordée, cette source est ignorée sans erreur.
5. **Premier lancement** : onglet Actions → « Offres du jour » → *Run workflow*. Les vraies offres remplacent les exemples. Ensuite, la récupération tourne seule chaque matin.
6. **Le métier** (dès que Claire le donne) : dans `config.json`, remplir `motsCles`, par exemple `["assistante administrative", "secrétaire"]`, et/ou `codesROME`. Tant que c'est vide, l'appli reçoit toutes les offres publiées la veille en Gironde.
   Dans l'appli, **Réglages → Métiers et mots-clés** sert à classer les offres par pertinence.

## Installer l'appli

- **iPhone** : ouvrir l'adresse dans Safari → bouton Partager → *Sur l'écran d'accueil*.
- **PC** : ouvrir l'adresse dans Chrome ou Edge → icône « Installer » dans la barre d'adresse (ou simple favori).

## Offres Indeed

Indeed n'a pas d'API publique : l'appli ne va pas chercher ses offres toute seule. Elle propose :
- dans l'onglet **Offres**, des recherches prêtes (Indeed, France Travail, LinkedIn, Hellowork) pour chaque métier, dans le cercle autour de la maison ;
- sur **ordinateur**, le bouton **« ➕ Ma recherche d'emploi »** à glisser une fois dans la barre de favoris : sur une offre Indeed, un clic l'envoie dans l'appli avec le poste, l'entreprise, la ville, le contrat, le salaire et le texte complet de l'annonce ;
- sur **iPhone**, Partager → Copier dans l'offre Indeed, puis « ＋ Ajouter une offre » et coller ;
- les **alertes e-mail Indeed** (sur la page de résultats) pour recevoir chaque jour les nouvelles offres.

## Le cercle de recherche

Réglages → Zone de recherche : taper l'adresse de la maison puis « Centrer », ou déplacer le point sur la carte, et régler le rayon (2 à 80 km). Le filtre s'applique immédiatement, sans attendre le lendemain. Les offres sont récupérées dans un rayon de 60 km autour de Bordeaux (`adzuna` dans `config.json`) : agrandir `rayonKm` si le cercle de l'appli va plus loin.

## Synchronisation iPhone ↔ PC

Sans synchronisation, chaque appareil garde ses propres données. Pour les partager :

1. Sur <https://github.com/settings/tokens> : *Generate new token (classic)*, cocher **`gist`** et **`public_repo`**, sans expiration ou avec une longue durée. (`public_repo` permet à l'appli de régler la récupération du matin sur les métiers choisis après l'étude du CV.)
2. Dans l'appli, Réglages → Synchronisation : coller ce jeton et choisir une **phrase secrète**. Faire de même sur l'autre appareil avec **le même jeton et la même phrase**.

Les données (candidatures, CV, lettres) sont chiffrées sur l'appareil (AES-256) avant d'être envoyées dans un Gist secret. Sans la phrase, le contenu est illisible. **Si la phrase est perdue, la copie synchronisée l'est aussi** : penser à « Exporter mes données » de temps en temps.

## Mon CV : étude et métiers proposés

Réglages → **Mon CV** → « Importer mon CV » (PDF, Word .docx, texte, ou photo). Le texte est lu sur l'appareil, puis « Étudier mon CV » demande à Claude :
un résumé du profil, 5 à 8 métiers à viser (avec le niveau d'adéquation et les mots-clés utilisés dans les offres), les compétences repérées et 3 conseils pour améliorer le CV.

Cocher les métiers retenus puis « Chercher des offres pour ces métiers » :
- les offres sont aussitôt classées selon ces métiers ;
- si un jeton GitHub est renseigné, l'appli met aussi à jour `config.json` et relance la récupération : les offres de ces métiers arrivent quelques minutes plus tard, puis chaque matin.

Un CV scanné ou pris en photo n'a pas de texte lisible : il faut alors une clé API Claude (Claude lit directement le document) ou coller le texte à la main.

## Claude (lettres et entretiens)

- **Sans réglage** : le bouton ✨ copie la consigne (offre + CV) et ouvre claude.ai. Si la consigne n'est pas déjà dans la zone de saisie, la coller, puis recopier la réponse dans l'appli.
- **Avec une clé API** (<https://console.anthropic.com>) : la lettre s'écrit directement dans l'appli. La clé reste sur l'appareil où elle est saisie et n'est pas synchronisée.

Dans les deux cas, Claude ne doit rien inventer : les éléments manquants apparaissent entre [crochets] à compléter.

## Confidentialité

- Le dépôt ne contient **que des offres publiques**. Le CV, les candidatures et les clés ne sont jamais écrits dans le dépôt.
- Ne pas committer de fichier d'export (`recherche-emploi-*.json`).
