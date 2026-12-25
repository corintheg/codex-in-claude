#!/usr/bin/env bash
# Installe ou met à jour Codex in Claude depuis GitHub, avec le compte qui lance Remote Control.
set -euo pipefail
version=0.6.2
depot=corintheg/codex-in-claude
marche=corintheg-plugins
id="codex@$marche"
die() { echo "$*" >&2; exit 1; }
(( EUID != 0 )) || die "Lance ce script sans sudo, avec le compte qui exécute Remote Control."
export PATH="$PATH:$HOME/.local/bin"
cd "$HOME"
command -v claude >/dev/null || die "Claude Code introuvable dans le PATH de cet utilisateur."
claude --version
if ! command -v codex >/dev/null; then
  read -r -p "Installer Codex CLI depuis https://chatgpt.com/codex/install.sh ? [o/N] " choix
  [[ "$choix" == o || "$choix" == O ]] || die "Installe Codex puis relance ce script."
  tmp=$(mktemp)
  trap 'rm -f -- "$tmp"' EXIT
  curl -fsSL https://chatgpt.com/codex/install.sh -o "$tmp"
  sh "$tmp"
  command -v codex >/dev/null || die "Rouvre le terminal puis relance ce script."
fi
codex --version
codex login status || { codex login --device-auth; codex login status; }

# État d'un plugin : « version true|false », ou rien s'il est absent.
etat() {
  claude plugin list --json | tr -d '\n' | tr '{' '\n' | grep -F "\"id\": \"$1\"" | head -1 |
    sed -nE 's/.*"version": *"([^"]*)".*"enabled": *(true|false).*/\1 \2/p' || true
}
installer() {
  claude plugin marketplace add "$depot"
  claude plugin install "$id" --scope user
}

# Deux plugins nommés codex se masquent : seule la copie GitHub reste active.
for autre in codex@vm-claude-local codex@openai-codex; do
  if [[ "$(etat "$autre")" == *true ]]; then claude plugin disable "$autre" --scope user; fi
done

if [[ -z "$(etat "$id")" ]]; then
  installer
elif ! claude plugin marketplace update "$marche" || ! claude plugin update "$id"; then
  echo "Mise à jour refusée : réinstallation depuis GitHub."
  claude plugin uninstall "$id" --keep-data
  claude plugin marketplace remove "$marche"
  installer
  echo "Réactive les mises à jour automatiques : /plugin > Marketplaces > $marche."
fi
[[ "$(etat "$id")" == *true ]] || claude plugin enable "$id" --scope user

actuel=$(etat "$id")
echo "$id : ${actuel:-état illisible}"
[[ "$actuel" == "$version true" ]] ||
  die "Version $version attendue. Vérifie avec : claude plugin list"
echo "Relance Remote Control, ouvre une nouvelle session et envoie @debug."
