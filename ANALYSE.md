# Ce que font Claude in Chrome et HoloTab, et ce que Mowu en a repris

Analyse de leur fonctionnement, faite à partir des extensions installées. Aucun code ni texte de consigne n'a été repris : seulement les idées de fonctionnement.

## Ce qu'ils ont en commun

| Fonction | Claude in Chrome | HoloTab | Mowu |
|---|---|---|---|
| Un groupe d'onglets par tâche, qui sert de contenant | oui (orange, titre ⌛ / 🔔 / ✅) | oui (orange au travail, gris au repos) | oui : un groupe par tâche, vert au travail, jaune en attente, gris au repos |
| Onglets de travail ouverts en arrière-plan dans ce groupe | oui | oui | oui |
| Les pop-ups rejoignent le groupe | oui | non vérifié | oui |
| Ne ferme que ses propres onglets | oui | oui | oui (`tab_close opened: true`) |
| Cadre lumineux + faux curseur + bouton Stop dans la page | oui (orange) | oui | oui (bleu-violet, la couleur de Mowu) |
| Cadre masqué pendant les captures | oui | oui | oui |
| Questions à boutons (choix multiple, « Autre », « Passer ») | via claude.ai | oui | oui (`ask_user`) |
| Messages tapés pendant le travail transmis à l'agent | oui | oui | oui |
| Remplissage de formulaire typé (cases, radios, dates, listes) | oui | oui | oui (`fill_form`) |
| Permission avant d'agir, par site (une fois / toujours / refuser) | oui | mode supervisé | oui (mode Demander) |
| Saisie sécurisée des mots de passe, jamais vue par le modèle | oui | — | oui (`fill_secret`) |
| Boîtes de dialogue de la page gérées | oui | oui | oui (acceptées et signalées) |
| Survol, glisser-déposer | oui | oui | oui (`hover`, `drag`) |
| Raccourci clavier pour arrêter | oui | — | oui (à définir dans `chrome://extensions/shortcuts`) |

## Ce qu'ils ont et que Mowu n'a pas encore

- **Pause quand l'agent change de site** (le plan à approuver existe : mode Planifier).
- **Pause / Reprendre** (HoloTab), en plus d'Arrêter.
- **Lecture de la console et du réseau** de la page (utile pour déboguer un site).
- **Notification système et son** quand l'agent attend une réponse.
- **Enregistrement en GIF** d'une tâche, et apprentissage d'une procédure en la faisant une fois.
- **Tâches programmées** (tous les jours, toutes les semaines…).
- **Liste de sites bloqués** gérée par un administrateur.
- **Lecture de la page en différentiel** (HoloTab n'envoie que ce qui a changé, pour économiser des jetons).
