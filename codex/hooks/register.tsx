import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnStepChunk } from 'claude-code'

import type { Choix, Modele } from '../types'

import {
  ACCES,
  argumentsCodex,
  avecHistorique,
  consigne,
  consigneImage,
  decrireQuota,
  DEMANDE_QUOTA,
  EFFORTS,
  effortEquivalent,
  enTete,
  historique,
  lireDemande,
  lireLigne,
  lireModeles,
  lireQuota,
  MODELE,
  relaisDe,
  sansRappels,
  type Acces,
  type Action,
  type Demande,
  type Evenement,
  type Fenetre,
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
  temporaires: string[]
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

/** Une image jointe : la copie faite par Claude Code, sinon ses octets, sinon la raison de l'échec. */
type ImageRecue = { chemin?: string; base64?: string; type?: string; erreur?: string }

/** Un message de la personne ou du moteur, de son envoi jusqu'au tour qui le traite. */
type Envoi = {
  texte: string
  origine: Origine | undefined
  images: ImageRecue[]
  /** Le tour déjà en cours à l'envoi. */
  tour: string | undefined
  /** Vrai quand le message a rejoint ce tour au lieu d'en ouvrir un autre. */
  estLivre: boolean
}

type Fiche = { role: Role; cwd: string; acces: Acces; reglages?: Demande; annonce?: string }

const PRINCIPALE = 'principale'

const DEPART: Choix = { moteur: 'claude', modele: MODELE, effort: 'medium', ecriture: null }

const choix = atom({ plugin: 'codex', key: 'choix' } as const, DEPART)

const modeles = atom({ plugin: 'codex', key: 'modeles' } as const, [
  { id: MODELE, nom: 'GPT-6.3-Astra' },
] as Modele[])

const OUTIL = 'mcp__codex__action'

const MODES_SANS_QUESTION = ['acceptEdits', 'auto', 'bypassPermissions']

const LIMITE_SORTIE = 20_000

const SEUIL_QUOTA = 90

const DUREE_QUOTA = 5 * 60_000

const SECOURS =
  "Tu es un agent de secours. L'intégration Codex n'a pas répondu et tu n'es pas le modèle demandé. N'exécute rien et réponds exactement : « L'intégration Codex n'a pas fonctionné : aucun travail n'a été fait. »"

const REGLAGES = `Pour choisir un autre modèle, commence le prompt par une ligne « modele: <id> » (${MODELE} par défaut ; par exemple gpt-6.2-sol, gpt-6.1-terra, gpt-6-luna). Pour le niveau de réflexion, ajoute une ligne « effort: low|medium|high|xhigh|max » (medium par défaut). Le prompt doit se suffire à lui-même : l'agent ne voit pas cette conversation.`

const agents = new Map<string, Fiche | null>()
const demandes = new Map<string, string>()
const raccourci = /^@(astra|sol|claude|status|debug|menu|effort|lecture|ecriture|écriture|raccourcis)(?:\s+([\s\S]+))?$/i
const executions = new Map<string, Execution>()
const servis = new Set<string>()
const annonces = new Set<string>()

// D'où vient chaque message : seul Remote Control (« bridge ») utilise les raccourcis du menu.
type Origine = 'composer' | 'bridge' | 'sdk' | 'unclassified'
const ORIGINES: readonly string[] = ['composer', 'bridge', 'sdk', 'unclassified']
let envois: Envoi[] = []
const imagesDuTour = new Map<string, ImageRecue[]>()
let dernieresImages: ImageRecue[] = []
let origine: Origine | undefined
let effortRecu = ''
// Vrai tant que le moteur vient d'une session précédente et non d'un choix fait ici.
let estHerite = false

let cheminCodex: string | undefined
let modePermission: string | undefined
let quota: Fenetre[] = []
let quotaLe = 0
let estAReproposer = false

// Réserver ces identifiants au sélecteur pour ne pas détourner un modèle de passerelle.
const natifs = new Map([['codex-astra', MODELE], ['codex-sol', 'gpt-6.2-sol']])
const viaSelecteur = 'Sélectionne le modèle dans /model pour quitter le mode natif.'
const viaMenu = 'Choisis le modèle dans le menu de Claude : il décide du moteur en Remote Control.'
let dernierModele = ''
const bandeaux = new Map<string, string>()
const aide = [
  'Moteur : @astra · @sol · @claude',
  'Effort Codex : @effort low | medium | high | xhigh | max',
  'Fichiers : @lecture ou @ecriture pour cette session ; sinon, le mode de Claude décide (écriture en auto et acceptEdits)',
  'Remote Control : dans le menu de modèles, Opus 4.8 = Astra 6.3 et Opus 4.7 = Sol 6.2, avec l’effort du menu',
  'Activer ou couper ces raccourcis : @raccourcis oui | non',
  'Diagnostic : @debug · État et quota ChatGPT : @status',
].join('\n')
const bloque = () => modePermission === 'plan' || modePermission === 'dontAsk'

/** Sans @lecture ni @ecriture, Codex écrit dans les modes où Claude modifie aussi sans demander. */
const peutEcrire = ({ ecriture }: Choix) =>
  !bloque() && (ecriture ?? MODES_SANS_QUESTION.includes(modePermission ?? ''))

/** En revenant à Claude, un @ecriture s'oublie mais un @lecture reste. */
const accesOublie = ({ ecriture }: Choix) => (ecriture === false ? false : null)

/** Demande à Codex l'état de l'abonnement ; ne lance aucun modèle. */
async function actualiserQuota($: EngineInterface, estForce = false) {
  const maintenant = Date.now()

  if (!estForce && maintenant - quotaLe < DUREE_QUOTA) return
  quotaLe = maintenant
  try {
    const cwd = await $.session.cwd()
    const codex = await trouverCodex($, !cwd.startsWith('/'))
    const { token } = await $.process.open({
      argv: [codex, 'app-server', '--disable', 'apps', '--disable', 'plugins'],
      cwd,
    })
    const limite = $.clock.after(8_000, () => void $.process.close({ token }).catch(() => undefined))

    try {
      let sortie = ''

      await $.process.send({ token, text: DEMANDE_QUOTA })
      for (;;) {
        const morceau = await $.process.read({ token })

        if ('exit' in morceau) throw new Error('quota indisponible')
        if (!('text' in morceau) || morceau.stream === 'stderr') continue
        sortie += morceau.text
        const lu = lireQuota(sortie)

        if (lu) {
          quota = lu
          break
        }
      }
    } finally {
      limite.cancel()
      await $.process.close({ token }).catch(() => undefined)
    }
  } catch {
    // Mieux vaut ne rien afficher qu'un ancien chiffre.
    quota = []
  }
  $.ui.invalidate('ui.render')
}

const texteQuota = () => decrireQuota(quota, Date.now())

function alerteQuota() {
  const proches = quota.filter(fenetre => fenetre.pourcent >= SEUIL_QUOTA)

  return proches.length > 0
    ? `⚠️ Quota ChatGPT presque épuisé : ${decrireQuota(proches, Date.now())}`
    : ''
}

const decrireImages = (images: readonly ImageRecue[]) =>
  images
    .map(image =>
      image.chemin
        ? 'copie de Claude Code'
        : image.base64
          ? 'récupérée par le plugin'
          : `illisible (${image.erreur ?? 'raison inconnue'})`,
    )
    .join(', ')

/** Lit les images pendant l'envoi : ensuite, le moteur ne donne plus leurs octets. */
async function lireImages(
  $: EngineInterface,
  pieces: readonly { type: string; id?: string }[],
): Promise<ImageRecue[]> {
  const images: ImageRecue[] = []

  for (const { type, id } of pieces) {
    if (type !== 'image') continue
    const image: ImageRecue = {}

    images.push(image)
    try {
      let offset: number | undefined = 0
      let base64 = ''

      while (id && offset !== undefined) {
        const lu = await $.prompt.media({ id, offset })

        if (lu.base64 === undefined) throw new Error(lu.deny ?? lu.unreadable)
        base64 += lu.base64
        image.type = lu.mediaType
        offset = lu.next
      }
      if (base64) image.base64 = base64
    } catch (erreur) {
      image.erreur = erreur instanceof Error ? erreur.message : String(erreur)
    }
  }

  return images
}

/** Donne à Codex un fichier par image ; ceux créés ici sont à supprimer après usage. */
async function fichiersImages($: EngineInterface, images: readonly ImageRecue[]) {
  const chemins: string[] = []
  const temporaires: string[] = []
  const erreurs: string[] = []

  for (const image of images) {
    if (image.chemin) {
      chemins.push(image.chemin)
      continue
    }
    if (!image.base64) {
      erreurs.push(image.erreur ?? 'raison inconnue')
      continue
    }
    const dossier = (await $.env.get('TEMP')) || (await $.env.get('TMPDIR')) || '/tmp'
    const extension = /^image\/(\w+)/.exec(image.type ?? '')?.[1] ?? 'png'
    const chemin = `${dossier}/codex-in-claude-${crypto.randomUUID()}.${extension}`

    try {
      await $.fs.write(chemin, { base64: image.base64 })
      chemins.push(chemin)
      temporaires.push(chemin)
    } catch (erreur) {
      erreurs.push(erreur instanceof Error ? erreur.message : String(erreur))
    }
  }

  return { chemins, temporaires, erreurs }
}

async function supprimer($: EngineInterface, chemins: readonly string[]) {
  for (const chemin of chemins) await $.fs.remove(chemin).catch(() => undefined)
}

/** Les messages arrivés pendant ce tour, que Codex n'a pas encore lus. */
function prendreLivres(tour: string) {
  const livres = envois.filter(envoi => envoi.estLivre && envoi.tour === tour)

  envois = envois.filter(envoi => !livres.includes(envoi))

  return livres
}

const raccourcisActifs = async ($: EngineInterface) => (await $.store.get('raccourcis')) !== false

async function panneau($: EngineInterface, nom: string, arg: string): Promise<string> {
  if (nom === 'raccourcis') {
    if (arg !== 'oui' && arg !== 'non') return aide
    await $.store.set('raccourcis', arg === 'oui')
    const avant = await read($, choix)
    if (arg === 'non' && avant.relais) {
      await choisir($, { moteur: 'claude', relais: false, ecriture: accesOublie(avant) })
    }
    return arg === 'oui'
      ? 'Raccourcis du menu activés : ils s’appliquent au prochain message envoyé en Remote Control.'
      : 'Raccourcis du menu coupés : Opus 4.8 et Opus 4.7 redeviennent des modèles Claude.'
  }
  if (nom === 'debug') {
    let interfaces = 'indisponibles'
    try { interfaces = (await $.session.surfaces()).join(', ') || 'aucune déclarée' } catch {}
    const rendu = Array.from(bandeaux, ([surface, etat]) => surface + ' (' + etat + ')')
    return [
      'Codex 0.6.4 · mode Claude : ' + (modePermission ?? 'inconnu'),
      'Modèle reçu du client : ' + dernierModele + ' · effort ' + (effortRecu || 'non transmis'),
      'Origine du message : ' + (origine ?? 'inconnue') + (origine === 'bridge' ? ' (Remote Control)' : ''),
      'Raccourcis du menu en Remote Control : ' + ((await raccourcisActifs($)) ? 'activés' : 'coupés'),
      'Dernières images reçues : ' + (decrireImages(dernieresImages) || 'aucune'),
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
    if ((await read($, choix)).relais) return 'Choisis l’effort dans le menu de Claude : il est repris tel quel.'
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
  const { moteur, modele, effort, natif, relais } = await read($, choix)

  // Une nouvelle session reprend le dernier moteur choisi, jamais le droit d'écrire.
  $.ui.invalidate('ui.render')
  if (!natif && !relais) await $.store.set('choix', { moteur, modele, effort })
}

/** Un choix fait dans le bandeau ou par commande remplace celui du menu Remote Control. */
const choisirIci = ($: EngineInterface, partie: Partial<Choix>) =>
  choisir($, { ...partie, relais: false })

/** La session elle-même, quand la personne a choisi ChatGPT. */
async function sessionChatGPT($: EngineInterface): Promise<Fiche | null> {
  const voulu = await read($, choix)

  if (voulu.moteur !== 'chatgpt') return null

  return {
    role: 'session',
    cwd: await $.session.cwd(),
    acces: { ecriture: peutEcrire(voulu), horsGit: true },
    reglages: { modele: voulu.modele, effort: voulu.effort, texte: '' },
    // Le menu affiche un nom de modèle Claude : la réponse dit quel moteur a vraiment servi.
    ...(voulu.relais ? { annonce: enTete(await nomDe($, voulu.modele), voulu.effort) } : {}),
  }
}

async function nomDe($: EngineInterface, id: string) {
  return (await read($, modeles)).find(m => m.id === id)?.nom ?? id
}

async function lignesDepuis($: EngineInterface, uuid: string | undefined): Promise<Ligne[]> {
  const suite = uuid === undefined ? undefined : await $.session.messages({ after: uuid })

  if (suite !== undefined && !('deny' in suite)) return suite as Ligne[]
  const tout = await $.session.messages({ last: 400 })

  return 'deny' in tout ? [] : (tout as Ligne[])
}

async function trouverCodex($: EngineInterface, windows: boolean) {
  if (cheminCodex) return cheminCodex

  if (!windows) {
    // Une session SSH ou un service n'a pas toujours le PATH du terminal.
    const { stdout } = await $.process
      .run(['sh', '-lc', 'command -v codex || ls "$HOME/.local/bin/codex"'])
      .catch(() => ({ stdout: '' }))

    cheminCodex = stdout.split('\n').map(l => l.trim()).findLast(l => l.startsWith('/')) ?? 'codex'

    return cheminCodex
  }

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
  await supprimer($, execution.temporaires)
}

async function lancer(
  $: EngineInterface,
  id: string,
  tour: string,
  fiche: Fiche,
  suite?: { texte: string; lu: string | undefined; images: ImageRecue[] },
) {
  const brut = suite?.texte ?? demandes.get(tour) ?? ''
  const demande = fiche.reglages ? { ...fiche.reglages, texte: brut.trim() } : lireDemande(brut)
  const acces = { ...fiche.acces }

  demandes.delete(tour)

  const cle = id === PRINCIPALE ? `session:${await $.session.id()}` : `session:${id}`
  const garde = (await $.store.get(cle)) as string | { fil: string; lu?: string } | undefined
  const reprise = typeof garde === 'string' ? garde : garde?.fil
  let lu = suite?.lu
  const recues = suite?.images ?? (id === PRINCIPALE ? (imagesDuTour.get(tour) ?? []) : [])

  if (id === PRINCIPALE && !suite) {
    const lignes = await lignesDepuis($, typeof garde === 'object' ? garde.lu : undefined)

    lu = lignes.at(-1)?.uuid ?? (typeof garde === 'object' ? garde.lu : undefined)
    if (!recues.length) demande.texte = demande.texte || sansRappels(lignes.findLast(l => l.role === 'user')?.text ?? '')
    const original = demande.texte
    demande.texte = consigneImage(original, recues.length)
    if (demande.texte) {
      const contexte = historique(lignes, original)
      const instruction = raccourci.exec(demande.texte)?.[2] ?? demande.texte
      demande.texte = avecHistorique(contexte, instruction)
    }
  } else if (suite) {
    demande.texte = consigneImage(demande.texte, recues.length)
  }
  if (!demande.texte) throw new Error('la demande est vide')

  const { chemins, temporaires, erreurs } = await fichiersImages($, recues)

  if (erreurs.length > 0) {
    // Mieux vaut le dire que laisser ChatGPT répondre sans avoir vu l'image.
    await supprimer($, temporaires)
    throw new Error(`image illisible, renvoie-la (${erreurs.join(' ; ')})`)
  }
  acces.images = chemins

  const windows = !fiche.cwd.startsWith('/')
  const { token } = await $.process
    .open({
      argv: argumentsCodex(await trouverCodex($, windows), acces, demande, reprise, windows),
      cwd: fiche.cwd,
    })
    .catch(async erreur => {
      await supprimer($, temporaires)
      throw erreur
    })
  const execution: Execution = {
    tour,
    jeton: token,
    temporaires,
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

/** Vrai quand le menu d'un client Remote Control désigne encore ChatGPT. */
const menuDecide = async ($: EngineInterface) =>
  origine === 'bridge' &&
  (await read($, choix)).relais === true &&
  relaisDe(await $.session.model()) !== undefined

export const register: Register = on => {
  on('prompt.submit', async ($, e, next) => {
    const envoi: Envoi = {
      texte: e.text,
      // Une notification ou une tâche planifiée garde l'origine du dernier message de la personne.
      origine: ORIGINES.includes(e.origin.kind) ? (e.origin.kind as Origine) : undefined,
      images: await lireImages($, e.attachments ?? []),
      tour: e.turnId,
      estLivre: false,
    }

    // Sans tour en cours, un ancien envoi resté là n'a jamais ouvert de tour.
    if (e.turnId === undefined) envois = envois.filter(ancien => ancien.tour !== undefined)
    envois = [...envois.slice(-49), envoi]
    if (envoi.images.length > 0) dernieresImages = envoi.images
    const entre = await next(e)

    if (entre.drop !== undefined) envois = envois.filter(autre => autre !== envoi)

    return entre
  })

  // Un message envoyé pendant un tour peut le rejoindre : la conversation relue ne le montre pas.
  on('session.append', { door: 'delivery' }, ($, e, next) => {
    if (e.agentId === undefined) {
      const contenu = JSON.stringify(e.message)
      const enAttente = envois.filter(envoi => envoi.tour !== undefined && !envoi.estLivre)
      const envoi =
        enAttente.find(
          ({ texte }) => texte !== '' && contenu.includes(JSON.stringify(texte).slice(1, -1)),
        ) ?? enAttente.find(({ texte }) => texte === '')

      if (envoi) envoi.estLivre = true
    }

    return next(e)
  })

  on('session.attach', async ($, e, next) => {
    const client = await next(e)
    $.ui.invalidate('ui.render')
    return client
  })

  on('session.start', async ($, e, next) => {
    const demarree = await next(e)

    if ((await $.state.get({ plugin: 'codex', key: 'choix' } as const)).version === 0) {
      const dernier = (await $.store.get('choix')) as Partial<Choix> | undefined

      if (dernier) {
        await update($, choix, () => ({ ...DEPART, ...dernier, ecriture: null }))
        estHerite = true
      }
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
    if (await menuDecide($)) return { text: viaMenu, isTextDisplayOnly: true }
    const mots = e.args.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const effort = mots.find(mot => EFFORTS.includes(mot))
    const acces = mots.find(mot => ['lecture', 'ecriture'].includes(mot))
    const modele = mots.find(
      mot => mot !== effort && mot !== acces && /^[a-z0-9][\w.-]*$/.test(mot),
    )

    await choisirIci($, {
      moteur: 'chatgpt',
      ...(effort ? { effort } : {}),
      ...(modele ? { modele } : {}),
      ...(acces ? { ecriture: acces === 'ecriture' } : {}),
    })
    const actuel = await read($, choix)

    return { text: `Cette session continue avec ${actuel.modele} (effort ${actuel.effort}, ${peutEcrire(actuel) ? 'peut modifier les fichiers' : 'lecture seule'}).`, isTextDisplayOnly: true }
  })

  on('command.run', { command: 'claude' }, async $ => {
    if (natifs.has(await $.session.model())) return { text: viaSelecteur, isTextDisplayOnly: true }
    if (await menuDecide($)) return { text: viaMenu, isTextDisplayOnly: true }
    await choisirIci($, { moteur: 'claude' })

    return { text: 'Cette session revient à Claude.', isTextDisplayOnly: true }
  })

  on('classic.UserPromptSubmit', ($, e, next) => {
    modePermission = e.permission_mode
    const copies = (e.attachments ?? []).filter(piece => piece.type === 'image')
    const envoi = copies.length > 0 ? envois.findLast(autre => autre.texte === e.prompt) : undefined

    copies.forEach((copie, rang) => {
      // Sans copie sur le disque, les octets lus à l'envoi prennent le relais.
      if (envoi && copie.file_path) envoi.images[rang] = { chemin: copie.file_path }
    })

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    bandeaux.set(e.surface, e.props.hasSurvey ? 'sondage' : 'demandé')
    if (e.props.hasSurvey) return next(e)

    const actuel = await read($, choix)
    const liste = await read($, modeles)
    const { Box, Select, Text } = $.ui.resolve(e)
    const estChatGPT = actuel.moteur === 'chatgpt'
    const consomme = texteQuota()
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
          onSelect={valeur => choisirIci($, { moteur: valeur === 'chatgpt' ? 'chatgpt' : 'claude' })}
        />}
        {estChatGPT && !actuel.natif && (
          <Select
            key="modele"
            options={options}
            value={actuel.modele}
            onSelect={valeur => choisirIci($, { modele: valeur })}
          />
        )}
        {estChatGPT && (
          <Select
            key="effort"
            options={EFFORTS.map(effort => ({ value: effort, label: `Effort ${effort}` }))}
            value={actuel.effort}
            onSelect={valeur => choisirIci($, { effort: valeur })}
          />
        )}
        {estChatGPT && (
          <Select
            key="acces"
            options={[
              { value: 'lecture', label: 'Lecture seule' },
              { value: 'ecriture', label: 'Peut modifier' },
            ]}
            value={peutEcrire(actuel) ? 'ecriture' : 'lecture'}
            onSelect={valeur => choisir($, { ecriture: valeur === 'ecriture' && !bloque() })}
          />
        )}
        {estChatGPT && <Text dimColor>{consomme ? `Quota ChatGPT : ${consomme}` : 'Quota ChatGPT'}</Text>}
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
    if (e.agentId === undefined) {
      const envoi = envois.find(autre => !autre.estLivre && autre.texte === e.text)
      // Un texte réécrit en route ne se retrouve pas, mais ses images restent à transmettre.
      const pris = envoi ? [envoi] : e.text ? envois.filter(autre => autre.images.length > 0 && !autre.estLivre) : []

      origine = envoi?.origine ?? origine
      imagesDuTour.set(e.turnId, pris.flatMap(autre => autre.images))
      envois = envois.filter(autre => !pris.includes(autre))
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const id = e.agentId ?? PRINCIPALE
    // Un tour commencé avec un moteur se termine avec lui.
    const enCours = executions.get(id)?.tour === e.turnId
    // Seul le message direct du premier pas peut changer le moteur.
    if (e.agentId === undefined && e.index === 0 && !enCours) {
      const aChange = dernierModele !== '' && dernierModele !== e.model
      dernierModele = e.model
      effortRecu = String(e.effort ?? '')
      const estDistant = origine === 'bridge'
      const natif = natifs.get(e.model)
      const relais =
        !natif && estDistant && (await raccourcisActifs($)) ? relaisDe(e.model) : undefined
      const cible = natif ?? relais
      const avant = await read($, choix)
      const effort = relais ? (effortEquivalent(e.effort) ?? avant.effort) : avant.effort
      if (cible) {
        if (
          avant.moteur !== 'chatgpt' ||
          avant.modele !== cible ||
          avant.effort !== effort ||
          !!avant.natif !== !!natif ||
          !!avant.relais !== !!relais
        ) {
          await choisir($, {
            moteur: 'chatgpt', modele: cible, effort, natif: !!natif, relais: !!relais,
          })
        }
      } else if (
        avant.natif ||
        avant.relais ||
        // À distance, un modèle Claude pris dans le menu veut dire Claude.
        (estDistant && avant.moteur === 'chatgpt' && (aChange || estHerite))
      ) {
        await choisir($, { moteur: 'claude', natif: false, relais: false, ecriture: accesOublie(avant) })
      }
      estHerite = false
      const commande = raccourci.exec((demandes.get(e.turnId) ?? '').trim())
      if (commande) {
        const nom = commande[1]!.toLowerCase()
        const instruction = commande[2]
        const conflit = !!cible && ['astra', 'sol', 'claude'].includes(nom) && natifs.get('codex-' + nom) !== cible
        const local = conflit || !['astra', 'sol', 'claude', 'status'].includes(nom)
        const detail = conflit ? (relais ? viaMenu : viaSelecteur) : local
          ? instruction && !['menu', 'effort', 'raccourcis'].includes(nom) ? aide
          : await panneau($, nom.replace('é', 'e'), instruction?.trim().toLowerCase() ?? '')
          : ''
        if (!conflit && (nom === 'astra' || nom === 'sol')) {
          await choisir($, { moteur: 'chatgpt', modele: nom === 'astra' ? MODELE : 'gpt-6.2-sol' })
        } else if (!conflit && nom === 'claude') {
          await choisir($, { moteur: 'claude' })
        }
        if (local || (!instruction && (!imagesDuTour.get(e.turnId)?.length || nom === 'claude')) || nom === 'status') {
          const actif = await read($, choix)
          const acces = peutEcrire(actif) ? 'peut modifier' : 'lecture seule'
          const etat = nom === 'status' && instruction
            ? 'Utilise @status seul. Aucune tâche lancée.'
            : actif.moteur === 'claude' ? 'Moteur actif : Claude.'
            : `Moteur actif : ChatGPT · ${actif.modele} · ${actif.effort} · ${acces}.`
          let answer = detail ? etat + '\n\n' + detail : etat
          if (nom === 'status' && !instruction) {
            await actualiserQuota($, true)
            answer += '\nQuota ChatGPT : ' + (texteQuota() || 'indisponible') + '.'
          }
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

    if (id === PRINCIPALE && fiche?.annonce && !annonces.has(e.turnId)) {
      annonces.add(e.turnId)
      yield texte(fiche.annonce)
    }
    next.signal.addEventListener('abort', interrompre, { once: true })
    try {
      let execution = executions.get(id)

      if (!execution || execution.tour !== e.turnId) {
        await fermer($, id)
        if (!fiche) throw new Error('la session est revenue à Claude')
        execution = await lancer($, id, e.turnId, fiche)
      }
      modele = execution.demande.modele
      if (id === PRINCIPALE) {
        servis.add(e.turnId)
        // En parallèle de la réponse : elle n'attend pas le quota.
        void actualiserQuota($)
      }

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
            const livres = prendreLivres(e.turnId)
            const textes = livres.map(envoi => envoi.texte.trim()).filter(Boolean)
            const relus = lignes
              .filter(ligne => execution!.lu !== undefined && ligne.role === 'user')
              .map(ligne => sansRappels(ligne.text))
              .filter(texte => texte && !textes.includes(texte))
            const ajouts = [...relus, ...textes]
            const images = livres.flatMap(envoi => envoi.images)

            if (ajouts.length > 0 || images.length > 0) {
              const lu = lignes.at(-1)?.uuid ?? execution.lu

              await fermer($, id)
              execution = await lancer($, id, e.turnId, fiche, {
                texte: ajouts.join('\n\n'),
                lu,
                images,
              })
              continue
            }
          }
          // Pour la session, la taille du contexte reste celle que le moteur mesure lui-même.
          const usage =
            id === PRINCIPALE
              ? consommation(modele, 0, 0, evenement.sortie)
              : consommation(modele, evenement.entree, evenement.cache, evenement.sortie)

          if (!reponse || reponse === fiche?.annonce) yield texte('Codex a terminé sans message final.')
          const alerte = id === PRINCIPALE ? alerteQuota() : ''
          if (alerte) yield texte(alerte)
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
      if (id === PRINCIPALE) {
        await actualiserQuota($, true)
        const alerte = alerteQuota()
        if (alerte) yield texte(alerte)
      }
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
    if (id === PRINCIPALE) {
      annonces.delete(e.turnId)
      imagesDuTour.delete(e.turnId)
      prendreLivres(e.turnId)
    }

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
