export type Choix = {
  moteur: 'claude' | 'chatgpt'
  modele: string
  effort: string
  /** null : suit le mode de permission de Claude. */
  ecriture: boolean | null
  natif?: boolean
  /** Choisi dans le menu de modèles d'un client Remote Control. */
  relais?: boolean
}

export type Modele = { id: string; nom: string }

declare module 'claude-code' {
  interface PluginState {
    codex: { choix: Choix; modeles: Modele[] }
  }
}
