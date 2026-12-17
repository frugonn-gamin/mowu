// The side panel's other screens: history, saved tasks, memory, files,
// logins (vault), connectors, Mowu's help and the about page.

import { h, when, short } from './ui.js';
import { icon } from './icons.js';
import { mowu, mowuHead, setPose, TIPS } from './mowu.js';
import {
  dbAll, dbDelete, memoryList, memoryAdd, memoryDelete, tasksList, taskSave, taskDelete,
  fileList, fileDelete, humanSize,
} from './store.js';
import {
  vaultState, vaultCreate, vaultUnlock, vaultLock, vaultReset, vaultAccounts, vaultAccount, vaultSave, vaultDelete, onVaultChange,
} from './vault.js';
import { renderConnectorsView } from './connectors-view.js';

let current = null; // { name, el, app }

export function renderPane(name, el, app) {
  current = { name, el, app };
  el.replaceChildren();
  el.className = 'pane';
  el.scrollTop = 0;
  const render = { history, tasks, memory, files, vault, connectors, help, about }[name];
  if (render) render(el, app);
}

function refresh() {
  if (current && !current.el.hidden) renderPane(current.name, current.el, current.app);
}

onVaultChange(() => {
  if (current && current.name === 'vault') refresh();
});

// ---------------------------------------------------------------- building blocks

const head = (name, text, sub) => h('div', { class: 'pane-head' }, h('h2', {}, icon(name, 20), text), sub ? h('p', { class: 'muted' }, sub) : null);

// Nothing to show: Mowu says so (surprised when a search finds nothing).
const empty = (name, text) => h('div', { class: 'empty-state' }, mowuHead(46, { pose: name === 'search' ? 'ho' : 'n' }), h('p', {}, text));

const btn = (label, onclick, { cls = '', ic, title, type = 'button' } = {}) =>
  h('button', { type, class: `btn sm ${cls}`, onclick, title }, ic ? icon(ic, 15) : null, label);

const iconBtn = (name, label, onclick, cls = '') =>
  h('button', { type: 'button', class: `icon-btn ${cls}`, 'aria-label': label, title: label, onclick }, icon(name, 17));

// A delete button that asks for a second click.
function confirmIconBtn(label, onConfirm) {
  const b = iconBtn('trash', label, null, 'danger');
  let timer = null;
  b.addEventListener('click', async () => {
    if (b.classList.contains('armed')) {
      clearTimeout(timer);
      return onConfirm();
    }
    b.classList.add('armed');
    b.replaceChildren(icon('trash', 15), 'Confirmer');
    timer = setTimeout(() => {
      b.classList.remove('armed');
      b.replaceChildren(icon('trash', 17));
    }, 3000);
  });
  return b;
}

function confirmLink(label, onConfirm) {
  const b = h('button', { type: 'button', class: 'link danger' }, label);
  b.addEventListener('click', () => {
    if (b.dataset.armed) return onConfirm();
    b.dataset.armed = '1';
    b.textContent = 'Cliquez encore pour confirmer';
    setTimeout(() => {
      delete b.dataset.armed;
      b.textContent = label;
    }, 3000);
  });
  return b;
}

function item({ tile, tileCls = '', title, live, wrap, meta, sub, onOpen, actions = [] }) {
  return h('div', { class: 'item' },
    h('span', { class: `tile ${tileCls}` }, icon(tile, 18)),
    h('div', { class: `item-main ${onOpen ? 'click' : ''}`, onclick: onOpen, title: onOpen ? 'Rouvrir et continuer' : null },
      h('div', { class: 'item-title' }, live ? h('span', { class: 'dot-live', title: 'En cours' }) : null,
        h('span', { style: wrap ? 'white-space:normal' : null }, title)),
      meta ? h('div', { class: 'item-meta' }, meta) : null,
      sub ? h('div', { class: 'item-sub' }, sub) : null),
    h('div', { class: 'item-actions' }, ...actions));
}

function field(label, input, hint) {
  return h('label', {}, label, input, hint ? h('span', { class: 'field-hint' }, hint) : null);
}

function pwField(placeholder, autocomplete = 'new-password') {
  const input = h('input', { type: 'password', placeholder, autocomplete, spellcheck: false });
  const toggle = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Afficher le mot de passe', title: 'Afficher' }, icon('eye', 16));
  toggle.addEventListener('click', () => {
    const visible = input.type === 'text';
    input.type = visible ? 'password' : 'text';
    toggle.setAttribute('aria-label', visible ? 'Afficher le mot de passe' : 'Masquer le mot de passe');
    toggle.title = visible ? 'Afficher' : 'Masquer';
  });
  return { input, wrap: h('div', { class: 'pw-wrap' }, input, toggle) };
}

// ---------------------------------------------------------------- history

function toMarkdown(s) {
  const lines = [`# ${s.title}`, '', `_${new Date(s.created).toLocaleString('fr-FR')}_`, ''];
  for (const e of s.log || []) {
    if (e.k === 'user') lines.push(`**Vous :** ${e.text}${e.files && e.files.length ? ` (fichiers : ${e.files.join(', ')})` : ''}`, '');
    else if (e.k === 'assistant') lines.push(`**Mowu :** ${e.text}`, '');
    else if (e.k === 'tool') lines.push(`> ${e.state === 'err' ? '✗' : '✓'} ${e.name} ${short(JSON.stringify(e.args || {}), 120)}`, '');
    else if (e.k === 'card') lines.push(`> ${e.q} → ${e.answer || 'sans réponse'}`, '');
    else if (e.k === 'notice' || e.k === 'error') lines.push(`> ${e.text}`, '');
  }
  return lines.join('\n');
}

function exportMarkdown(s) {
  const a = h('a', { href: URL.createObjectURL(new Blob([toMarkdown(s)], { type: 'text/markdown' })), download: `${s.title.replace(/[\\/:*?"<>|]+/g, '_')}.md` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function history(el, app) {
  el.append(head('history', 'Historique', 'Vos conversations, enregistrées dans ce navigateur. Rouvrez-en une pour la continuer : Mowu reprend avec tout son contexte.'));
  const search = h('input', { type: 'search', placeholder: 'Rechercher une conversation…', 'aria-label': 'Rechercher une conversation' });
  const list = h('div', { class: 'list' });
  el.append(h('div', { class: 'search-box' }, icon('search', 16), search), list);
  const all = (await dbAll('sessions').catch(() => [])).sort((a, b) => b.updated - a.updated);
  const draw = () => {
    const q = search.value.trim().toLowerCase();
    const found = all.filter((s) => !q || s.title.toLowerCase().includes(q) || (s.log || []).some((e) => e.text && e.text.toLowerCase().includes(q)));
    list.replaceChildren(...(found.length ? found.map((s) => {
      const first = (s.log || []).find((e) => e.k === 'user');
      const n = (s.log || []).filter((e) => e.k === 'user' || e.k === 'assistant').length;
      return item({
        tile: 'chat', title: s.title, live: app.isRunning(s.id),
        meta: `${when(s.updated)} · ${n} message${n > 1 ? 's' : ''}`,
        sub: first && first.text !== s.title ? short(first.text, 110) : null,
        onOpen: () => app.openSession(s.id),
        actions: [
          btn('Reprendre', () => app.openSession(s.id), { cls: 'primary' }),
          iconBtn('download', 'Exporter en Markdown', () => exportMarkdown(s)),
          confirmIconBtn('Supprimer la conversation', async () => {
            await dbDelete('sessions', s.id);
            await app.forget(s.id);
            all.splice(all.indexOf(s), 1);
            draw();
          }),
        ],
      });
    }) : [empty(q ? 'search' : 'history', q ? 'Aucune conversation ne correspond.' : 'Aucune conversation pour le moment. Elles apparaîtront ici dès votre première tâche.')]));
  };
  search.addEventListener('input', draw);
  draw();
}

// ---------------------------------------------------------------- saved tasks

function taskForm(t, onDone) {
  const name = h('input', { value: t ? t.name : '', placeholder: 'ex. « Relevé de compte mensuel »' });
  const prompt = h('textarea', { rows: 5, placeholder: "Ce que Mowu doit faire : sites, étapes, ce qu'il doit vous demander…" });
  prompt.value = t ? t.prompt : '';
  const form = h('form', { class: 'card-form' },
    h('h3', {}, t ? 'Modifier la tâche' : 'Nouvelle tâche'),
    field('Nom', name), field('Consigne', prompt),
    h('div', { class: 'actions-row' },
      t ? btn('Annuler', onDone) : null,
      btn(t ? 'Enregistrer' : 'Ajouter la tâche', null, { cls: 'primary', type: 'submit' })));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!name.value.trim() || !prompt.value.trim()) return;
    await taskSave({ id: t && t.id, name: name.value, prompt: prompt.value });
    onDone();
  });
  return form;
}

async function tasks(el, app) {
  el.append(head('star', 'Tâches enregistrées', 'Des consignes à relancer en un clic, chacune dans une nouvelle tâche. Mowu peut aussi en enregistrer pour vous : « mémorise cette tâche ».'));
  const list = h('div', { class: 'list' });
  for (const t of await tasksList()) {
    const row = item({
      tile: 'star', tileCls: 'warn', title: t.name, sub: short(t.prompt, 160),
      actions: [
        btn('Lancer', () => app.runSavedTask(t), { cls: 'primary', ic: 'play' }),
        iconBtn('pencil', 'Modifier la tâche', () => row.replaceWith(taskForm(t, refresh))),
        confirmIconBtn('Supprimer la tâche', async () => { await taskDelete(t.id); refresh(); }),
      ],
    });
    list.append(row);
  }
  if (!list.children.length) list.append(empty('star', "Aucune tâche enregistrée. Ajoutez-en une ci-dessous, ou demandez à Mowu de mémoriser ce qu'il vient de faire."));
  el.append(list, h('div', { class: 'gap' }), taskForm(null, refresh));
}

// ---------------------------------------------------------------- memory

async function memory(el) {
  el.append(head('memory', 'Mémoire', "Ce que Mowu retient d'une tâche à l'autre : vos préférences, des informations utiles. Pas de mots de passe ici : ils vont dans Identifiants."));
  const input = h('input', { placeholder: 'Ajouter, ex. « Livrer au 12 rue des Lilas »', 'aria-label': 'Nouveau souvenir' });
  const form = h('form', { class: 'add-bar' }, input, btn('Ajouter', null, { cls: 'primary', ic: 'plus', type: 'submit' }));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!input.value.trim()) return;
    await memoryAdd(input.value, 'ajouté à la main');
    refresh();
  });
  const list = h('div', { class: 'list' });
  for (const m of (await memoryList()).slice().reverse()) {
    list.append(item({
      tile: 'memory', title: m.text, wrap: true, meta: `${when(m.created)}${m.source ? ` · ${short(m.source, 40)}` : ''}`,
      actions: [iconBtn('trash', 'Oublier', async () => { await memoryDelete(m.id); refresh(); }, 'danger')],
    }));
  }
  if (!list.children.length) list.append(empty('memory', 'Rien en mémoire pour le moment.'));
  el.append(form, list);
}

// ---------------------------------------------------------------- files

async function files(el, app) {
  el.append(head('folder', 'Fichiers', "Les documents que Mowu peut lire et déposer dans les pages : ceux que vous ajoutez, ceux qu'il télécharge, ceux qu'il crée."));
  const pick = h('input', { type: 'file', multiple: true, hidden: true });
  pick.addEventListener('change', async () => {
    await app.addFilesFromComputer([...pick.files]);
    refresh();
  });
  el.append(pick, h('div', { class: 'toolbar' },
    btn("Ajouter depuis l'ordinateur", () => pick.click(), { cls: 'primary', ic: 'upload' }),
    h('span', { class: 'muted' }, 'ou glissez-les sur le panneau')));
  const list = h('div', { class: 'list' });
  el.append(list);
  for (const f of await fileList()) {
    const row = item({
      tile: 'file', title: f.name,
      meta: `${humanSize(f.size)} · ${f.source || ''} · ${when(f.created)}`,
      sub: f.path || null,
      actions: [
        btn('Joindre', () => app.attach(f), { ic: 'paperclip', title: 'Joindre au prochain message' }),
        f.data ? iconBtn('external', 'Ouvrir dans un onglet', () => chrome.tabs.create({ url: URL.createObjectURL(f.data) })) : null,
        f.data ? iconBtn('download', 'Enregistrer dans Téléchargements/Mowu', async () => {
          const r = await app.saveToDisk(f);
          const main = row.querySelector('.item-main');
          const line = main.querySelector('.item-sub') || main.appendChild(h('div', { class: 'item-sub' }));
          line.textContent = r.ok ? `Enregistré : ${r.path}` : `Échec : ${r.error}`;
        }) : null,
        confirmIconBtn('Supprimer le fichier', async () => { await fileDelete(f.id); refresh(); }),
      ],
    });
    list.append(row);
  }
  if (!list.children.length) list.append(empty('folder', 'Aucun fichier. Ajoutez-en un, ou demandez à Mowu de télécharger ou de créer un document.'));
}

// ---------------------------------------------------------------- vault

async function vault(el) {
  el.append(head('key', 'Identifiants', "Vos comptes, chiffrés par un mot de passe maître. Mowu tape lui-même l'identifiant et le mot de passe, seulement sur le site du compte : le modèle ne les voit jamais."));
  const state = await vaultState();
  const err = h('p', { class: 'err', role: 'alert' });

  if (state === 'none') {
    const a = pwField('8 caractères minimum');
    const b = pwField('Le même, encore une fois');
    const form = h('form', { class: 'card-form' },
      h('div', { class: 'lock-head' }, icon('shield', 22), h('div', {}, h('h3', {}, 'Créer votre coffre'),
        h('p', { class: 'muted' }, 'Chiffrement AES-256, clé dérivée de votre mot de passe maître (PBKDF2).'))),
      field('Mot de passe maître', a.wrap), field('Confirmation', b.wrap),
      h('p', { class: 'muted' }, "Il n'est enregistré nulle part : si vous l'oubliez, le coffre ne pourra pas être ouvert (il faudra le réinitialiser)."),
      h('div', { class: 'actions-row' }, err, btn('Créer le coffre', null, { cls: 'primary', ic: 'lock', type: 'submit' })));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (a.input.value !== b.input.value) return (err.textContent = 'Les deux mots de passe sont différents.');
      try {
        await vaultCreate(a.input.value);
      } catch (x) {
        err.textContent = x.message;
      }
      a.input.value = b.input.value = '';
    });
    el.append(form);
    return;
  }

  if (state === 'locked') {
    const p = pwField('Mot de passe maître', 'current-password');
    const form = h('form', { class: 'card-form' },
      h('div', { class: 'lock-head' }, icon('lock', 22), h('div', {}, h('h3', {}, 'Coffre verrouillé'),
        h('p', { class: 'muted' }, 'Entrez votre mot de passe maître pour voir et modifier vos comptes.'))),
      field('Mot de passe maître', p.wrap),
      h('div', { class: 'actions-row' }, err, btn('Déverrouiller', null, { cls: 'primary', ic: 'unlock', type: 'submit' })));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const b = form.querySelector('button[type=submit]');
      b.disabled = true;
      try {
        await vaultUnlock(p.input.value);
      } catch (x) {
        err.textContent = x.message;
      } finally {
        p.input.value = '';
        b.disabled = false;
      }
    });
    el.append(form, h('p', { class: 'muted note' }, 'Mot de passe oublié ? ',
      confirmLink('Réinitialiser le coffre (efface tous les comptes)', () => vaultReset())));
    setTimeout(() => p.input.focus(), 0);
    return;
  }

  // Open.
  el.append(h('div', { class: 'status-bar', role: 'status' }, icon('unlock', 16),
    h('span', {}, 'Déverrouillé · se reverrouille après 15 min sans usage'),
    btn('Verrouiller', () => vaultLock(), { ic: 'lock' })));
  const list = h('div', { class: 'list' });
  for (const a of vaultAccounts()) {
    const row = item({
      tile: 'key', title: a.label, meta: `${a.site} · ${a.username || '(sans identifiant)'}`,
      actions: [
        iconBtn('pencil', 'Modifier le compte', () => row.replaceWith(accountForm(vaultAccount(a.id)))),
        confirmIconBtn('Supprimer le compte', () => vaultDelete(a.id)),
      ],
    });
    list.append(row);
  }
  if (!list.children.length) list.append(empty('key', 'Aucun compte enregistré. Ajoutez-en un ci-dessous.'));
  el.append(list, h('div', { class: 'gap' }), accountForm(null));
}

function accountForm(acc) {
  const label = h('input', { value: acc ? acc.label : '', placeholder: 'ex. « Banque pro »' });
  const site = h('input', { value: acc ? acc.site : '', placeholder: 'ex. accounts.google.com', spellcheck: false });
  const user = h('input', { value: acc ? acc.username : '', placeholder: 'Identifiant ou e-mail', autocomplete: 'off', spellcheck: false });
  const pass = pwField(acc ? 'Laisser vide pour ne pas changer' : 'Mot de passe');
  const err = h('p', { class: 'err', role: 'alert' });
  const form = h('form', { class: 'card-form' },
    h('h3', {}, acc ? `Modifier « ${acc.label} »` : 'Ajouter un compte'),
    field('Nom', label), field('Site', site, 'Mowu ne remplit ce compte que sur ce site (et ses sous-domaines), en https.'),
    field('Identifiant', user), field('Mot de passe', pass.wrap),
    h('div', { class: 'actions-row' }, err, acc ? btn('Annuler', refresh) : null,
      btn(acc ? 'Enregistrer' : 'Ajouter', null, { cls: 'primary', type: 'submit' })));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await vaultSave({ id: acc && acc.id, label: label.value, site: site.value, username: user.value, password: pass.input.value || (acc ? acc.password : '') });
    } catch (x) {
      err.textContent = x.message;
    }
    pass.input.value = '';
  });
  return form;
}

// ---------------------------------------------------------------- connectors

function connectors(el) {
  el.append(head('plug', 'Connecteurs', "Des serveurs MCP distants dont les outils sont proposés à Mowu. Il demande votre accord avant d'utiliser un connecteur."));
  const box = h('div');
  el.append(box);
  renderConnectorsView(box);
}

// ---------------------------------------------------------------- help

function help(el) {
  const fig = mowu({ pose: 'hi', size: 92, label: 'Mowu, l’assistant de Gam’in' });
  el.append(
    h('div', { class: 'help-hero' },
      h('button', { type: 'button', class: 'hero-mowu', title: 'Coucou !', 'aria-label': 'Faire sauter Mowu', onclick: () => setPose(fig, 'ja') }, fig),
      h('div', { class: 'bubble', role: 'note' },
        h('b', {}, 'Lowa ! Moi, c’est Mowu.'),
        h('span', {}, 'Je fais dans Chrome les tâches que vous me confiez, avec le modèle de votre choix. Voici comment on travaille ensemble.'))),
    h('div', { class: 'tips' }, ...TIPS.map(([ic, title, text]) =>
      h('div', { class: 'tip' }, icon(ic, 18), h('div', {}, h('h3', {}, title), h('p', {}, text))))),
    h('div', { class: 'section-title', style: 'margin: 16px 2px 8px' }, 'Ce que je ne fais pas sans vous'),
    h('div', { class: 'tips' },
      h('div', { class: 'tip' }, icon('alert', 18), h('div', {},
        h('h3', {}, 'Payer, envoyer, supprimer'),
        h('p', {}, 'Avant un paiement, un envoi ou une suppression, ma consigne est de vous dire ce que je vais faire et d’attendre votre accord. Je ne remplis jamais un champ de carte bancaire.')))),
    h('div', { class: 'section-title', style: 'margin: 16px 2px 8px' }, 'Raccourcis'),
    h('dl', { class: 'keys' },
      h('dt', {}, 'Entrée'), h('dd', {}, 'Envoyer le message'),
      h('dt', {}, 'Maj + Entrée'), h('dd', {}, 'Aller à la ligne'),
      h('dt', {}, 'Échap'), h('dd', {}, 'Arrêter la dictée'),
      h('dt', {}, 'Maj + Tab'), h('dd', {}, 'Changer de mode (Demander, Planifier, Auto)'),
      h('dt', {}, 'Arrêter Mowu'), h('dd', {}, 'Un raccourci à choisir dans chrome://extensions/shortcuts')),
    h('button', { type: 'button', class: 'row-btn about-link', onclick: () => renderPane('about', el, current.app) },
      icon('info', 18), h('span', { class: 'grow' }, h('b', {}, 'À propos de Mowu'), h('small', {}, 'Gam’in Tech, licence, vos données')), icon('chevronRight', 16)));
}

// ---------------------------------------------------------------- about

export const REPO_URL = 'https://github.com/frugonn-gamin/mowu';
const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener' }, text);

function about(el) {
  const v = chrome.runtime.getManifest().version;
  const fig = mowu({ pose: 'hi', size: 84, label: 'Mowu, l’assistant de Gam’in' });
  el.append(
    h('div', { class: 'about-hero' },
      h('button', { type: 'button', class: 'hero-mowu', title: 'Lowa !', 'aria-label': 'Faire sauter Mowu', onclick: () => setPose(fig, 'ja') }, fig),
      h('div', {},
        h('h2', {}, 'Mowu'),
        h('p', { class: 'muted' }, `Version ${v} · agent navigateur multi-modèles`),
        h('p', { class: 'muted' }, 'Libre et open source, sous licence MIT.'))),
    h('div', { class: 'section-title', style: 'margin: 16px 2px 8px' }, 'Créé par Gam’in Tech'),
    h('div', { class: 'tip about-card' }, icon('star', 18), h('div', {},
      h('h3', {}, 'Gam’in Tech SAS'),
      h('p', {}, 'Une entreprise de l’économie sociale et solidaire (ESS), fondée fin 2024, basée à Paris et à Château-Thierry. Mowu est l’assistant de Gam’in, le compagnon de l’équipe : on l’a mis dans Chrome pour qu’il vous aide au quotidien.'),
      h('p', { class: 'links' }, link('https://gamin.kids', 'gamin.kids'), ' · ', link('mailto:contact@gamin.kids', 'contact@gamin.kids')))),
    h('div', { class: 'section-title', style: 'margin: 16px 2px 8px' }, 'Vos données'),
    h('div', { class: 'tips' },
      h('div', { class: 'tip' }, icon('lock', 18), h('div', {},
        h('h3', {}, 'Tout reste dans votre navigateur'),
        h('p', {}, 'Conversations, mémoire, habitudes, identifiants (chiffrés) et clés d’API sont gardés dans Chrome, sur cet ordinateur. Aucun compte Gam’in, aucune statistique d’usage.'))),
      h('div', { class: 'tip' }, icon('layers', 18), h('div', {},
        h('h3', {}, 'Ce qui sort de votre ordinateur'),
        h('p', {}, 'Vos demandes et ce que je lis des pages vont seulement au fournisseur de modèle que vous avez choisi (ou à votre modèle local), et aux connecteurs MCP que vous avez ajoutés.'))),
      h('div', { class: 'tip' }, icon('export', 18), h('div', {},
        h('h3', {}, 'Vos données vous suivent'),
        h('p', {}, 'Dans Réglages, « Vos données » exporte tout en JSON structuré ou en brief Markdown, pour un autre agent ou un autre LLM.')))),
    h('div', { class: 'section-title', style: 'margin: 16px 2px 8px' }, 'Open source'),
    h('div', { class: 'tip about-card' }, icon('code', 18), h('div', {},
      h('h3', {}, 'Code source et contributions'),
      h('p', {}, 'Le code de l’extension et du pont MCP (pour OpenCode et les autres clients MCP) est public. Signalez un problème ou proposez une amélioration sur GitHub.'),
      h('p', { class: 'links' }, link(REPO_URL, 'github.com/frugonn-gamin/mowu'), ' · ', link(`${REPO_URL}/blob/main/LICENSE`, 'Licence MIT')))),
    h('p', { class: 'muted about-foot' }, `© ${new Date().getFullYear()} Gam’in Tech SAS. Logiciel fourni « tel quel », sans garantie.`));
}
