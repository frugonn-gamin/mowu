# Mowu : un assistant qui pilote Chrome, avec le modèle de votre choix

Mowu est une extension Chrome libre (licence MIT) créée par [Gam’in Tech](https://gamin.kids). Mowu, l’assistant de Gam’in et le compagnon de l’équipe, vit dans le panneau latéral : vous lui confiez une tâche, il la fait dans vos onglets, avec le modèle que vous choisissez (Claude, GPT, Gemini, Mistral, Groq, DeepSeek, Grok, OpenRouter, ou un modèle local avec Ollama, LM Studio, vLLM…).

Un petit serveur MCP donne aussi les outils navigateur de Mowu à OpenCode, ou à tout client MCP (Claude Code, Cursor…).

<p align="center">
  <img src="docs/captures/suggestions.png" width="230" alt="Mowu propose des tâches selon vos habitudes">
  <img src="docs/captures/reponse.png" width="230" alt="Une réponse, les actions repliées, copier et 👍 / 👎">
  <img src="docs/captures/plan.png" width="230" alt="Mode Planifier : le plan à approuver">
</p>

```
 Panneau latéral ──(n'importe quel modèle)──┐
                                            ├──▶ extension Chrome ──▶ vos onglets
 OpenCode ──MCP/stdio──▶ bridge/server.js ──┘   (ws://127.0.0.1:17345)
```

Mowu lit la page (un plan avec des références `r12`), clique, survole, glisse, tape, remplit des formulaires entiers, choisit dans les listes, fait défiler, prend des captures, navigue, télécharge et envoie des fichiers. Les clics et la frappe passent par le protocole de débogage de Chrome : ce sont de « vrais » événements, qui marchent sur les sites React, Vue, etc.

## Un assistant, pas seulement un outil

- **Mowu parle** : les réponses peuvent être lues à voix haute (toujours, jamais, ou seulement quand vous avez dicté), et chaque réponse a un bouton pour l’écouter.
- **Dictée vocale** : le bouton micro dicte votre demande (reconnaissance sur l’appareil quand Chrome le permet). Le micro s’autorise une fois, dans un onglet que Mowu ouvre pour ça.
- **Suggestions selon vos habitudes** : Mowu retient vos demandes (site, jour, moment) et vous propose les tâches que vous faites souvent, sur l’écran « Nouvelle tâche ». Désactivable, effaçable.
- **Il apprend de vos retours** : 👍 / 👎 sous chaque réponse, avec la raison (trop long, pas ce que je voulais, résultat faux…). Ces retours deviennent des consignes pour les tâches suivantes.
- **Mémoire partagée** entre les conversations : ce que vous lui demandez de retenir, vos préférences.
- **Copier** une réponse en un clic.

## Trois modes, Auto par défaut

| Mode | Ce que fait Mowu |
|---|---|
| **Auto** (défaut) | agit seul ; demande votre accord avant un paiement, un envoi ou une suppression |
| **Planifier** | propose d’abord un plan (étapes et sites) ; rien ne se passe avant votre accord, que vous pouvez aussi amender |
| **Demander** | demande la permission avant sa première action sur chaque site (une fois, toujours, ou refuser) |

`Maj + Tab` dans la zone de saisie change de mode.

## Modèle adaptatif et sous-agents

- **Modèle adaptatif** : chaque demande part sur le modèle qui lui convient. *Rapide* pour une demande simple (résumer, traduire, ouvrir un site), *Équilibré* pour le reste, *Puissant* pour une tâche en plusieurs étapes, longue ou avec des fichiers. Le modèle choisi est affiché sous votre message. Avec Anthropic, les suggestions sont `claude-haiku-5-5` et `claude-opus-5-5` ; ailleurs, vous choisissez les modèles Rapide et Puissant dans les réglages.
- **Sous-agents** : Mowu peut confier du travail de texte (résumer une longue page, extraire, comparer des offres, rédiger) à d’autres modèles, en parallèle, sans encombrer sa propre conversation.

## Pendant une tâche

- **Un contenant par tâche** : chaque onglet peut avoir sa propre conversation et son propre groupe d’onglets. La page de départ et les pages de travail y sont rangées, les pop-ups aussi. Bleu pendant le travail (la couleur de Mowu), jaune quand Mowu attend votre réponse, gris au repos.
- **Cadre bleu-violet**, la couleur de Mowu : l’onglet où Mowu agit est encadré, avec son curseur et un bandeau « Mowu travaille dans cet onglet » muni d’un bouton **Arrêter**. Un raccourci pour arrêter se règle dans `chrome://extensions/shortcuts`.
- **Le détail est replié** : les actions de Mowu tiennent sur une ligne (« 5 actions · voir le détail ») sous chaque réponse ; dépliez-la pour tout voir, ou affichez toujours le détail dans les réglages.
- **Questions à boutons**, avec « Autre réponse » et « Passer ». Un message tapé pendant le travail parvient à Mowu à l’étape suivante, sans l’arrêter.
- **Mots de passe** : Mowu ne les tape jamais. Il ouvre une saisie sécurisée, ou se connecte avec un compte de votre coffre ; ce que vous tapez va directement dans la page, sans passer par le modèle.
- **La réponse est montrée là où elle se trouve** : à la fin, Mowu affiche la page qui contient l’information la plus pertinente (après une recherche, le meilleur résultat, pas la liste), défile jusqu’au passage et le surligne. Il reste sur cette page, sans revenir à l’onglet de départ.
- **Il referme ce qu’il ouvre**, sauf la page de la réponse, et ne ferme pas vos onglets sans votre accord.

## Ce que Mowu garde pour vous

- **Historique** : les conversations se rouvrent et se poursuivent avec leur contexte.
- **Coffre d’identifiants chiffré** (PBKDF2-SHA256, 600 000 itérations, puis AES-256-GCM) sous un mot de passe maître.
- **Tâches enregistrées**, à relancer en un clic.
- **Fichiers** : joindre des documents depuis l’ordinateur, récupérer ceux que les sites téléchargent (dans `Téléchargements/Mowu/`), les envoyer dans un champ « Parcourir ».
- **Connecteurs MCP** distants (sans authentification, jeton, ou OAuth), dont les outils s’ajoutent à ceux de Mowu.

## Moins de jetons : compaction et cache

- À chaque nouveau message, les tours précédents perdent leurs anciennes captures et documents, et les longs résultats d’outils sont coupés. Le résultat est identique d’un appel à l’autre : le début de la conversation ne change pas, et le cache de prompt du fournisseur (Anthropic, OpenAI et la plupart des compatibles) continue de servir.
- Au-delà d’environ 30 000 jetons, les échanges les plus anciens sont remplacés par un résumé fait par le modèle. Le bouton **Compacter** du chat le fait à la demande ; son info-bulle donne les jetons utilisés et la part lue depuis le cache.

## Vos données, pour un autre agent

Dans Réglages, « Vos données » exporte tout ce que Mowu sait de vous :

- en **JSON structuré** (schéma `mowu.profile`, version 1) : préférences, mode, sites toujours autorisés, mémoire, tâches, habitudes, retours, connecteurs, conversations ;
- en **brief Markdown**, à donner tel quel comme contexte à un autre agent ou LLM.

Ne sont jamais exportés : les clés d’API, les jetons des connecteurs, le coffre d’identifiants. L’import fusionne un profil avec l’existant (sans doublons).

## Installation

### 1. L’extension

1. Ouvrez `chrome://extensions` et activez le **Mode développeur** (en haut à droite).
2. **Charger l’extension non empaquetée** → choisissez le dossier `extension/`.
3. Épinglez Mowu dans la barre d’outils et cliquez dessus : le panneau latéral s’ouvre.
4. Dans les réglages, choisissez un fournisseur, collez votre clé API, choisissez un modèle (bouton **Lister** pour voir ceux de votre compte), **Enregistrer**.

Marche aussi dans Brave, Edge, Arc et les autres navigateurs Chromium (version 116 ou plus).

### 2. Le pont pour OpenCode (facultatif)

```bash
cd bridge && npm install
```

Ajoutez le serveur MCP à votre configuration OpenCode (`~/.config/opencode/opencode.json`, ou `opencode.json` dans un projet ; modèle : [opencode.example.json](opencode.example.json)) :

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "pilote": {
      "type": "local",
      "command": ["node", "/CHEMIN/VERS/mowu/bridge/server.js"],
      "enabled": true
    }
  }
}
```

Le serveur garde son nom technique « pilote ». Relancez OpenCode : le point « OpenCode » du panneau passe au vert quand l’extension est reliée. Avec Claude Code :

```bash
claude mcp add pilote -- node /CHEMIN/VERS/mowu/bridge/server.js
```

Variables facultatives du pont : `PILOTE_PORT` (17345 par défaut, à changer aussi dans les réglages de l’extension), `PILOTE_EXTENSION_ID` (n’accepter que cette extension), `PILOTE_TIMEOUT_MS`.

## Fournisseurs

| Fournisseur | Format | Remarques |
|---|---|---|
| Anthropic (Claude) | API Messages | `claude-opus-5-5` par défaut ; cache de prompt activé |
| OpenAI, OpenRouter, Gemini, Mistral, Groq, DeepSeek, xAI | compatible OpenAI | l’URL est préremplie |
| Ollama | compatible OpenAI | lancez Ollama avec `OLLAMA_ORIGINS="chrome-extension://*"` ; choisissez un modèle qui sait appeler des outils |
| LM Studio | compatible OpenAI | activez CORS dans le serveur local |
| Autre | compatible OpenAI | toute URL qui sert `/chat/completions` avec les outils (vLLM, LiteLLM, une passerelle d’entreprise…) |

Cochez « vision » seulement si le modèle accepte les images : sinon les captures sont remplacées par une note.

## Outils

- **Onglets et groupes** : `tabs_list`, `tab_open`, `tab_focus`, `tab_close`, `group_tabs`, `group_update`, `ungroup_tabs`.
- **Page** : `navigate`, `read_page`, `get_page_text`, `find`, `click`, `hover`, `drag`, `type`, `press_key`, `scroll`, `select_option`, `fill_form`, `screenshot`, `wait`, `show_answer` (montrer la réponse dans sa page, surlignée), `download_file`, `upload_file`, `run_js` (désactivé par défaut).
- **Panneau seulement** : `ask_user`, `fill_secret`, `login_accounts`, `login`, `memory_save`, `memory_forget`, `remember_task`, `list_files`, `read_file`, `create_file`, `save_file`, `delegate` (sous-agents), `propose_plan` (mode Planifier).

Les outils navigateur sont définis dans [extension/tool-defs.json](extension/tool-defs.json), partagés par le panneau et le pont.

## Sécurité et vie privée

- Tout reste dans Chrome, sur votre ordinateur : conversations, mémoire, habitudes, coffre (chiffré), clés d’API (dans `chrome.storage.local`, non chiffrées, comme dans la plupart des extensions de ce type). Aucun compte, aucune statistique d’usage.
- Vos demandes et ce que Mowu lit des pages vont seulement au fournisseur de modèle choisi et aux connecteurs que vous avez ajoutés.
- Le contenu des pages est traité comme des données, pas comme des consignes. Les accords demandés avant un paiement, un envoi ou une suppression sont une consigne donnée au modèle ; la permission par site (mode Demander) et le plan (mode Planifier) sont, eux, appliqués par l’extension.
- Le pont n’écoute que sur 127.0.0.1 et refuse toute connexion venant d’une page web.
- Chrome affiche son bandeau « Mowu a commencé à déboguer ce navigateur » pendant les actions ; il se retire 2 minutes après la dernière.

## Tests

```bash
cd bridge
npm test                                                     # le pont et le client MCP, sans Chrome
CHROME_PATH=/chemin/vers/chrome npm run test:e2e             # tout, dans un Chrome jetable
```

Le test de bout en bout lance un Chrome avec un profil temporaire et une copie de l’extension réglée sur un port au hasard (votre vrai Mowu n’est jamais touché), pilote des pages de test par MCP, puis fait tourner la boucle du panneau contre un faux modèle. Il faut Chrome for Testing ou Chromium (`npx @puppeteer/browsers install chrome@stable`).

## Limites connues

- Le contenu des iframes n’est pas lu ; passez par `screenshot` + `click(x, y)`.
- Les réponses ne s’affichent pas en continu (pas de streaming).
- Les pages `chrome://` et le Chrome Web Store sont inaccessibles aux extensions.

## Structure

```
extension/
  manifest.json
  tool-defs.json          outils navigateur (panneau + pont)
  background.js           service worker : messages, pont
  lib/                    exécution des outils, cadre lumineux, lecture de la page, client du pont
  sidepanel/
    app.js                interface du panneau
    agent.js              boucle de l’agent, consignes, sous-agents
    providers.js          fournisseurs, modèle adaptatif
    compact.js            compaction et estimation des jetons
    assistant.js          habitudes, suggestions, voix, retours 👍/👎
    profile.js            export / import du profil (JSON, Markdown)
    dictation.js, mic.*   dictée vocale
    mowu.js               le personnage de Mowu (SVG et poses)
    views.js              historique, tâches, mémoire, fichiers, coffre, aide, à propos
    vault.js, store.js, mcp-client.js, panel-tools.js…
bridge/
  server.js               serveur MCP stdio + WebSocket (dépendance : ws)
  test/                   tests
```

## Licence

[MIT](LICENSE) © 2026 Gam’in Tech SAS. Mowu est l’assistant de Gam’in, le compagnon de l’équipe.
