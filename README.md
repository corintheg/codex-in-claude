# Codex in Claude

[Codex in Claude sur GitHub](https://github.com/corintheg/codex-in-claude) permet de basculer une session Claude Code vers Codex sur Windows et Debian. La version 0.6.1 utilise un bandeau lorsque le client le demande. En Remote Control, utilise les raccourcis si le bandeau est absent.

## Installation depuis GitHub

Une fois les sources publiées sur la branche par défaut, exécute ces commandes dans un terminal avec le compte qui lance Claude Code. Sur Debian, vérifie que le processus Remote Control trouve `codex` dans son PATH et que `codex login status` confirme la connexion. Sur Windows, le plugin cherche aussi le programme fourni avec l’application Codex.

```sh
claude plugin marketplace add corintheg/codex-in-claude
claude plugin list
```

Repère les autres plugins nommés codex. Pour éviter les doublons, désactive l’ancienne copie sur la machine concernée avant de basculer. Sur la VM, la commande est `claude plugin disable codex@vm-claude-local`. Garde la sauvegarde jusqu’au premier test réussi. En cas d’échec, désactive la nouvelle copie puis réactive l’ancienne avec `claude plugin enable codex@vm-claude-local`.

```sh
claude plugin install codex@corintheg-plugins --scope user
claude plugin list
```

## Mises à jour automatiques

Sur chaque machine, dans une session interactive Claude Code, ouvre `/plugin`, puis Marketplaces → corintheg-plugins et active les mises à jour automatiques. Utilise `/reload-plugins` si disponible ou ouvre une nouvelle session. Vérifie la version avec `@debug`. Les mises à jour automatiques exécutent du code publié sur le dépôt. Réserve les droits de publication aux personnes de confiance.

Pour une mise à jour manuelle de la copie GitHub, lance `claude plugin marketplace update corintheg-plugins` puis `claude plugin update codex@corintheg-plugins`. À chaque publication, augmente la version dans les deux manifestes et valide le catalogue avec `claude plugin validate .` puis le plugin avec `claude plugin test codex`.

## Installation autonome

Le ZIP Windows et `bash installer-codex-debian.sh` restent disponibles indépendamment de GitHub. Le script conserve le chemin 0.4.0 de la première installation, teste la nouvelle copie puis sauvegarde la précédente. Ces installations ne suivent pas la marketplace GitHub.

## Essai du sélecteur natif en 0.6.1

Depuis un projet sur la VM, lance `bash ~/installer-codex-debian.sh --test-selecteur`. Cette option utilise une copie temporaire du plugin et un fichier de réglages limité à la session. Elle ne modifie pas la marketplace installée. Laisse ce terminal ouvert.

Dans la session « Test sélecteur 0.6.1 », vérifie avec `@debug` que le plugin actif est bien la version 0.6.1. Compare le menu Desktop à la liste affichée par `/model` dans le terminal. Les deux nouvelles lignes sont « ChatGPT · Astra 6.3 » et « ChatGPT · Sol 6.2 ». La disponibilité dans Desktop dépend du client. Si Desktop ne propose pas ces lignes, sélectionne Astra dans le terminal et envoie `@status` depuis Desktop pour vérifier la transmission.

Quand une ligne ChatGPT est active, utilise le sélecteur pour changer de modèle ou revenir à Claude. Le routage est appliqué au premier message après le changement. Les commandes historiques restent disponibles quand un modèle Claude est sélectionné. Ne charge pas les alias `codex-astra` et `codex-sol` sans le plugin 0.6.1.

Pour un test depuis un clone contenant cette version, la commande équivalente est `claude --settings ./model-picker.json --plugin-dir ./codex --remote-control "Test sélecteur 0.6.1"`. Sans ces réglages, une mise à jour du plugin seule n’ajoute pas de lignes dans le sélecteur.

## Utilisation

Le bandeau apparaît sur les clients qui le demandent. `@menu` demande son rafraîchissement et affiche les raccourcis sans dialogue. `@debug` liste les interfaces et les demandes de rendu observées.

Utilise `@astra`, `@sol` ou `@claude` pour changer de moteur et `@status` pour vérifier le choix. `@effort high` règle la réflexion. `@ecriture` autorise Codex à modifier le projet sans confirmation par fichier pour cette session. `@lecture` rétablit la lecture seule.

## Confidentialité

Le passage à Codex transmet à OpenAI la demande, les images jointes et une partie de l’historique. Garde les identifiants, les fichiers de connexion et le vault Obsidian hors du dépôt. Le plugin ne comporte pas encore de connecteur Obsidian.
