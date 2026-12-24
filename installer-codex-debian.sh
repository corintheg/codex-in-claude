#!/usr/bin/env bash
set -euo pipefail
umask 077
projet=$PWD
if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--test-selecteur" ) ]]; then
  echo "Usage : bash installer-codex-debian.sh [--test-selecteur]" >&2
  exit 2
fi
die() { echo "$*" >&2; exit 1; }
(( EUID != 0 )) || die "Lance ce script sans sudo avec le compte qui exécute Remote Control."
export PATH="$PATH:$HOME/.local/bin"
command -v claude >/dev/null || die "Claude Code introuvable dans le PATH de cet utilisateur."
claude --version
claude plugin test --help >/dev/null || die "Mets Claude Code à jour pour utiliser les modules."
if ! command -v codex >/dev/null; then
  read -r -p "Installer Codex CLI depuis https://chatgpt.com/codex/install.sh ? [o/N] " choix
  [[ "$choix" == o || "$choix" == O ]] || die "Installe Codex puis relance ce script."
  tmp=$(mktemp)
  trap 'rm -f -- "$tmp"' EXIT
  curl -fsSL https://chatgpt.com/codex/install.sh -o "$tmp"
  sh "$tmp"
fi
bin=$(type -P codex) || die "Rouvre le terminal après installation de Codex puis relance ce script."
[[ "$bin" =~ ^/[a-zA-Z0-9_./+-]+$ ]] || die "Chemin de Codex non pris en charge : $bin"
"$bin" --version
if ! "$bin" login status; then
  "$bin" login --device-auth
  "$bin" login status
fi
root="$HOME/.local/share/vm-claude-local-0.4.0"
mkdir -p "$HOME/.local/share"
stage=$(mktemp -d "$root.stage.XXXXXX")
mkdir -p "$stage"/{.claude-plugin,codex/{.claude-plugin,hooks,tests,types}}
cd "$stage"
cat > '.claude-plugin/marketplace.json' <<'FIN_CODEX_VM'
{
  "name": "vm-claude-local",
  "owner": { "name": "corintheg" },
  "description": "Codex dans Claude Code sur Windows et Debian",
  "plugins": [{ "name": "codex", "source": "./codex", "version": "0.6.1" }]
}
FIN_CODEX_VM
cat > 'model-picker.json' <<'FIN_CODEX_VM'
{
  "modelPicker": {
    "options": [
      { "model": "codex-astra", "label": "ChatGPT · Astra 6.3", "description": "Codex in Claude · gpt-6.3-astra" },
      { "model": "codex-sol", "label": "ChatGPT · Sol 6.2", "description": "Codex in Claude · gpt-6.2-sol" }
    ]
  }
}

FIN_CODEX_VM
cat > 'codex/.claude-plugin/plugin.json' <<'FIN_CODEX_VM'
{
  "name": "codex",
  "version": "0.6.1",
  "description": "ChatGPT dans Claude Code via Codex et ton abonnement : un sélecteur Claude / ChatGPT par session, et des agents natifs Astra, Sol, Terra ou Luna.",
  "types": "./types/index.d.ts"
}

FIN_CODEX_VM
cat > 'codex/hooks/codex.ts' <<'FIN_CODEX_VM'
// Tout ce qui ne dépend pas du moteur : rôles, arguments de Codex, lecture du flux JSON.

export type Role = 'relecteur' | 'developpeur' | 'session'

export type Demande = { modele: string; effort: string; texte: string }

export type Action = { id: string; action: string; detail: string }

export type Evenement =
  | { type: 'session'; id: string }
  | { type: 'message'; texte: string }
  | { type: 'debut'; action: Action }
  | { type: 'fin'; action: Action; sortie: string; echec: boolean }
  | { type: 'termine'; entree: number; cache: number; sortie: number }
  | { type: 'echec'; message: string }
  | { type: 'alerte'; message: string }

export const MODELE = 'gpt-6.3-astra'

export const EFFORTS = ['low', 'medium', 'high', 'xhigh']

const CONSIGNES: Record<Role, string> = {
  relecteur:
    "Tu es un agent de relecture. Tu lis et tu analyses, tu ne modifies aucun fichier. Vérifie chaque problème dans le code avant de le signaler, avec le fichier et la ligne, du plus grave au moins grave. S'il n'y a rien à signaler, dis-le. Réponds dans la langue de la demande : ta réponse finale est le rapport remis à la session qui t'a lancé.",
  developpeur:
    "Tu es un agent de développement. Fais la modification demandée, sans élargir le périmètre, et vérifie-la quand c'est possible. Ne crée pas de commit et ne pousse rien. Réponds dans la langue de la demande : ta réponse finale est le rapport remis à la session qui t'a lancé, avec les fichiers modifiés, ce que tu as vérifié et ce qui ne l'est pas.",
  session:
    "Tu es l'assistant de développement de cette session et tu réponds directement à la personne, dans sa langue. Si un historique est fourni, il vient de la même conversation, tenue avec un autre modèle : poursuis-la. Ne crée pas de commit et ne pousse rien sans qu'elle le demande. Si l'écriture t'est refusée, dis-lui de choisir « Peut modifier » au-dessus de la zone de saisie.",
}

/** Lit les lignes « modele: » et « effort: » placées en tête de la demande. */
export function lireDemande(brut: string): Demande {
  const lignes = brut.replace(/\r\n/g, '\n').split('\n')
  let modele = MODELE
  let effort = 'medium'

  while (lignes.length > 0) {
    const reglage = /^\s*(mod[eèé]le?|effort)\s*:\s*([A-Za-z0-9][\w.-]*)\s*$/i.exec(
      lignes[0] ?? '',
    )

    if (!reglage) break
    const valeur = (reglage[2] ?? '').toLowerCase()

    if ((reglage[1] ?? '').toLowerCase() === 'effort') {
      if (EFFORTS.includes(valeur)) effort = valeur
    } else {
      modele = valeur
    }
    lignes.shift()
  }

  return { modele, effort, texte: lignes.join('\n').trim() }
}

export function consigne(role: Role, texte: string, estReprise: boolean) {
  return estReprise ? texte : `${CONSIGNES[role]}\n\n---\n\n${texte}`
}

export type Acces = { ecriture: boolean; horsGit: boolean; images?: readonly string[] }

export const ACCES: Record<'relecteur' | 'developpeur', Acces> = {
  relecteur: { ecriture: false, horsGit: true },
  // Écrire hors d'un dépôt Git serait sans retour possible : Codex le refuse.
  developpeur: { ecriture: true, horsGit: false },
}

export function argumentsCodex(
  codex: string,
  acces: Acces,
  demande: Demande,
  session: string | undefined,
  windows = true,
): string[] {
  const bac = acces.ecriture ? 'workspace-write' : 'read-only'

  return [
    codex,
    'exec',
    ...(session ? ['resume'] : []),
    ...(acces.images ?? []).flatMap(image => ['--image', image]),
    '--json',
    // Ni navigateur, ni contrôle du PC, ni connecteurs du compte ChatGPT.
    '--ignore-user-config',
    '--disable',
    'apps',
    '--disable',
    'plugins',
    '--model',
    demande.modele,
    '-c',
    `model_reasoning_effort="${demande.effort}"`,
    '-c',
    `sandbox_mode="${bac}"`,
    '-c',
    'approval_policy="never"',
    ...(windows ? ['-c', 'windows.sandbox="unelevated"'] : []),
    ...(acces.horsGit ? ['--skip-git-repo-check'] : []),
    ...(session ? [session] : []),
    '-',
  ]
}

const texteDe = (valeur: unknown) => (typeof valeur === 'string' ? valeur : '')

const nombre = (valeur: unknown) => (typeof valeur === 'number' ? valeur : 0)

/** Retire l'habillage « pwsh.exe -Command "…" » : seule la commande compte. */
export function commandeLisible(commande: string) {
  const coeur = /(?:pwsh|powershell|bash|cmd)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(
    commande,
  )?.[1]

  return (coeur ?? commande).trim().replace(/^(["'])([\s\S]*)\1$/, '$2')
}

function decrire(item: Record<string, unknown>): Action | undefined {
  const id = texteDe(item['id'])

  switch (item['type']) {
    case 'command_execution':
      return { id, action: 'commande', detail: commandeLisible(texteDe(item['command'])) }
    case 'file_change': {
      const liste = Array.isArray(item['changes']) ? item['changes'] : []

      return {
        id,
        action: 'fichiers',
        detail: liste
          .map((c: Record<string, unknown>) => `${texteDe(c['kind'])} ${texteDe(c['path'])}`.trim())
          .join('\n'),
      }
    }
    case 'web_search':
      return { id, action: 'recherche web', detail: texteDe(item['query']) }
    case 'mcp_tool_call':
      return { id, action: 'outil', detail: `${texteDe(item['server'])} ${texteDe(item['tool'])}`.trim() }
    default:
      return undefined
  }
}

export function lireLigne(ligne: string): Evenement | undefined {
  let brut: Record<string, unknown>

  try {
    brut = JSON.parse(ligne) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (brut === null || typeof brut !== 'object') return undefined

  const item = (brut['item'] ?? {}) as Record<string, unknown>

  switch (brut['type']) {
    case 'thread.started':
      return { type: 'session', id: texteDe(brut['thread_id']) }
    case 'item.started': {
      const action = decrire(item)

      return action && { type: 'debut', action }
    }
    case 'item.completed': {
      if (item['type'] === 'agent_message') {
        return { type: 'message', texte: texteDe(item['text']) }
      }
      if (item['type'] === 'error') {
        return { type: 'alerte', message: texteDe(item['message']) }
      }
      const action = decrire(item)

      return (
        action && {
          type: 'fin',
          action,
          sortie: texteDe(item['aggregated_output']),
          echec: item['status'] === 'failed',
        }
      )
    }
    case 'turn.completed': {
      const usage = (brut['usage'] ?? {}) as Record<string, unknown>
      const cache = nombre(usage['cached_input_tokens'])

      return {
        type: 'termine',
        cache,
        entree: Math.max(0, nombre(usage['input_tokens']) - cache),
        sortie: nombre(usage['output_tokens']),
      }
    }
    case 'turn.failed': {
      const erreur = (brut['error'] ?? {}) as Record<string, unknown>

      return { type: 'echec', message: texteDe(erreur['message']) || 'raison inconnue' }
    }
    case 'error':
      return { type: 'alerte', message: texteDe(brut['message']) }
    default:
      return undefined
  }
}

export type Ligne = { role: 'user' | 'assistant'; text: string; uuid?: string }

const LIMITE_HISTORIQUE = 60_000

/** Le texte écrit par la personne, sans les rappels que le moteur y ajoute. */
export const sansRappels = (texte: string) =>
  texte.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

/** Ce que ChatGPT n'a pas encore vu de la conversation, la fin d'abord si c'est trop long. */
export function historique(lignes: readonly Ligne[], demande: string) {
  const utiles = lignes
    .map(ligne => ({ role: ligne.role, texte: sansRappels(ligne.text) }))
    .filter(ligne => ligne.texte !== '')
  const derniere = utiles.at(-1)

  if (derniere?.role === 'user' && derniere.texte === demande.trim()) utiles.pop()
  if (utiles.length === 0) return ''

  const texte = utiles
    .map(ligne => `${ligne.role === 'user' ? 'Personne' : 'Assistant'} : ${ligne.texte}`)
    .join('\n\n')

  return texte.length > LIMITE_HISTORIQUE
    ? `[début coupé]\n${texte.slice(-LIMITE_HISTORIQUE)}`
    : texte
}

export const avecHistorique = (passe: string, demande: string) =>
  passe ? `<historique>\n${passe}\n</historique>\n\n${demande}` : demande

export function lireModeles(json: string): { id: string; nom: string }[] {
  try {
    const { models } = JSON.parse(json) as { models?: Record<string, unknown>[] }

    return (models ?? [])
      .filter(m => m['visibility'] === 'list' && typeof m['slug'] === 'string')
      .map(m => ({ id: texteDe(m['slug']), nom: texteDe(m['display_name']) || texteDe(m['slug']) }))
  } catch {
    return []
  }
}

export function consigneImage(texte: string, images: readonly string[]) {
  if (!images.length) return texte
  const commande = /^@(astra|sol)$/i.test(texte)
  return texte && !commande ? texte : "Analyse les images jointes dans le contexte de la conversation. Décris ce que tu observes et propose la suite sans modifier de fichiers."
}
FIN_CODEX_VM
cat > 'codex/hooks/hooks.json' <<'FIN_CODEX_VM'
{ "modules": ["./register.tsx"] }

FIN_CODEX_VM
cat > 'codex/hooks/plateforme.ts' <<'FIN_CODEX_VM'
export const executableLinux = 'codex'

FIN_CODEX_VM
cat > 'codex/hooks/register.tsx' <<'FIN_CODEX_VM'
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepChunk } from 'claude-code'

import type { Choix, Modele } from '../types'

import {
  ACCES,
  argumentsCodex,
  avecHistorique,
  consigne,
  consigneImage,
  EFFORTS,
  historique,
  lireDemande,
  lireLigne,
  lireModeles,
  MODELE,
  sansRappels,
  type Acces,
  type Action,
  type Demande,
  type Evenement,
  type Ligne,
  type Role,
} from './codex'

// Un agent « codex:… » est un agent natif de Claude Code dont chaque réponse est
// fournie ici, depuis un processus Codex : le hook `turn.step` répond sans appeler
// `next`, donc aucune requête ne part vers un modèle Claude.

type Fin = { sortie: string; echec: boolean }

type Execution = {
  tour: string
  jeton: Awaited<ReturnType<EngineInterface['process']['open']>>['token']
  demande: Demande
  tampon: string
  erreurs: string
  alerte: string
  attente: Evenement[]
  vues: Set<string>
  finies: Map<string, Fin>
  estFinie: boolean
  lu: string | undefined
}

type Fiche = { role: Role; cwd: string; acces: Acces; reglages?: Demande }

const PRINCIPALE = 'principale'

const DEPART: Choix = { moteur: 'claude', modele: MODELE, effort: 'medium', ecriture: false }

const choix = atom({ plugin: 'codex', key: 'choix' } as const, DEPART)

const modeles = atom({ plugin: 'codex', key: 'modeles' } as const, [
  { id: MODELE, nom: 'GPT-6.3-Astra' },
] as Modele[])

const OUTIL = 'mcp__codex__action'

const MODES_SANS_QUESTION = ['acceptEdits', 'auto', 'bypassPermissions']

const LIMITE_SORTIE = 20_000

const SECOURS =
  "Tu es un agent de secours. L'intégration Codex n'a pas répondu et tu n'es pas le modèle demandé. N'exécute rien et réponds exactement : « L'intégration Codex n'a pas fonctionné : aucun travail n'a été fait. »"

const REGLAGES = `Pour choisir un autre modèle, commence le prompt par une ligne « modele: <id> » (${MODELE} par défaut ; par exemple gpt-6.2-sol, gpt-6.1-terra, gpt-6-luna). Pour le niveau de réflexion, ajoute une ligne « effort: low|medium|high|xhigh » (medium par défaut). Le prompt doit se suffire à lui-même : l'agent ne voit pas cette conversation.`

const agents = new Map<string, Fiche | null>()
const demandes = new Map<string, string>()
const raccourci = /^@(astra|sol|claude|status|debug|menu|effort|lecture|ecriture|écriture)(?:\s+([\s\S]+))?$/i
const executions = new Map<string, Execution>()
const servis = new Set<string>()

import { executableLinux } from './plateforme'
let cheminCodex: string | undefined
let modePermission: string | undefined
let images: string[] = []
let estAReproposer = false

// Réserver ces identifiants au sélecteur pour ne pas détourner un modèle de passerelle.
const natifs = new Map([['codex-astra', MODELE], ['codex-sol', 'gpt-6.2-sol']])
const viaSelecteur = 'Sélectionne le modèle dans /model pour quitter le mode natif.'
let dernierModele = ''
const bandeaux = new Map<string, string>()
const aide = [
  'Moteur : @astra · @sol · @claude',
  'Effort Codex : @effort low | medium | high | xhigh',
  'Fichiers : @lecture ou @ecriture (autorise les modifications du projet pour cette session)',
  'Diagnostic : @debug · État : @status',
].join('\n')
const bloque = () => modePermission === 'plan' || modePermission === 'dontAsk'

async function panneau($: EngineInterface, nom: string, arg: string): Promise<string> {
  if (nom === 'debug') {
    let interfaces = 'indisponibles'
    try { interfaces = (await $.session.surfaces()).join(', ') || 'aucune déclarée' } catch {}
    const rendu = Array.from(bandeaux, ([surface, etat]) => surface + ' (' + etat + ')')
    return [
      'Codex 0.6.1 · mode Claude : ' + (modePermission ?? 'inconnu'),
      'Modèle reçu du client : ' + dernierModele,
      'Interfaces connectées : ' + interfaces,
      'Demandes de bandeau observées : ' + (rendu.join(', ') || 'aucune'),
      'Bandeau et raccourcis : @menu',
    ].join('\n')
  }
  if (nom === 'menu') {
    $.ui.invalidate('ui.render')
    return aide
  }
  if (nom === 'effort') {
    if (!EFFORTS.includes(arg)) return aide
    await choisir($, { effort: arg })
    return 'Effort Codex : ' + arg
  }
  if (nom === 'lecture' || nom === 'ecriture') {
    const ecriture = nom === 'ecriture'
    if (ecriture && (bloque() || (await read($, choix)).moteur !== 'chatgpt'))
      return 'Écriture refusée. Vérifie le mode Claude et sélectionne d’abord ChatGPT.'
    await choisir($, { ecriture })
  }
  return ''
}

async function choisir($: EngineInterface, partie: Partial<Choix>) {
  if (partie.moteur === 'chatgpt' && !estAReproposer) {
    // Une session ouverte avant le plugin n'a pas encore l'outil d'affichage.
    estAReproposer = true
    $.ui.invalidate('tool.offer')
  }
  await update($, choix, avant => ({ ...(avant ?? DEPART), ...partie }))
  const { moteur, modele, effort, natif } = await read($, choix)

  // Une nouvelle session reprend le dernier moteur choisi, jamais le droit d'écrire.
  $.ui.invalidate('ui.render')
  if (!natif) await $.store.set('choix', { moteur, modele, effort })
}

/** La session elle-même, quand la personne a choisi ChatGPT. */
async function sessionChatGPT($: EngineInterface): Promise<Fiche | null> {
  const voulu = await read($, choix)

  if (voulu.moteur !== 'chatgpt') return null

  return {
    role: 'session',
    cwd: await $.session.cwd(),
    acces: { ecriture: voulu.ecriture && !bloque(), horsGit: true },
    reglages: { modele: voulu.modele, effort: voulu.effort, texte: '' },
  }
}

async function lignesDepuis($: EngineInterface, uuid: string | undefined): Promise<Ligne[]> {
  const suite = uuid === undefined ? undefined : await $.session.messages({ after: uuid })

  if (suite !== undefined && !('deny' in suite)) return suite as Ligne[]
  const tout = await $.session.messages({ last: 400 })

  return 'deny' in tout ? [] : (tout as Ligne[])
}

async function trouverCodex($: EngineInterface) {
  if (cheminCodex) return cheminCodex

  // Le dossier de l'application change à chaque mise à jour : on le demande à Windows.
  const { stdout } = await $.process
    .run([
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-AppxPackage OpenAI.Codex | Select-Object -First 1).InstallLocation',
    ])
    .catch(() => ({ stdout: '' }))
  const dossier = stdout.trim()

  cheminCodex = dossier ? `${dossier}\\app\\resources\\codex.exe` : 'codex'

  return cheminCodex
}

async function reconnaitre($: EngineInterface, id: string) {
  const connu = agents.get(id)

  if (connu !== undefined) return connu

  const info = (await $.agent.list()).find(agent => agent.id === id)
  const role = /^codex:(relecteur|developpeur)$/.exec(info?.type ?? '')?.[1]
  const fiche: Fiche | null =
    info && role
      ? { role: role as Role, cwd: info.cwd, acces: ACCES[role as 'relecteur' | 'developpeur'] }
      : null

  agents.set(id, fiche)

  return fiche
}

async function fermer($: EngineInterface, id: string) {
  const execution = executions.get(id)

  if (!execution) return
  executions.delete(id)
  if (!execution.estFinie) {
    await $.process.close({ token: execution.jeton }).catch(() => undefined)
  }
}

async function lancer(
  $: EngineInterface,
  id: string,
  tour: string,
  fiche: Fiche,
  suite?: { texte: string; lu: string | undefined },
) {
  const brut = suite?.texte ?? demandes.get(tour) ?? ''
  const demande = fiche.reglages ? { ...fiche.reglages, texte: brut.trim() } : lireDemande(brut)
  const acces = { ...fiche.acces }

  demandes.delete(tour)

  const cle = id === PRINCIPALE ? `session:${await $.session.id()}` : `session:${id}`
  const garde = (await $.store.get(cle)) as string | { fil: string; lu?: string } | undefined
  const reprise = typeof garde === 'string' ? garde : garde?.fil
  let lu = suite?.lu

  if (id === PRINCIPALE && !suite) {
    const lignes = await lignesDepuis($, typeof garde === 'object' ? garde.lu : undefined)

    lu = lignes.at(-1)?.uuid ?? (typeof garde === 'object' ? garde.lu : undefined)
    if (!images.length) demande.texte = demande.texte || sansRappels(lignes.findLast(l => l.role === 'user')?.text ?? '')
    const original = demande.texte
    demande.texte = consigneImage(original, images)
    if (demande.texte) {
      const contexte = historique(lignes, original)
      const instruction = raccourci.exec(demande.texte)?.[2] ?? demande.texte
      demande.texte = avecHistorique(contexte, instruction)
    }
    acces.images = images
    images = []
  }
  if (!demande.texte) throw new Error('la demande est vide')

  const windows = !fiche.cwd.startsWith('/')
  const { token } = await $.process.open({
    argv: argumentsCodex(windows ? await trouverCodex($) : executableLinux, acces, demande, reprise, windows),
    cwd: fiche.cwd,
  })
  const execution: Execution = {
    tour,
    jeton: token,
    demande,
    tampon: '',
    erreurs: '',
    alerte: '',
    attente: [],
    vues: new Set(),
    finies: new Map(),
    estFinie: false,
    lu,
  }

  executions.set(id, execution)
  await $.process.send({
    token,
    text: consigne(fiche.role, demande.texte, reprise !== undefined),
  })
  await $.process.end({ token })

  return execution
}

function ranger(execution: Execution, evenement: Evenement) {
  if (evenement.type === 'alerte') {
    execution.alerte = evenement.message

    return
  }
  if (evenement.type === 'debut') execution.vues.add(evenement.action.id)
  if (evenement.type === 'fin') {
    const { action, sortie, echec } = evenement

    execution.finies.set(action.id, { sortie, echec })
    if (execution.vues.has(action.id)) return
    // Certaines actions n'annoncent que leur fin : on les montre quand même.
    execution.vues.add(action.id)
    execution.attente.push({ type: 'debut', action })

    return
  }
  execution.attente.push(evenement)
}

/** Lit un morceau de la sortie de Codex ; faux quand le processus est terminé. */
async function avancer($: EngineInterface, execution: Execution) {
  if (execution.estFinie) return false

  const morceau = await $.process.read({ token: execution.jeton })

  if ('exit' in morceau) {
    execution.estFinie = true
    const reste = lireLigne(execution.tampon)

    execution.tampon = ''
    if (reste) ranger(execution, reste)

    return execution.attente.length > 0
  }
  if (!('text' in morceau)) return true
  if (morceau.stream === 'stderr') {
    execution.erreurs = (execution.erreurs + morceau.text).slice(-2_000)

    return true
  }

  const lignes = (execution.tampon + morceau.text).split('\n')

  execution.tampon = lignes.pop() ?? ''
  for (const ligne of lignes) {
    const evenement = lireLigne(ligne)

    if (evenement) ranger(execution, evenement)
  }

  return true
}

const consommation = (modele: string, entree = 0, cache = 0, sortie = 0) => ({
  model: modele,
  input_tokens: entree,
  output_tokens: sortie,
  cache_read_input_tokens: cache,
  cache_creation_input_tokens: 0,
})

export const register: Register = on => {
  on('session.attach', async ($, e, next) => {
    const client = await next(e)
    $.ui.invalidate('ui.render')
    return client
  })

  on('session.start', async ($, e, next) => {
    const demarree = await next(e)

    if ((await $.state.get({ plugin: 'codex', key: 'choix' } as const)).version === 0) {
      const dernier = (await $.store.get('choix')) as Partial<Choix> | undefined

      if (dernier) await update($, choix, () => ({ ...DEPART, ...dernier, ecriture: false }))
    }
    const profil = await $.env.get('USERPROFILE')
    const dossier = profil || await $.env.get('HOME')
    const catalogue = await $.fs
      .read(`${dossier ?? ''}/.codex/models_cache.json`)
      .then(lu => lireModeles(String(lu)))
      .catch(() => [])

    if (catalogue.length > 0) await update($, modeles, () => catalogue)
    await $.command.register({
      name: 'chatgpt',
      description: 'Continuer cette session avec ChatGPT (Codex)',
      argumentHint: '[modèle] [effort] [lecture|ecriture]',
    })
    await $.command.register({ name: 'claude', description: 'Revenir à Claude dans cette session' })

    await $.tool.register({
      name: 'action',
      title: 'Codex',
      description:
        "Affiche une action déjà exécutée par un agent Codex. Réservé aux agents codex:… ; n'exécute rien.",
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          detail: { type: 'string' },
          id: { type: 'string' },
        },
        required: ['action', 'detail', 'id'],
      },
      isDeferred: false,
      isReadOnly: true,
    })
    await $.agent.register({
      name: 'relecteur',
      description: `Agent ChatGPT (Codex, GPT-6.3-Astra par défaut) qui relit et analyse du code en lecture seule. À utiliser quand la personne demande une relecture ou un avis d'Astra, de Codex, de ChatGPT ou d'un modèle GPT. ${REGLAGES}`,
      prompt: SECOURS,
      tools: [OUTIL],
      model: 'haiku',
      background: true,
      omitClaudeMd: true,
    })
    await $.agent.register({
      name: 'developpeur',
      description: `Agent ChatGPT (Codex, GPT-6.3-Astra par défaut) qui modifie le code du projet, dans un dépôt Git. À utiliser quand la personne demande à Astra, Codex, ChatGPT ou un modèle GPT de coder ou de corriger. ${REGLAGES}`,
      prompt: SECOURS,
      tools: [OUTIL],
      model: 'haiku',
      background: true,
      omitClaudeMd: true,
    })

    return demarree
  })

  // L'outil d'affichage sert aux agents Codex et à la session, qui peut passer à ChatGPT.
  on('tool.offer', { tool: OUTIL }, async ($, e, next) => {
    if (e.agentId === undefined) {
      return { isOffered: true, ...(estAReproposer ? { breakPromptCache: true } : {}) }
    }

    return e.subagentType?.startsWith('codex:') ? next(e) : { isOffered: false }
  })

  on('command.run', { command: 'chatgpt' }, async ($, e) => {
    if (natifs.has(await $.session.model())) return { text: viaSelecteur, isTextDisplayOnly: true }
    const mots = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const effort = mots.find(mot => EFFORTS.includes(mot))
    const acces = mots.find(mot => ['lecture', 'ecriture'].includes(mot))
    const modele = mots.find(
      mot => mot !== effort && mot !== acces && /^[a-z0-9][\w.-]*$/.test(mot),
    )

    await choisir($, {
      moteur: 'chatgpt',
      ...(effort ? { effort } : {}),
      ...(modele ? { modele } : {}),
      ...(acces ? { ecriture: acces === 'ecriture' } : {}),
    })
    const actuel = await read($, choix)

    return { text: `Cette session continue avec ${actuel.modele} (effort ${actuel.effort}, ${actuel.ecriture ? 'peut modifier les fichiers' : 'lecture seule'}).`, isTextDisplayOnly: true }
  })

  on('command.run', { command: 'claude' }, async $ => {
    if (natifs.has(await $.session.model())) return { text: viaSelecteur, isTextDisplayOnly: true }
    await choisir($, { moteur: 'claude' })

    return { text: 'Cette session revient à Claude.', isTextDisplayOnly: true }
  })

  on('classic.UserPromptSubmit', ($, e, next) => {
    modePermission = e.permission_mode
    images = (e.attachments ?? []).flatMap(piece =>
      piece.type === 'image' && piece.file_path ? [piece.file_path] : [],
    )

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    bandeaux.set(e.surface, e.props.hasSurvey ? 'sondage' : 'demandé')
    if (e.props.hasSurvey) return next(e)

    const actuel = await read($, choix)
    const liste = await read($, modeles)
    const { Box, Select, Text } = $.ui.resolve(e)
    const estChatGPT = actuel.moteur === 'chatgpt'
    const options = liste.map(m => ({ value: m.id, label: m.nom }))

    if (!liste.some(m => m.id === actuel.modele)) {
      options.unshift({ value: actuel.modele, label: actuel.modele })
    }

    bandeaux.set(e.surface, 'composants disponibles')
    return (
      <Box gap="sm" alignItems="center">
        {actuel.natif ? <Text>{actuel.modele}</Text> : <Select
          key="moteur"
          options={[
            { value: 'claude', label: 'Claude' },
            { value: 'chatgpt', label: 'ChatGPT' },
          ]}
          value={actuel.moteur}
          onSelect={valeur => choisir($, { moteur: valeur === 'chatgpt' ? 'chatgpt' : 'claude' })}
        />}
        {estChatGPT && !actuel.natif && (
          <Select
            key="modele"
            options={options}
            value={actuel.modele}
            onSelect={valeur => choisir($, { modele: valeur })}
          />
        )}
        {estChatGPT && (
          <Select
            key="effort"
            options={EFFORTS.map(effort => ({ value: effort, label: `Effort ${effort}` }))}
            value={actuel.effort}
            onSelect={valeur => choisir($, { effort: valeur })}
          />
        )}
        {estChatGPT && (
          <Select
            key="acces"
            options={[
              { value: 'lecture', label: 'Lecture seule' },
              { value: 'ecriture', label: 'Peut modifier' },
            ]}
            value={actuel.ecriture && !bloque() ? 'ecriture' : 'lecture'}
            onSelect={valeur => choisir($, { ecriture: valeur === 'ecriture' && !bloque() })}
          />
        )}
        {estChatGPT && <Text dimColor>Quota Codex</Text>}
      </Box>
    )
  })

  on('agent.spawn', { subagentType: /^codex:/ }, async ($, e, next) => {
    const { modele } = lireDemande(e.prompt)

    if (e.subagentType === 'codex:developpeur') {
      const mode = e.permissionMode ?? 'default'

      if (mode === 'plan' || mode === 'dontAsk') {
        return {
          deny: `L'agent codex:developpeur modifie des fichiers : il ne démarre pas en mode ${mode}.`,
        }
      }
      if (!MODES_SANS_QUESTION.includes(mode)) {
        const reponse = await $.ui
          .ask(`Laisser ${modele} (Codex) modifier les fichiers du projet pour « ${e.description} » ?`, [
            'Autoriser',
            'Refuser',
          ])
          .catch(() => 'Refuser')

        if (reponse !== 'Autoriser') {
          return { deny: "La personne n'a pas autorisé Codex à modifier les fichiers." }
        }
      }
    }

    return next({ ...e, description: `${modele} · ${e.description}` })
  }).catch(($, e, next) =>
    next.called ? next(e) : { deny: "codex : la vérification avant lancement a échoué." },
  )

  on('turn.start', ($, e, next) => {
    demandes.set(e.turnId, e.text)

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const id = e.agentId ?? PRINCIPALE
    // Un tour commencé avec un moteur se termine avec lui.
    const enCours = executions.get(id)?.tour === e.turnId
    // Seul le message direct du premier pas peut changer le moteur.
    if (e.agentId === undefined && e.index === 0 && !enCours) {
      dernierModele = e.model
      const cible = natifs.get(e.model)
      const avant = await read($, choix)
      if (cible && (!avant.natif || avant.modele !== cible || avant.moteur !== 'chatgpt')) {
        await choisir($, { moteur: 'chatgpt', modele: cible, natif: true })
      } else if (!cible && avant.natif) {
        await choisir($, { moteur: 'claude', natif: false, ecriture: false })
      }
      const commande = raccourci.exec((demandes.get(e.turnId) ?? '').trim())
      if (commande) {
        const nom = commande[1]!.toLowerCase()
        const instruction = commande[2]
        const conflit = !!cible && ['astra', 'sol', 'claude'].includes(nom) && natifs.get('codex-' + nom) !== cible
        const local = conflit || !['astra', 'sol', 'claude', 'status'].includes(nom)
        const detail = conflit ? viaSelecteur : local
          ? instruction && !['menu', 'effort'].includes(nom) ? aide
          : await panneau($, nom.replace('é', 'e'), instruction?.trim().toLowerCase() ?? '')
          : ''
        if (!conflit && (nom === 'astra' || nom === 'sol')) {
          await choisir($, { moteur: 'chatgpt', modele: nom === 'astra' ? MODELE : 'gpt-6.2-sol' })
        } else if (!conflit && nom === 'claude') {
          await choisir($, { moteur: 'claude' })
        }
        if (local || (!instruction && (!images.length || nom === 'claude')) || nom === 'status') {
          const actif = await read($, choix)
          const acces = actif.ecriture && !bloque() ? 'peut modifier' : 'lecture seule'
          const etat = nom === 'status' && instruction
            ? 'Utilise @status seul. Aucune tâche lancée.'
            : actif.moteur === 'claude' ? 'Moteur actif : Claude.'
            : `Moteur actif : ChatGPT · ${actif.modele} · ${actif.effort} · ${acces}.`
          const answer = detail ? etat + '\n\n' + detail : etat
          images = []
          const usage = consommation('codex-local')
          yield { kind: 'text', index: 0, text: answer }
          yield { kind: 'stop', stopReason: 'end_turn', usage }
          return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage }
        }
      }
    }
    const fiche =
      e.agentId !== undefined
        ? await reconnaitre($, e.agentId)
        : enCours || e.index === 0
          ? await sessionChatGPT($)
          : null

    if (!fiche && !(enCours && id === PRINCIPALE)) return yield* next(e)

    let bloc = -1
    let reponse = ''
    let modele = MODELE

    const texte = (contenu: string): TurnStepChunk => {
      const morceau = reponse ? `\n\n${contenu}` : contenu

      if (bloc < 0) bloc = 0
      reponse += morceau

      return { kind: 'text', index: bloc, text: morceau }
    }
    const interrompre = () => void fermer($, id)

    next.signal.addEventListener('abort', interrompre, { once: true })
    try {
      let execution = executions.get(id)

      if (!execution || execution.tour !== e.turnId) {
        await fermer($, id)
        if (!fiche) throw new Error('la session est revenue à Claude')
        execution = await lancer($, id, e.turnId, fiche)
      }
      modele = execution.demande.modele
      if (id === PRINCIPALE) servis.add(e.turnId)

      for (;;) {
        const evenement = execution.attente.shift()

        if (!evenement) {
          if (await avancer($, execution)) continue
          throw new Error(
            execution.alerte || execution.erreurs.trim() || 'Codex s’est arrêté sans réponse',
          )
        }
        if (evenement.type === 'session') {
          if (id === PRINCIPALE) {
            await $.store.set(`session:${await $.session.id()}`, {
              fil: evenement.id,
              ...(execution.lu ? { lu: execution.lu } : {}),
            })
          } else {
            await $.store.set(`session:${id}`, evenement.id)
          }
        } else if (evenement.type === 'message') {
          yield texte(evenement.texte)
        } else if (evenement.type === 'echec') {
          throw new Error(evenement.message)
        } else if (evenement.type === 'debut') {
          const entree: Action = evenement.action
          const appel = `toolu_codex_${crypto.randomUUID().replaceAll('-', '')}`
          const usage = consommation(modele)

          bloc += 1
          yield { kind: 'tool', index: bloc, id: appel, name: OUTIL }
          yield { kind: 'input', index: bloc, json: JSON.stringify(entree) }
          yield { kind: 'stop', stopReason: 'tool_use', usage }

          return {
            turnId: e.turnId,
            index: e.index,
            answer: reponse,
            toolUses: [{ id: appel, name: OUTIL, input: entree }],
            stopReason: 'tool_use',
            usage,
          }
        } else if (evenement.type === 'termine') {
          if (id === PRINCIPALE && fiche) {
            // Un message envoyé pendant le travail a rejoint la conversation : ChatGPT doit le lire.
            const lignes = await lignesDepuis($, execution.lu)
            const ajouts = lignes
              .filter(ligne => ligne.role === 'user')
              .map(ligne => sansRappels(ligne.text))
              .filter(Boolean)

            if (execution.lu !== undefined && ajouts.length > 0) {
              const lu = lignes.at(-1)?.uuid ?? execution.lu

              await fermer($, id)
              execution = await lancer($, id, e.turnId, fiche, { texte: ajouts.join('\n\n'), lu })
              continue
            }
          }
          // Pour la session, la taille du contexte reste celle que le moteur mesure lui-même.
          const usage =
            id === PRINCIPALE
              ? consommation(modele, 0, 0, evenement.sortie)
              : consommation(modele, evenement.entree, evenement.cache, evenement.sortie)

          if (!reponse) yield texte('Codex a terminé sans message final.')
          await fermer($, id)
          yield { kind: 'stop', stopReason: 'end_turn', usage }

          return {
            turnId: e.turnId,
            index: e.index,
            answer: reponse,
            toolUses: [],
            stopReason: 'end_turn',
            usage,
          }
        }
      }
    } catch (erreur) {
      const usage = consommation(modele)

      await fermer($, id)
      yield texte(
        `Échec de l'agent Codex (${modele}) : ${erreur instanceof Error ? erreur.message : String(erreur)}`,
      )
      yield { kind: 'stop', stopReason: 'end_turn', usage }

      return {
        turnId: e.turnId,
        index: e.index,
        answer: reponse,
        toolUses: [],
        stopReason: 'end_turn',
        usage,
      }
    } finally {
      next.signal.removeEventListener('abort', interrompre)
    }
  })

  // Codex a déjà lancé l'action dans son bac à sable : ici on attend et on montre son résultat.
  on('tool.call', { tool: OUTIL }, async ($, e, next) => {
    const agent = e.agentId ?? PRINCIPALE
    const execution = executions.get(agent)
    const action = String((e as unknown as Action).id)

    if (!execution) {
      return { deny: "Cet outil n'affiche que les actions d'un agent Codex en cours." }
    }

    const interrompre = () => void fermer($, agent)

    next.signal.addEventListener('abort', interrompre, { once: true })
    try {
      while (!execution.finies.has(action) && (await avancer($, execution))) {
        // `avancer` range ce qu'il lit ; on s'arrête dès que cette action est finie.
      }
    } catch (erreur) {
      // À l'arrêt de l'agent, `fermer` a retiré l'exécution : la lecture coupée est normale.
      if (executions.get(agent) === execution) throw erreur
    } finally {
      next.signal.removeEventListener('abort', interrompre)
    }

    const fin = execution.finies.get(action)

    if (!fin) return { result: 'Action interrompue avant la fin.' }
    const sortie =
      fin.sortie.length > LIMITE_SORTIE
        ? `${fin.sortie.slice(0, LIMITE_SORTIE)}\n… sortie coupée à l'affichage`
        : fin.sortie

    return { result: `${fin.echec ? 'Échec\n' : ''}${sortie.trim() || 'Terminé.'}` }
  })

  on('turn.complete', async ($, e, next) => {
    demandes.delete(e.turnId)
    const id = e.agentId ?? PRINCIPALE
    const aServi = id === PRINCIPALE && servis.delete(e.turnId)

    await fermer($, id)
    if (aServi) {
      // Ce que ChatGPT vient d'écrire ne lui sera pas renvoyé comme historique.
      const cle = `session:${await $.session.id()}`
      const garde = (await $.store.get(cle)) as { fil: string } | undefined
      const lu = (await lignesDepuis($, undefined)).at(-1)?.uuid

      if (garde?.fil && lu) await $.store.set(cle, { fil: garde.fil, lu })
    }

    return next(e)
  })
}

FIN_CODEX_VM
cat > 'codex/types/index.d.ts' <<'FIN_CODEX_VM'
export type Choix = {
  moteur: 'claude' | 'chatgpt'
  modele: string
  effort: string
  ecriture: boolean
  natif?: boolean
}

export type Modele = { id: string; nom: string }

declare module 'claude-code' {
  interface PluginState {
    codex: { choix: Choix; modeles: Modele[] }
  }
}

FIN_CODEX_VM
cat > 'codex/tests/codex.test.ts' <<'FIN_CODEX_VM'
import { describe, expect, mock, test } from 'claude-code/testing'

import { consigneImage, ACCES, argumentsCodex, commandeLisible, historique, lireDemande, lireLigne } from '../hooks/codex'

const ligne = (valeur: unknown) => `${JSON.stringify(valeur)}\n`

const COMMANDE = {
  id: 'item_2',
  type: 'command_execution',
  command: '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "Get-Content panier.js"',
}

describe('demande', () => {
  test('les réglages en tête sont lus puis retirés', async () => {
    expect(lireDemande('modele: gpt-6.2-sol\neffort: high\n\nRelis panier.js')).toEqual({
      modele: 'gpt-6.2-sol',
      effort: 'high',
      texte: 'Relis panier.js',
    })
  })

  test('sans réglage, Astra 6.3 en effort moyen', async () => {
    expect(lireDemande('Relis panier.js')).toEqual({
      modele: 'gpt-6.3-astra',
      effort: 'medium',
      texte: 'Relis panier.js',
    })
  })

  test('un modèle ne peut pas se faire passer pour une option', async () => {
    expect(lireDemande('modele: --dangerously-bypass\nx').modele).toBe('gpt-6.3-astra')
  })
})

describe('arguments', () => {
  const demande = lireDemande('x')

  test('le relecteur est en lecture seule, sans outil externe', async () => {
    const args = argumentsCodex('codex', ACCES.relecteur, demande, undefined).join(' ')

    expect(args.includes('windows.sandbox')).toBe(true)
    expect(args.includes('sandbox_mode="read-only"')).toBe(true)
    expect(args.includes('--disable apps --disable plugins')).toBe(true)
  })

  test('le développeur écrit dans le projet, jamais sans bac à sable', async () => {
    const args = argumentsCodex('codex', ACCES.developpeur, demande, 'abc').join(' ')

    expect(args.includes('windows.sandbox')).toBe(true)
    expect(args.includes('sandbox_mode="workspace-write"')).toBe(true)
    expect(args.includes('exec resume --json')).toBe(true)
    expect(args.includes('danger')).toBe(false)
    expect(args.includes('--skip-git-repo-check')).toBe(false)
  })
})

test("une commande s'affiche sans son habillage", async () => {
  expect(commandeLisible(COMMANDE.command)).toBe('Get-Content panier.js')
  expect(lireLigne('pas du json')).toBe(undefined)
})

test('un agent relecteur est servi par Codex, sans requête à Claude', async ($, on) => {
  const sorties = [
    ligne({ type: 'thread.started', thread_id: 'fil-1' }) +
      ligne({ type: 'item.started', item: COMMANDE }).slice(0, 30),
    ligne({ type: 'item.started', item: COMMANDE }).slice(30),
    ligne({
      type: 'item.completed',
      item: { ...COMMANDE, aggregated_output: 'function total() {}', status: 'completed' },
    }),
    ligne({ type: 'item.completed', item: { id: 'i3', type: 'agent_message', text: 'Bug ligne 3.' } }) +
      ligne({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } }),
  ]
  let requetesClaude = 0
  let envoye = ''
  let argv: readonly string[] = []

  mock.store(on)
  on('agent.list', () => ({
    value: [{ id: 'a1', type: 'codex:relecteur', cwd: 'C:\\projet' }] as never,
  }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'C:\\Codex\r\n', stderr: '' } }) as never)
  on('process.open', (_, e) => {
    argv = e.argv

    return { value: { token: 'jeton' } } as never
  })
  on('process.send', (_, e) => {
    envoye += e.text

    return { value: undefined } as never
  })
  on('process.end', () => ({ value: undefined }) as never)
  on('process.close', () => ({ value: undefined }) as never)
  on('process.read', () => {
    const text = sorties.shift()

    return { value: text ? { stream: 'stdout', text } : { exit: { code: 0, signal: null } } } as never
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    requetesClaude += 1

    return { turnId: e.turnId, index: e.index, answer: 'claude', toolUses: [], stopReason: 'end_turn', usage: null }
  })

  const etape = async (index: number) => {
    const flux = $.turn.step({ turnId: 't1', index, model: 'haiku', messageCount: 1, agentId: 'a1' })

    for (;;) {
      const { done, value } = await flux.next()

      if (done) return value
    }
  }

  await $.turn.start({ text: 'Relis panier.js', turnId: 't1', agentId: 'a1' })
  const premiere = await etape(0)

  expect(premiere.stopReason).toBe('tool_use')
  expect(premiere.toolUses[0]?.name).toBe('mcp__codex__action')

  const vue = await $.tool.call({
    tool: 'mcp__codex__action',
    agentId: 'a1',
    ...(premiere.toolUses[0]?.input as object),
  } as never)

  expect(String(vue.result)).toBe('function total() {}')

  const finale = await etape(1)

  expect(finale.answer).toBe('Bug ligne 3.')
  expect(finale.usage?.model).toBe('gpt-6.3-astra')
  expect(argv[0]).toBe('C:\\Codex\\app\\resources\\codex.exe')
  expect(envoye.endsWith('Relis panier.js')).toBe(true)
  expect(requetesClaude).toBe(0)
})

test("l'historique transmis à ChatGPT exclut les rappels et la demande en cours", async () => {
  expect(
    historique(
      [
        { role: 'user', text: '<system-reminder>x</system-reminder>Bonjour' },
        { role: 'assistant', text: 'Salut' },
        { role: 'user', text: 'Et ensuite ?' },
      ],
      'Et ensuite ?',
    ),
  ).toBe('Personne : Bonjour\n\nAssistant : Salut')
})

test('le bandeau ne montre les réglages ChatGPT que quand il est choisi', async ($, on) => {
  mock.store(on)
  const ui = await $.ui.mount({
    plugin: 'codex',
    component: 'AbovePrompt',
    surface: 'desktop',
    requestId: 'codex',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, bodyColumns: 80 },
  } as never)

  expect(await ui.find({ key: 'modele' } as never)).toBe(undefined)
  await (ui as never as { select: (a: object) => Promise<void> }).select({ key: 'moteur', value: 'chatgpt' })
  expect((await ui.find({ key: 'modele' } as never)) !== undefined).toBe(true)
  await ui.unmount()
})

test('raccourcis texte dans la session principale', async ($, on) => {
  mock.store(on)
  let claude = 0
  let codex = 0
  let lancement: readonly string[] = []
  let envoye = ''
  let message = ''
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    claude++
    return { turnId: e.turnId, index: e.index, answer: 'Claude', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('session.cwd', () => ({ value: 'C:\\projet' }) as never)
  on('session.id', () => ({ value: 'session' }) as never)
  on('session.messages', () => ({ value: [{ role: 'user', text: message }] }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'C:\\Codex\r\n', stderr: '' } }) as never)
  on('process.open', (_, e) => {
    lancement = e.argv
    codex++
    return { value: { token: 'jeton' } } as never
  })
  on('process.send', (_, e) => {
    envoye = e.text
    return { value: undefined } as never
  })
  on('process.end', () => ({ value: undefined }) as never)
  on('process.close', () => ({ value: undefined }) as never)
  on('process.read', () => ({ value: { stream: 'stdout', text:
    ligne({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Lu' } }) +
    ligne({ type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } })
  } }) as never)
  let n = 0
  const tour = async (text: string, model = 'haiku') => {
    message = text
    const turnId = 'message' + ++n
    await $.turn.start({ text, turnId })
    const flux = $.turn.step({ turnId, index: 0, model, messageCount: 1 })
    for (;;) {
      const r = await flux.next()
      if (r.done) return r.value.answer
    }
  }
  expect((await tour('@SOL')).includes('gpt-6.2-sol')).toBe(true)
  expect((await tour('@status')).includes('lecture seule')).toBe(true)
  expect((await tour('@astra')).includes('gpt-6.3-astra')).toBe(true)
  expect((await tour('@menu')).includes('@effort')).toBe(true)
  expect((await tour('@debug')).includes('Interfaces connectées')).toBe(true)
  expect((await tour('@menu texte')).includes('@effort')).toBe(true)
  expect((await tour('@effort high')).includes('· high ·')).toBe(true)
  expect((await tour('@effort invalide')).includes('· high ·')).toBe(true)
  expect((await tour('@ecriture non')).includes('· lecture seule.')).toBe(true)
  expect((await tour('@écriture')).includes('· peut modifier.')).toBe(true)
  expect((await tour('@lecture')).includes('· lecture seule.')).toBe(true)
  expect(await tour('@claude')).toBe('Moteur actif : Claude.')
  expect((await tour('@ecriture')).includes('refusée')).toBe(true)
  expect(claude).toBe(0)
  expect(codex).toBe(0)
  expect(await tour('@astral')).toBe('Claude')
  expect(await tour('@astra Relis panier.js')).toBe('Lu')
  expect(envoye.includes('@astra')).toBe(false)
  expect(envoye.split('Relis panier.js').length).toBe(2)
  expect(claude).toBe(1)
  expect(codex).toBe(1)
  expect(await tour('Lecture avec Sol', 'codex-sol')).toBe('Lu')
  expect(lancement[lancement.indexOf('--model') + 1]).toBe('gpt-6.2-sol')
  expect(await tour('Lecture avec Astra', 'codex-astra')).toBe('Lu')
  expect(lancement[lancement.indexOf('--model') + 1]).toBe('gpt-6.3-astra')
  expect((await tour('@claude', 'codex-astra')).includes('/model')).toBe(true)
  expect(codex).toBe(3)
  expect(claude).toBe(1)
  expect(await tour('Retour Claude', 'sonnet')).toBe('Claude')
  expect(claude).toBe(2)
})

test('images seules, avec raccourci ou avec texte, y compris en reprise', async () => {
  const images = ['C:\capture 1.png', 'C:\capture 2.png']
  const texte = consigneImage('', images)
  expect(texte.includes('Analyse')).toBe(true)
  expect(consigneImage('@astra', images)).toBe(texte)
  expect(consigneImage('Lis ceci', images)).toBe('Lis ceci')
  expect(consigneImage('', [])).toBe('')
  for (const fil of [undefined, 'fil']) {
    const args = argumentsCodex('codex', { ...ACCES.relecteur, images }, lireDemande(texte), fil)
    const debut = args.indexOf('--image')
    expect(args.slice(debut, debut + 4)).toEqual(['--image', images[0], '--image', images[1]])
  }
})
test('effort via -c pour exec et exec resume sur Windows', async () => {
  for (const fil of [undefined, 'fil']) {
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      const args = argumentsCodex('codex', ACCES.relecteur, { ...lireDemande('test'), effort }, fil)
      expect(args.includes('--effort')).toBe(false)
      const position = args.indexOf(`model_reasoning_effort="${effort}"`)
      expect(position > 0 && args[position - 1] === '-c').toBe(true)
    }
  }
})
test('Debian conserve le bac à sable sans option Windows', async () => {
  for (const fil of [undefined, 'fil']) {
    const args = argumentsCodex('/home/test/bin/codex', ACCES.relecteur, lireDemande('test'), fil, false)
    expect(args.join(' ').includes('windows.sandbox')).toBe(false)
    expect(args.includes('sandbox_mode="read-only"')).toBe(true)
    expect(args.includes('resume')).toBe(!!fil)
  }
})
FIN_CODEX_VM
cat > 'codex/tsconfig.json' <<'FIN_CODEX_VM'
{
  "extends": "./.claude-plugin/types/tsconfig.json"
}

FIN_CODEX_VM
printf 'export const executableLinux = "%s"\n' "$bin" > codex/hooks/plateforme.ts
claude plugin validate .
claude plugin test ./codex
if [[ "${1:-}" == "--test-selecteur" ]]; then
  cd "$projet"
  echo "Essai 0.6.1 uniquement dans cette session. Fichiers temporaires dans $stage"
  echo "Dans ce terminal, ouvre /model pour vérifier les lignes ChatGPT."
  exec claude --settings "$stage/model-picker.json" --plugin-dir "$stage/codex" --remote-control "Test sélecteur 0.6.1"
fi
cd "$HOME"
backup=""
if [[ -e "$root" ]]; then
  [[ ! -L "$root" && -f "$root/.claude-plugin/marketplace.json" ]] || die "Dossier inattendu : $root"
  grep -q 'vm-claude-local' "$root/.claude-plugin/marketplace.json" || die "Marketplace différente"
  backup="$stage.previous"
  mv -T -- "$root" "$backup"
  echo "Sauvegarde : $backup"
fi
if ! mv -T -- "$stage" "$root"; then
  if [[ -n "$backup" ]]; then mv -T -- "$backup" "$root"; fi
  die "Échec de la mise à jour"
fi
cd "$root"
if ! claude plugin list --json | grep -F '"codex@vm-claude-local"' >/dev/null; then
  claude plugin install codex --marketplace "$root" --scope user
fi
claude plugin list
echo "Relance Remote Control depuis le projet puis envoie @debug dans une nouvelle session."

