# Trafic LAT

Trafic IA pour Microsoft Flight Simulator 2024 :

- les avions **Les Ailes Tricolores** font le programme du jour de la compagnie (au parking, repoussage, roulage, vol, arrivée) ;
- les **autres compagnies** volent avec leurs **horaires réels** (vrais vols du même jour la semaine passée, données gratuites OpenSky) ;
- les avions utilisent les **modèles et livrées FSLTL** installés dans le dossier Community.

## Il faut

- MSFS 2024 sur PC ;
- le trafic **FSLTL** (gratuit) installé dans le dossier Community ;
- pour les autres compagnies : un compte **OpenSky** gratuit et un client API (Client ID + Client secret) à mettre dans les Réglages.

Pensez à couper le trafic IA de base dans les options du simulateur.

## Développement

```
npm install
npm test        # tests du moteur, sans MSFS
npm start       # lance l'appli
```

- Version de test : pousser une branche `test-…` → l'installateur est rangé dans l'onglet Actions.
- Publier une version : changer la version dans `package.json`, compléter `src/changelog.json`, pousser le tag `vX.Y.Z`.
