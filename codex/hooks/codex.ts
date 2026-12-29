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

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// En Remote Control, Claude Desktop n'affiche ni le bandeau ni de nouveaux modèles :
// ces anciens modèles de son menu y servent de raccourcis vers ChatGPT.
const RELAIS = new Map([
  ['claude-opus-4-8', MODELE],
  ['claude-opus-4-7', 'gpt-6.2-sol'],
])

/** Le modèle ChatGPT désigné par un ancien modèle Claude, avec ou sans date ni contexte long. */
export const relaisDe = (modele: string) =>
  RELAIS.get(modele.toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, ''))

/** L'effort du menu Claude, quand Codex a le même niveau. */
export const effortEquivalent = (effort: unknown) =>
  typeof effort === 'string' && EFFORTS.includes(effort) ? effort : undefined

export const enTete = (nom: string, effort: string) => `**ChatGPT · ${nom} · effort ${effort}**`

const sansEnTete = (texte: string) => texte.replace(/^\*\*ChatGPT · [^\n]*\*\*\s*/, '')

const CONSIGNES: Record<Role, string> = {
  relecteur:
    "Tu es un agent de relecture. Tu lis et tu analyses, tu ne modifies aucun fichier. Vérifie chaque problème dans le code avant de le signaler, avec le fichier et la ligne, du plus grave au moins grave. S'il n'y a rien à signaler, dis-le. Réponds dans la langue de la demande : ta réponse finale est le rapport remis à la session qui t'a lancé.",
  developpeur:
    "Tu es un agent de développement. Fais la modification demandée, sans élargir le périmètre, et vérifie-la quand c'est possible. Ne crée pas de commit et ne pousse rien. Réponds dans la langue de la demande : ta réponse finale est le rapport remis à la session qui t'a lancé, avec les fichiers modifiés, ce que tu as vérifié et ce qui ne l'est pas.",
  session:
    "Tu es l'assistant de développement de cette session et tu réponds directement à la personne, dans sa langue. Si un historique est fourni, il vient de la même conversation, tenue avec un autre modèle : poursuis-la. Ne crée pas de commit et ne pousse rien sans qu'elle le demande. Si l'écriture t'est refusée, dis-lui d'envoyer @ecriture.",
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
    // Sans AGENTS.md, les règles écrites pour Claude valent aussi pour ChatGPT.
    '-c',
    'project_doc_fallback_filenames=["CLAUDE.md"]',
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

/** Une limite de l'abonnement ChatGPT : sa durée, la part utilisée et sa remise à zéro. */
export type Fenetre = { minutes: number; pourcent: number; retour: number }

/** Les messages à envoyer à « codex app-server » pour lire le quota sans rien consommer. */
export const DEMANDE_QUOTA = [
  { id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-in-claude', version: '1' } } },
  { method: 'initialized' },
  { id: 2, method: 'account/rateLimits/read' },
]
  .map(message => `${JSON.stringify(message)}\n`)
  .join('')

/** Le quota contenu dans la réponse de Codex ; undefined tant qu'elle n'est pas arrivée. */
export function lireQuota(sortie: string): Fenetre[] | undefined {
  for (const ligne of sortie.split('\n')) {
    let brut: Record<string, any> | null

    try {
      brut = JSON.parse(ligne)
    } catch {
      continue
    }
    if (brut?.['id'] !== 2) continue
    const limites = brut['result']?.rateLimits

    return [limites?.primary, limites?.secondary].flatMap(f =>
      typeof f?.usedPercent === 'number'
        ? [{ minutes: nombre(f.windowDurationMins), pourcent: f.usedPercent, retour: nombre(f.resetsAt) * 1000 }]
        : [],
    )
  }

  return undefined
}

const deux = (valeur: number) => String(valeur).padStart(2, '0')

/** « 45 min », « 1 h 36 » ou « 6 j 15 h ». */
export function dureeLisible(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000))
  const heures = Math.floor(minutes / 60)

  if (heures >= 24) return `${Math.floor(heures / 24)} j ${heures % 24} h`

  return heures > 0 ? `${heures} h ${deux(minutes % 60)}` : `${minutes} min`
}

export function decrireQuota(fenetres: readonly Fenetre[], maintenant: number) {
  return fenetres
    .map(({ minutes, pourcent, retour }) => {
      const nom = minutes === 10_080 ? 'semaine' : `${Math.round(minutes / 60)} h`
      const date = new Date(retour)
      const jour =
        date.toDateString() === new Date(maintenant).toDateString()
          ? ''
          : `le ${deux(date.getDate())}/${deux(date.getMonth() + 1)} `
      const heure = `à ${date.getHours()} h ${deux(date.getMinutes())}`

      return `${nom} ${Math.round(pourcent)} %${retour ? ` (retour dans ${dureeLisible(retour - maintenant)}, ${jour}${heure})` : ''}`
    })
    .join(' · ')
}

export type Ligne = { role: 'user' | 'assistant'; text: string; uuid?: string }

const LIMITE_HISTORIQUE = 60_000

/** Le texte écrit par la personne, sans les rappels que le moteur y ajoute. */
export const sansRappels = (texte: string) =>
  texte.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

/** Ce que ChatGPT n'a pas encore vu de la conversation, la fin d'abord si c'est trop long. */
export function historique(lignes: readonly Ligne[], demande: string) {
  const utiles = lignes
    .map(ligne => ({
      role: ligne.role,
      texte: ligne.role === 'assistant' ? sansEnTete(sansRappels(ligne.text)) : sansRappels(ligne.text),
    }))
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

export function consigneImage(texte: string, images: number) {
  if (images === 0) return texte
  const commande = /^@(astra|sol)$/i.test(texte)
  return texte && !commande ? texte : "Analyse les images jointes dans le contexte de la conversation. Décris ce que tu observes et propose la suite sans modifier de fichiers."
}