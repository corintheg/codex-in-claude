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