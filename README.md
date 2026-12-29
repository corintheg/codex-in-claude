# Codex in Claude

[Codex in Claude sur GitHub](https://github.com/corintheg/codex-in-claude) permet de basculer une session Claude Code vers Codex sur Windows et Debian. Le moteur se choisit de deux façons :

- **Session locale, terminal ou SSH** : dans le bandeau au-dessus de la zone de saisie (moteur, modèle, effort, droits).
- **Remote Control** : Claude Desktop et le téléphone n’affichent pas ce bandeau. Le menu de modèles de Claude sert donc de sélecteur.

## Remote Control

| Modèle choisi dans le menu | Moteur utilisé |
|---|---|
| Opus 4.8 | ChatGPT · GPT-6.3-Astra |
| Opus 4.7 | ChatGPT · GPT-6.2-Sol |
| Tout autre modèle | Claude |

L’effort du menu est repris au même niveau : low, medium, high, xhigh, max. S’il n’est pas transmis, le dernier effort réglé est conservé. Chaque réponse commence par le moteur réel, par exemple `ChatGPT · GPT-6.3-Astra · effort high`.

Choisir Opus 4.8 ou 4.7 à distance envoie donc la conversation à OpenAI. Cette correspondance ne s’applique qu’aux messages venus de Remote Control : au clavier, en local et en SSH, ces modèles restent Claude. `@raccourcis non` la coupe sur la machine, `@raccourcis oui` la rétablit. Les droits de Codex suivent le mode de Claude, voir Utilisation.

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

Sur chaque machine, dans une session interactive Claude Code, ouvre `/plugin`, puis Marketplaces → corintheg-plugins et active les mises à jour automatiques. La mise à jour se fait dans une session interactive, jusqu’à dix minutes après le premier message. Utilise ensuite `/reload-plugins` ou ouvre une nouvelle session, puis vérifie la version avec `@debug`. Les mises à jour automatiques exécutent du code publié sur le dépôt. Réserve les droits de publication aux personnes de confiance.

Pour une mise à jour manuelle de la copie GitHub, lance `claude plugin marketplace update corintheg-plugins` puis `claude plugin update codex@corintheg-plugins`. À chaque publication, augmente la version dans les deux manifestes et valide le catalogue avec `claude plugin validate .` puis le plugin avec `claude plugin test codex`.

### Avec un service Remote Control

Les sessions ouvertes par un service `claude remote-control` ne sont pas interactives : n’y compte pas sur la mise à jour automatique. Sur Debian, une minuterie systemd de l’utilisateur peut s’en charger. Crée `~/.config/systemd/user/maj-plugin-codex.service` :

```ini
[Unit]
Description=Met à jour le plugin codex@corintheg-plugins depuis GitHub

[Service]
Type=oneshot
ExecStart=%h/.local/bin/claude plugin marketplace update corintheg-plugins
ExecStart=%h/.local/bin/claude plugin update codex@corintheg-plugins
```

Puis `~/.config/systemd/user/maj-plugin-codex.timer` :

```ini
[Unit]
Description=Mise à jour du plugin codex chaque nuit à 5 h

[Timer]
OnCalendar=*-*-* 05:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

Active-la avec `systemctl --user daemon-reload` puis `systemctl --user enable --now maj-plugin-codex.timer`. Les nouvelles sessions prennent la nouvelle version, celles déjà ouvertes gardent l’ancienne.

## Lignes ChatGPT dans le terminal

`claude --settings ./model-picker.json` ajoute « ChatGPT · Astra 6.3 » et « ChatGPT · Sol 6.2 » à `/model` dans le terminal. Claude Desktop ignore ce réglage. Ne charge pas les alias `codex-astra` et `codex-sol` sans le plugin.

## Utilisation

Le bandeau apparaît sur les clients qui le demandent. `@menu` demande son rafraîchissement et affiche les raccourcis sans dialogue. `@debug` liste les interfaces, les demandes de rendu observées et l’état des dernières images reçues.

Utilise `@astra`, `@sol` ou `@claude` pour changer de moteur et `@status` pour vérifier le choix et le quota ChatGPT. `@effort high` règle la réflexion hors du menu Remote Control.

Les droits de Codex sur le projet suivent le mode de Claude, sans confirmation par fichier :

| Mode de Claude | Codex |
|---|---|
| auto, acceptEdits, bypassPermissions | Peut modifier le projet |
| default | Lecture seule, sauf après `@ecriture` |
| plan, dontAsk | Toujours en lecture seule |

`@lecture` impose la lecture seule pour la session, quel que soit le mode. Codex reste dans son bac à sable, limité au dossier de la session.

Codex lit `AGENTS.md` ou, à défaut, `CLAUDE.md`, de la racine du dépôt Git jusqu’au dossier de la session. À partir de 90 % d’une limite de l’abonnement, chaque réponse de ChatGPT se termine par un avertissement.

Une image peut être envoyée seule. Un message envoyé pendant que ChatGPT travaille lui est transmis dès qu’il a fini la demande en cours.

## Confidentialité

Le passage à Codex transmet à OpenAI la demande, les images jointes, une partie de l’historique et les fichiers `AGENTS.md` ou `CLAUDE.md` du projet. Garde les identifiants, les fichiers de connexion et le vault Obsidian hors du dépôt. Le plugin ne comporte pas encore de connecteur Obsidian.
