# Capture · Dendro App

Capture une zone ou un écran, monte tes vidéos et retrouve chaque fichier grâce à la recherche de texte.

## Ajouter l’onglet

Dans une édition modulaire de **Dendro App** sous Windows, ouvre **Modules**, colle le lien ci-dessous et clique sur **Ajouter**. Valide la sélection et relance l’application si elle te le propose.

```text
https://github.com/Valeence/Dendro-Capture
```

Le dépôt est public. La version 1.21.1 en préparation permet le téléchargement sans compte GitHub. Avec la 1.21.0, connecte d’abord [GitHub CLI](https://cli.github.com/) avec `gh auth login`. Dendro vérifie la signature du fichier `dendro-capture-win-x64.dmod` qui correspond exactement au lanceur installé. Les sources Git ne sont jamais exécutées lors de l’ajout.

## Envoyer des captures

Dans la 1.21.1 en préparation, utilise l’adresse HTTPS finale de ton API Dendro Studios. Les redirections sont refusées. HTTP est réservé au développement sur la machine locale. Si ton serveur était accessible uniquement par HTTP à distance, active HTTPS puis associe de nouveau l’ordinateur. Les captures stockées localement restent disponibles.

Capture utilise [FFmpeg 9.1 et ses sources](https://github.com/Valeence/Dendro-Capture/releases/tag/ffmpeg-9.1-win64-1) pour les traitements vidéo locaux.

## Développer

Les vues React et le montage se trouvent dans `src/`. Le dossier `native/` contient la capture, les enregistrements, la médiathèque et les intégrations de partage. Les commandes Tauri sont enregistrées par `commands.rs`. L’OCR et FFmpeg sont assemblés dans ce module à la compilation.

Le manifeste [dendro.module.json](dendro.module.json) indique l’identité, la version et les libellés de cet onglet. Le code est versionné ici. La compilation des bibliothèques et du lanceur partage les types Rust du [socle](https://github.com/Valeence/Dendro-App/tree/modules-github), avec la même chaîne de compilation et les mêmes dépendances.

1. Si tu as accès au socle privé, clone sa branche `modules-github` et exécute `npm ci --ignore-scripts` puis `npm run modules:sync` à sa racine.
2. Dans `extensions/capture`, crée une branche de travail. Ce répertoire est un dépôt Git distinct.
3. Depuis la racine du socle, exécute `npm run build:unsigned` sous Windows x64, puis essaie le module dans `artifacts/development/DendroApp.exe`.
4. Pour une nouvelle édition, publie le commit de ce module et actualise son entrée dans `modules/sources.lock.json` du socle. Suis le [guide des modules](https://github.com/Valeence/Dendro-App/blob/modules-github/docs/Modules.md) pour les tests et la publication des paquets compatibles.

Consulte [SECURITY.md](SECURITY.md) pour signaler un problème en privé.
