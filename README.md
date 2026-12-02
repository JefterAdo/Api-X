# X (Twitter) Keyword Watchdog & Crisis Radar (Auto-Hébergé)

API REST multi-clients **100 % auto-hébergée** (`PORT=3002`) conçue pour **n8n** et **Hermès**, dédiée à la veille temps réel sur X (Twitter).

## Fonctionnalités clés

1. **Interception GraphQL X propriétaire (`playwright-session`)** :
   - Intercepte `SearchTimeline`, `UserTweets` et `TweetDetail` tout en bloquant les médias lourds (`media`, `image`, `font`).
   - Supporte les opérateurs natifs X (`-is:retweet`, `lang:fr`, `since:YYYY-MM-DD`, onglet `Latest` / `live`).
   - **Pool de sessions multi-comptes (`cookies.json`)** avec suivi automatique de `x-rate-limit-remaining` : bascule sur le compte suivant dès qu'une session approche de son quota par tranche de 15 min.
2. **Extracteur HTTP rapide sans cookies (`syndication`)** :
   - Pour lire instantanément les métadonnées d'un tweet précis (`GET /v1/tweet/detail?url=...`) via l'endpoint syndication public.
3. **Veille & Détection de Crise (« Ratio / Bad Buzz »)** :
   - Distinction `original` / `quote` / `reply` / `retweet` + extraction des textes longs (X Premium `note_tweet`) et des textes cités (`quotedText`).
   - Filtrage NFKD anti-spam sur texte + citation + auteur.
   - Scores : `viralityScore`, `velocityPerHour`, `viewsPerHour` et `controversyRatio = replies / max(likes, 1)`.
4. **Prêt pour n8n & Hermès** :
   - Déduplication persistante atomique par client (`./data/seen-workspaces/<workspace>.json`).
   - Spécification `openapi.yaml` prête à importer dans Hermès ou Postman.

## Démarrage rapide

```bash
npm install
npm run build
npm test
npm run api
```
