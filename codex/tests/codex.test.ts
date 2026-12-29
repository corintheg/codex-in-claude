import { describe, expect, mock, test } from 'claude-code/testing'

import { consigne, consigneImage, ACCES, argumentsCodex, commandeLisible, decrireQuota, dureeLisible, effortEquivalent, enTete, historique, lireDemande, lireLigne, lireQuota, relaisDe } from '../hooks/codex'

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
    if (e.argv.includes('app-server')) return { deny: 'pas de quota ici' } as never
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
  const texte = consigneImage('', images.length)
  expect(texte.includes('Analyse')).toBe(true)
  expect(consigneImage('@astra', images.length)).toBe(texte)
  expect(consigneImage('Lis ceci', images.length)).toBe('Lis ceci')
  expect(consigneImage('', 0)).toBe('')
  for (const fil of [undefined, 'fil']) {
    const args = argumentsCodex('codex', { ...ACCES.relecteur, images }, lireDemande(texte), fil)
    const debut = args.indexOf('--image')
    expect(args.slice(debut, debut + 4)).toEqual(['--image', images[0], '--image', images[1]])
  }
})
test('effort via -c pour exec et exec resume sur Windows', async () => {
  for (const fil of [undefined, 'fil']) {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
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

test('les anciens modèles et les efforts ont un équivalent exact', async () => {
  expect(relaisDe('claude-opus-4-8')).toBe('gpt-6.3-astra')
  expect(relaisDe('claude-opus-4-8[1m]')).toBe('gpt-6.3-astra')
  expect(relaisDe('claude-opus-4-7')).toBe('gpt-6.2-sol')
  expect(relaisDe('claude-opus-5-6')).toBe(undefined)
  expect(relaisDe('claude-opus-4-80')).toBe(undefined)
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) expect(effortEquivalent(effort)).toBe(effort)
  expect(effortEquivalent(undefined)).toBe(undefined)
  expect(effortEquivalent('inconnu')).toBe(undefined)
})

test("l'annonce du moteur n'est pas renvoyée dans l'historique", async () => {
  const lignes = [{ role: 'assistant' as const, text: enTete('GPT-6.3-Astra', 'high') + '\n\nSalut' }]
  expect(historique(lignes, 'x')).toBe('Assistant : Salut')
})

/** Une session principale dont Codex est simulé : `tour` envoie un message depuis une origine. */
function simuler($: any, on: any, memoire: Record<string, unknown> = {}) {
  const vu = { claude: 0, codex: 0, argv: [] as readonly string[], envoye: '', quota: '' }
  const sorties: string[] = []
  let message = ''
  let modele = ''
  let n = 0
  const pourQuota = (e: any) => e.subject.argv.includes('app-server')
  mock.clock(on)
  on('store.get', (_: any, e: any) => ({ value: memoire[e.key] }))
  on('store.set', (_: any, e: any) => { memoire[e.key] = e.value; return { value: undefined } })
  on('prompt.submit', (_: any, e: any) => ({ text: e.text }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_: any, e: any) {
    vu.claude++
    return { turnId: e.turnId, index: e.index, answer: 'Claude', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('session.cwd', () => ({ value: '/home/test' }))
  on('session.id', () => ({ value: 'session' }))
  on('session.model', () => ({ value: modele }))
  on('session.surfaces', () => ({ value: [] }))
  on('session.messages', () => ({ value: [{ role: 'user', text: message }] }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'bienvenue\n/home/test/.local/bin/codex\n', stderr: '' } }))
  on('process.open', (_: any, e: any) => {
    if (e.argv.includes('app-server')) return vu.quota ? { value: { token: 'jeton-quota' } } : { deny: 'pas de quota ici' }
    vu.codex++; vu.argv = e.argv; return { value: { token: 'jeton' } } })
  on('process.send', (_: any, e: any) => { if (!pourQuota(e)) vu.envoye = e.text; return { value: undefined } })
  on('classic.UserPromptSubmit', () => ({}))
  for (const nom of ['process.end', 'process.close']) on(nom, () => ({ value: undefined }))
  on('process.read', (_: any, e: any) => ({ value: { stream: 'stdout', text: pourQuota(e) ? vu.quota : sorties.shift() ??
    ligne({ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'Lu' } }) +
    ligne({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }) } }))
  const tour = async (origine: string, text: string, model: string, effort?: string): Promise<string> => {
    message = text
    modele = model
    const turnId = 'tour' + ++n
    await $.prompt.submit({ text, wait: false, origin: { kind: origine } })
    await $.turn.start({ text, turnId })
    const flux = $.turn.step({ turnId, index: 0, model, messageCount: 1, ...(effort ? { effort } : {}) })
    for (;;) {
      const r = await flux.next()
      if (r.done) return r.value.answer
    }
  }
  const option = (nom: string) => vu.argv[vu.argv.indexOf(nom) + 1]

  return { vu, tour, option, memoire, sorties }
}

test('Remote Control : le menu de Claude choisit ChatGPT et son effort', async ($, on) => {
  const { vu, tour, option, memoire } = simuler($, on)
  const reponse = await tour('bridge', 'Bonjour', 'claude-opus-4-8', 'high')

  expect(reponse.startsWith('**ChatGPT · ')).toBe(true)
  expect(reponse.includes('effort high**')).toBe(true)
  expect(reponse.endsWith('\n\nLu')).toBe(true)
  expect(vu.argv[0]).toBe('/home/test/.local/bin/codex')
  expect(option('--model')).toBe('gpt-6.3-astra')
  expect(vu.argv.includes('model_reasoning_effort="high"')).toBe(true)
  expect(vu.argv.includes('sandbox_mode="read-only"')).toBe(true)

  for (const effort of ['low', 'medium', 'xhigh', 'max']) {
    await tour('bridge', 'Encore ' + effort, 'claude-opus-4-8[1m]', effort)
    expect(vu.argv.includes('model_reasoning_effort="' + effort + '"')).toBe(true)
  }
  await tour('bridge', 'Avec Sol', 'claude-opus-4-7', 'low')
  expect(option('--model')).toBe('gpt-6.2-sol')
  expect(vu.claude).toBe(0)
  expect(memoire['choix']).toBe(undefined)

  expect((await tour('bridge', '@status', 'claude-opus-4-8', 'max')).includes('gpt-6.3-astra · max')).toBe(true)
  expect((await tour('bridge', '@effort low', 'claude-opus-4-8', 'max')).includes('menu')).toBe(true)
  expect((await tour('bridge', '@claude', 'claude-opus-4-8', 'max')).includes('menu')).toBe(true)
  expect((await tour('bridge', '@debug', 'claude-opus-4-8', 'max')).includes('bridge (Remote Control)')).toBe(true)
  expect(vu.claude).toBe(0)

  expect(await tour('bridge', 'Retour', 'claude-opus-5-6', 'high')).toBe('Claude')
  expect(vu.claude).toBe(1)
})

test('hors Remote Control, Opus 4.8 reste Claude et le bandeau décide', async ($, on) => {
  const { vu, tour, option } = simuler($, on)

  for (const origine of ['composer', 'sdk', 'unclassified']) {
    expect(await tour(origine, 'Bonjour ' + origine, 'claude-opus-4-8', 'high')).toBe('Claude')
  }
  expect(vu.codex).toBe(0)

  // Le même écran après un passage par Remote Control.
  await tour('bridge', 'À distance', 'claude-opus-4-8', 'high')
  expect(vu.codex).toBe(1)
  expect(await tour('composer', 'Au clavier', 'claude-opus-4-8', 'high')).toBe('Claude')
  expect(vu.codex).toBe(1)

  // Un choix du bandeau tient, avec son propre effort et sans annonce.
  const ui = await $.ui.mount({
    plugin: 'codex', component: 'AbovePrompt', surface: 'desktop', requestId: 'codex',
    props: { hasSurvey: false, isCollapsed: false, isWorking: false, bodyColumns: 80 },
  } as never) as any
  await ui.select({ key: 'moteur', value: 'chatgpt' })
  await ui.select({ key: 'effort', value: 'low' })
  await ui.unmount()
  expect(await tour('composer', 'Avec le bandeau', 'claude-opus-4-8', 'max')).toBe('Lu')
  expect(option('--model')).toBe('gpt-6.3-astra')
  expect(vu.argv.includes('model_reasoning_effort="low"')).toBe(true)
})

test('une notification garde le moteur choisi à distance', async ($, on) => {
  const { vu, tour } = simuler($, on)

  await tour('bridge', 'Lance', 'claude-opus-4-8', 'high')
  await tour('task-notification', 'Tâche finie', 'claude-opus-4-8', 'high')
  expect(vu.codex).toBe(2)
  expect(vu.claude).toBe(0)
})

test('@raccourcis non rend Opus 4.8 à Claude, et le choix est gardé', async ($, on) => {
  const { vu, tour, memoire } = simuler($, on)

  expect((await tour('bridge', '@raccourcis non', 'claude-opus-4-8', 'high')).startsWith('Moteur actif : Claude.')).toBe(true)
  expect(memoire['raccourcis']).toBe(false)
  expect(await tour('bridge', 'Bonjour', 'claude-opus-4-8', 'high')).toBe('Claude')
  await tour('bridge', '@raccourcis oui', 'claude-opus-4-8', 'high')
  expect((await tour('bridge', 'Bonjour encore', 'claude-opus-4-8', 'high')).endsWith('Lu')).toBe(true)
  expect(vu.claude).toBe(1)
})

test('à distance, @astra tient jusqu’au prochain changement dans le menu', async ($, on) => {
  const { vu, tour } = simuler($, on)

  await tour('bridge', '@astra', 'claude-opus-5-6', 'high')
  expect(await tour('bridge', 'Bonjour', 'claude-opus-5-6', 'high')).toBe('Lu')
  expect(await tour('bridge', 'Et maintenant', 'claude-sonnet-5-6', 'high')).toBe('Claude')
  expect(vu.codex).toBe(1)
})

const PNG = { type: 'image', mediaType: 'image/png', id: 'media_1' }

/** Envoie une image comme le moteur : `copie` est le fichier enregistré par Claude Code, s'il existe. */
async function envoyerImage($: any, text: string, copie?: string, turnId?: string) {
  await $.prompt.submit({ text, wait: false, origin: { kind: 'bridge' }, attachments: [PNG], ...(turnId ? { turnId } : {}) })
  await $.classic.UserPromptSubmit({
    hook_event_name: 'UserPromptSubmit', prompt: text,
    attachments: [{ type: 'image', media_type: 'image/png', ...(copie ? { file_path: copie } : {}) }],
  })
}

async function etape($: any, turnId: string, index = 0) {
  const flux = $.turn.step({ turnId, index, model: 'claude-opus-4-8', messageCount: 1, effort: 'high' })
  for (;;) {
    const r = await flux.next()
    if (r.done) return r.value
  }
}

test("une notification n'efface pas l'image d'un message en attente", async ($, on) => {
  const { vu, option } = simuler($, on)

  await envoyerImage($, '', '/home/test/capture.png')
  await $.prompt.submit({ text: 'Tâche finie', wait: false, origin: { kind: 'task-notification' }, turnId: 'autre' } as never)
  await $.classic.UserPromptSubmit({ hook_event_name: 'UserPromptSubmit', prompt: 'Tâche finie' } as never)
  await $.turn.start({ text: '', turnId: 'image' })
  expect((await etape($, 'image')).answer.endsWith('Lu')).toBe(true)
  expect(option('--image')).toBe('/home/test/capture.png')
  expect(vu.envoye.includes('Analyse les images jointes')).toBe(true)
})

test("une image illisible est signalée au lieu d'être ignorée", async ($, on) => {
  const { vu, tour } = simuler($, on)

  await envoyerImage($, 'Que vois-tu ?')
  await $.turn.start({ text: 'Que vois-tu ?', turnId: 'image' })
  const { answer } = await etape($, 'image')

  expect(answer.includes('image illisible')).toBe(true)
  expect(answer.includes('la demande est vide')).toBe(false)
  expect(vu.codex).toBe(0)
  expect((await tour('bridge', '@debug', 'claude-opus-4-8', 'high')).includes('Dernières images reçues : illisible')).toBe(true)
})

test('un message envoyé pendant le travail de Codex lui est transmis une seule fois', async ($, on) => {
  const { vu, sorties, option } = simuler($, on)
  const action = { id: 'c1', type: 'command_execution', command: 'ls' }
  const livrer = (text: string) => $.session.append({
    door: 'delivery', uuid: 'u-' + text, origin: { kind: 'unclassified' },
    message: { type: 'attachment', name: 'queued_command', role: 'user', content: [{ type: 'text', text: 'Nouveau message :\n' + text }] },
  } as never)

  sorties.push(ligne({ type: 'item.started', item: action }) + ligne({ type: 'item.completed', item: { ...action, status: 'completed' } }))
  await $.prompt.submit({ text: 'Premier', wait: false, origin: { kind: 'bridge' } } as never)
  await $.turn.start({ text: 'Premier', turnId: 't' })
  expect((await etape($, 't')).stopReason).toBe('tool_use')

  await $.prompt.submit({ text: 'Ajoute "ceci"', wait: false, origin: { kind: 'bridge' }, turnId: 't' } as never)
  await livrer('Ajoute "ceci"')
  await envoyerImage($, '', '/home/test/ajout.png', 't')
  await livrer('')
  // Celui-ci attend le tour suivant : il ne doit pas partir maintenant.
  await $.prompt.submit({ text: 'Plus tard', wait: true, origin: { kind: 'bridge' }, turnId: 't' } as never)

  expect((await etape($, 't', 1)).stopReason).toBe('end_turn')
  expect(vu.codex).toBe(2)
  expect(vu.envoye.endsWith('Ajoute "ceci"')).toBe(true)
  expect(vu.envoye.includes('Plus tard')).toBe(false)
  expect(option('--image')).toBe('/home/test/ajout.png')
})

test("la consigne d'écriture fonctionne aussi sans bandeau", async () => {
  expect(consigne('session', 'x', false).includes('@ecriture')).toBe(true)
  expect(consigne('session', 'x', false).includes('au-dessus')).toBe(false)
})

const reponseQuota = (semaine: number) =>
  ligne({ id: 1, result: {} }) +
  ligne({ id: 2, result: { rateLimits: {
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_798_537_290 },
    secondary: { usedPercent: semaine, windowDurationMins: 10_080, resetsAt: 1_799_106_090 },
  } } })

test('le quota est lu dans la réponse de Codex', async () => {
  expect(lireQuota(ligne({ id: 1, result: {} }))).toBe(undefined)
  expect(lireQuota(ligne({ id: 2, error: { message: 'non connecté' } }))).toEqual([])
  const quota = lireQuota(reponseQuota(98)) ?? []
  const texte = decrireQuota(quota, 1_798_530_000_000)

  expect(texte.startsWith('5 h 12 % (retour dans 2 h 02, ')).toBe(true)
  expect(/ · semaine 98 % \(retour dans 6 j 16 h, le \d\d\/01 à \d+ h \d\d\)$/.test(texte)).toBe(true)
})

test('le temps restant est lisible', async () => {
  expect(dureeLisible(45 * 60_000)).toBe('45 min')
  expect(dureeLisible(96 * 60_000)).toBe('1 h 36')
  expect(dureeLisible(24 * 3_600_000)).toBe('1 j 0 h')
  expect(dureeLisible(-1)).toBe('1 min')
})

test('@status donne le quota, et une réponse avertit près de la limite', async ($, on) => {
  const { vu, tour } = simuler($, on)

  expect((await tour('bridge', '@status', 'claude-opus-4-8', 'high')).endsWith('Quota ChatGPT : indisponible.')).toBe(true)
  vu.quota = reponseQuota(40)
  expect((await tour('bridge', '@status', 'claude-opus-4-8', 'high')).includes('semaine 40 %')).toBe(true)
  expect((await tour('bridge', 'Bonjour', 'claude-opus-4-8', 'high')).includes('presque épuisé')).toBe(false)
  vu.quota = reponseQuota(95)
  await tour('bridge', '@status', 'claude-opus-4-8', 'high')
  const reponse = await tour('bridge', 'Encore', 'claude-opus-4-8', 'high')

  expect(reponse.includes('Lu\n\n⚠️ Quota ChatGPT presque épuisé : semaine 95 %')).toBe(true)
  expect(reponse.includes('5 h 12 %')).toBe(false)
})

test('les droits de Codex suivent le mode de Claude, sauf choix explicite', async ($, on) => {
  const { vu, tour } = simuler($, on)
  const bac = async (mode: string, text = 'Bonjour ' + mode) => {
    await $.classic.UserPromptSubmit({ hook_event_name: 'UserPromptSubmit', prompt: text, permission_mode: mode } as never)
    await tour('bridge', text, 'claude-opus-4-8', 'high')
    return vu.argv.find(arg => arg.startsWith('sandbox_mode='))
  }
  const ECRITURE = 'sandbox_mode="workspace-write"'
  const LECTURE = 'sandbox_mode="read-only"'

  for (const mode of ['auto', 'acceptEdits', 'bypassPermissions']) expect(await bac(mode)).toBe(ECRITURE)
  for (const mode of ['default', 'plan', 'dontAsk']) expect(await bac(mode)).toBe(LECTURE)

  await tour('bridge', '@lecture', 'claude-opus-4-8', 'high')
  expect(await bac('auto')).toBe(LECTURE)
  // Un @lecture survit à un passage par Claude.
  await tour('bridge', 'Retour', 'claude-opus-5-6', 'high')
  expect(await bac('auto')).toBe(LECTURE)

  await bac('default')
  await tour('bridge', '@ecriture', 'claude-opus-4-8', 'high')
  expect(await bac('default')).toBe(ECRITURE)
  expect(await bac('plan')).toBe(LECTURE)
})

test('Codex lit CLAUDE.md à défaut de AGENTS.md', async () => {
  for (const fil of [undefined, 'fil']) {
    const args = argumentsCodex('codex', ACCES.relecteur, lireDemande('test'), fil)
    const position = args.indexOf('project_doc_fallback_filenames=["CLAUDE.md"]')
    expect(position > 0 && args[position - 1] === '-c').toBe(true)
  }
})
