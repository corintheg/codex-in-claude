export type Choix = {
  moteur: 'claude' | 'chatgpt'
  modele: string
  effort: string
  ecriture: boolean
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
