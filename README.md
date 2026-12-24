<div align="center">

![Alex Drive : films et séries de la maison](docs/banniere.png)

# 🟥 ALEX DRIVE

**Ta vidéothèque Freebox, avec l'expérience Netflix.**

![React](https://img.shields.io/badge/React-19-E50914?style=flat-square&logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-E50914?style=flat-square&logo=typescript&logoColor=white)
![Fastify](https://img.shields.io/badge/Fastify-5-141414?style=flat-square&logo=fastify&logoColor=white)
![Tailwind](https://img.shields.io/badge/Tailwind-4-141414?style=flat-square&logo=tailwindcss&logoColor=white)
![TMDB](https://img.shields.io/badge/TMDB-API-141414?style=flat-square&logo=themoviedatabase&logoColor=white)

</div>

---

## ✦ Aperçu

![Accueil : bannière plein écran d'une série](docs/captures/accueil.jpg)

| Reprise de lecture et Ma liste | Épisodes par saison |
|---|---|
| ![Rangées d'affiches avec progression de lecture](docs/captures/rangees.jpg) | ![Fiche d'une série avec ses épisodes](docs/captures/episodes.jpg) |
| **Profils** | **Recherche instantanée** |
| ![Écran de choix du profil](docs/captures/profils.jpg) | ![Résultats de recherche](docs/captures/recherche.jpg) |

**Sur mobile**

<p align="center">
  <img src="docs/captures/mobile-accueil.jpg" width="30%" alt="Accueil sur mobile">
  <img src="docs/captures/mobile-rangees.jpg" width="30%" alt="Rangées d'affiches sur mobile">
  <img src="docs/captures/mobile-fiche.jpg" width="30%" alt="Fiche d'un film sur mobile">
</p>

<sub>Interface réelle, avec un catalogue de démonstration : films, séries, noms et affiches sont fictifs.</sub>

## ✦ L'expérience

- **Qui est-ce ?** : écran de profils, accès direct depuis la maison (invités compris), code PIN à distance, **profil enfant** (animation et films familiaux uniquement)
- **Espaces extérieurs** : hors de la maison, un visiteur crée son propre espace (nom + mot de passe), ne voit pas les profils de la maison et peut télécharger, sans bouton Lecture
- **Bannière plein écran** qui défile toute seule, rangées horizontales fluides (souris, tactile, pavé tactile)
- **Catégories = tes dossiers** : ton rangement sur le disque devient le catalogue, sagas rangées dans l'ordre, séries détectées via TMDB
- **Fiches complètes** : affiches HD (WebP), synopsis, casting cliquable, bandes-annonces sans interface YouTube, épisodes par saison
- **Recherche instantanée**, Ma liste, reprise de lecture (retirable), « Les mieux notés »
- **Lecteur** : épisode suivant avec décompte, panneau Épisodes / Saga, plein écran paysage sur mobile
- **Son partout** : les pistes Dolby (AC3 / E-AC3) sont converties en AAC stéréo par le site lui-même ; VLC reste proposé pour le Dolby 5.1
- **Mobile** : barre d'onglets en bas, aperçu complet à glisser (lecture, bande-annonce, épisodes, saga)
- **Lecture et téléchargement** servis directement par la Freebox, PC éteint
- **Synchro et son depuis le site** : automatiques à l'ouverture, ou bouton dans Synchronisation (sans PC)

## ✦ Comment ça marche

```
Disque Freebox ──API Freebox OS──▶ Scan + TMDB ──FTP──▶ Hébergeur web (site privé)
       ▲                                                          │
       └────────────── lecture / téléchargement ◀─────────────────┘
```

Le site (pochettes, fiches) est hébergé chez ton hébergeur ; les vidéos ne quittent jamais la Freebox.
Le site ne peut ni ajouter ni supprimer de fichiers sur le disque : pour ajouter un film, le déposer sur la Freebox puis lancer « Vérifier les nouveautés ».

## ✦ Démarrage

```powershell
Copy-Item .env.example .env   # renseigner TMDB, Freebox, FTP, code PIN
npm run setup
npm run dev                   # http://localhost:5173
```

## ✦ Publication

Double-cliquer sur **`deploy.bat`** : scan du disque, pochettes TMDB, liens Freebox et mise en ligne FTP.

| Commande | Effet |
|---|---|
| `deploy.bat` | Scan + liens + mise en ligne |
| `.\deploy.ps1 -SansScan` | Mise en ligne du catalogue actuel |
| `.\deploy.ps1 -SiteSeul` | Interface + catalogue, sans scan |

## ✦ Synchro et son, depuis le site

Avec `SYNC_HEBERGEUR=true` dans `.env`, puis un `deploy.bat`, le site se met à jour sans le PC : à l'ouverture (une fois par heure au plus) ou depuis Synchronisation, l'hébergeur interroge la Freebox à distance, reconnaît les nouveaux films via TMDB et met le catalogue à jour.

- Il faut l'accès distant HTTPS de Freebox OS et un domaine avec certificat valide (déjà nécessaires pour la lecture).
- Son Dolby ou DTS (MKV, MP4) : l'hébergeur extrait la piste (`server/src/php/son.php`), l'appareil qui a le site ouvert la convertit en AAC (`client/src/lib/soundSync.ts`) et la renvoie ; l'hébergeur la range alors sur la Freebox dans `.AlexFlix-audio`, dossier masqué unique pour tous les sons (le renommer coupe leurs liens). Automatique à la maison ; ailleurs, bouton « Convertir » dans Synchronisation. Un son disparu est refait à la synchro suivante.
- Les liens de partage Freebox sont renouvelés pendant la synchro, 30 jours avant leur expiration. Toujours un par un : des créations simultanées font planter l'API de la Freebox.
- Le PC ne sert qu'à publier une nouvelle version du site : il ne convertit rien et aucun programme n'y tourne en fond.
- Le jeton Freebox et la clé TMDB sont alors stockés chez l'hébergeur (`ap-cloud.php`, jamais servi). Pour les retirer : `SYNC_HEBERGEUR=false` puis `deploy.bat`.
- `deploy.ps1 -SiteSeul` republie le catalogue du PC : un film ajouté entre-temps par la synchro directe revient à la synchro suivante.

## ✦ Stack

`React 19` · `Vite` · `Tailwind 4` · `Swiper` · `Framer Motion` · `Fastify 5` · `TypeScript` · `FFmpeg` · `API TMDB` · `API Freebox OS`

## ✦ Sécurité

Aucun identifiant dans le dépôt : tout est dans `.env` et `data/` (ignorés par Git). Site non indexé, HTTPS forcé, PIN et mots de passe limités en tentatives.

Les espaces extérieurs sont dans `.ap-membres.json`, chez l'hébergeur, à part des profils de la maison ; « Gérer les profils » permet de les supprimer. Les vidéos restent servies par des liens de partage Freebox : une personne qui a un lien peut l'ouvrir, dans VLC par exemple, jusqu'à son expiration.

---

<div align="center"><sub>Projet personnel · Non affilié à Netflix · Données et images : TMDB</sub></div>
