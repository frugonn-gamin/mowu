// The « Connecteurs » screen of the side panel: the user's MCP servers, their
// state, and a form to add one. After any change it dispatches a bubbling
// `connectors-changed` event on the container, so the panel can reload the
// agent's tool list.

import { listConnectors, saveConnectors, testConnector, authorize, forgetTokens, hasTokens } from './mcp-client.js';

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k in e) e[k] = v;
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) e.append(c instanceof Node ? c : String(c));
  return e;
}

const AUTH_LABELS = { none: 'sans authentification', bearer: 'jeton', oauth: 'OAuth' };

function okUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return "Adresse invalide : donnez l'URL complète du serveur MCP (https://…).";
  }
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return null;
  return 'Utilisez une adresse https:// (http:// seulement pour localhost ou 127.0.0.1).';
}

export function renderConnectorsView(container) {
  container.replaceChildren();
  container.classList.add('connectors-view');
  let generation = 0;

  const list = el('div', { class: 'conn-list' });
  const msg = el('p', { class: 'conn-msg', role: 'status' });
  const say = (text, kind = '') => {
    msg.textContent = text;
    msg.className = 'conn-msg' + (kind ? ' ' + kind : '');
  };
  const changed = () => container.dispatchEvent(new CustomEvent('connectors-changed', { bubbles: true }));

  async function update(id, fn) {
    const all = await listConnectors();
    const i = all.findIndex((c) => c.id === id);
    if (i < 0) return;
    const next = fn({ ...all[i] });
    if (next) all[i] = next;
    else all.splice(i, 1);
    await saveConnectors(all);
    changed();
    refresh();
  }

  function setStatus(node, text, kind) {
    node.textContent = text;
    node.className = 'conn-status' + (kind ? ' ' + kind : '');
  }

  async function check(c, status, gen) {
    setStatus(status, 'Vérification…', 'muted');
    const r = await testConnector(c);
    if (gen !== generation) return;
    if (r.ok) {
      setStatus(status, `✓ connecté — ${r.toolCount} outil${r.toolCount > 1 ? 's' : ''}${r.serverName ? ` (${r.serverName})` : ''}`, 'ok');
    } else if (r.needsAuth) {
      setStatus(status, 'Connexion requise', 'warn');
      status.title = r.error || '';
    } else {
      setStatus(status, `Erreur : ${r.error}`, 'err');
    }
  }

  async function card(c, gen) {
    const status = el('span', { class: 'conn-status' });
    const actions = el('div', { class: 'conn-actions' });

    const toggle = el('input', {
      type: 'checkbox',
      checked: c.enabled !== false,
      onchange: (e) => update(c.id, (x) => ({ ...x, enabled: e.target.checked })),
    });
    actions.append(el('label', { class: 'check' }, toggle, 'Activé'));

    if (c.auth === 'oauth') {
      const signedIn = await hasTokens(c.id);
      const login = el('button', {
        type: 'button',
        class: signedIn ? '' : 'primary',
        onclick: async () => {
          login.disabled = true;
          say(`Ouverture de la page de connexion de ${c.name}…`);
          try {
            await authorize(c.id);
            say(`Connecté à ${c.name}.`, 'ok');
            changed();
          } catch (e) {
            say(e.message, 'err');
          }
          refresh();
        },
      }, signedIn ? 'Se reconnecter' : 'Se connecter');
      actions.append(login);
      if (signedIn) {
        actions.append(el('button', {
          type: 'button',
          onclick: async () => {
            await forgetTokens(c.id);
            say(`Déconnecté de ${c.name}.`);
            changed();
            refresh();
          },
        }, 'Se déconnecter'));
      }
    }

    actions.append(el('button', { type: 'button', onclick: () => check(c, status, generation) }, 'Tester'));

    let armed = false;
    const remove = el('button', {
      type: 'button',
      class: 'danger',
      onclick: async () => {
        if (!armed) {
          armed = true;
          remove.textContent = 'Confirmer le retrait';
          setTimeout(() => {
            armed = false;
            remove.textContent = 'Retirer';
          }, 4000);
          return;
        }
        await forgetTokens(c.id);
        await update(c.id, () => null);
        say(`Connecteur ${c.name} retiré.`);
      },
    }, 'Retirer');
    actions.append(remove);

    const node = el('div', { class: 'connector' + (c.enabled === false ? ' off' : '') },
      el('div', { class: 'conn-head' }, el('strong', {}, c.name), status),
      el('div', { class: 'conn-url' }, `${c.url} · ${AUTH_LABELS[c.auth] || c.auth}`),
      actions,
    );
    if (c.enabled === false) setStatus(status, 'Désactivé', 'muted');
    else check(c, status, gen);
    return node;
  }

  async function refresh() {
    const gen = ++generation;
    const all = await listConnectors();
    if (gen !== generation) return;
    const cards = [];
    for (const c of all) cards.push(await card(c, gen));
    if (gen !== generation) return;
    list.replaceChildren(...(cards.length ? cards : [el('p', { class: 'muted conn-empty' }, 'Aucun connecteur pour le moment.')]));
  }

  // ---- form
  const name = el('input', { type: 'text', required: true, placeholder: 'ex. Notion, Linear, Mon serveur', autocomplete: 'off' });
  const url = el('input', { type: 'url', required: true, placeholder: 'https://exemple.com/mcp', spellcheck: false, autocomplete: 'off' });
  const auth = el('select', {},
    el('option', { value: 'oauth' }, 'OAuth automatique (fenêtre de connexion)'),
    el('option', { value: 'bearer' }, 'Jeton (Bearer)'),
    el('option', { value: 'none' }, 'Aucune'),
  );
  const token = el('input', { type: 'password', autocomplete: 'off', spellcheck: false, placeholder: 'Jeton d\'accès' });
  const tokenRow = el('label', { class: 'conn-token' }, 'Jeton', token);
  const showToken = () => (tokenRow.hidden = auth.value !== 'bearer');
  auth.addEventListener('change', showToken);
  showToken();

  const form = el('form', {
    class: 'conn-form',
    onsubmit: async (e) => {
      e.preventDefault();
      const n = name.value.trim();
      const u = url.value.trim();
      if (!n) return say('Donnez un nom au connecteur.', 'err');
      const bad = okUrl(u);
      if (bad) return say(bad, 'err');
      if (auth.value === 'bearer' && !token.value.trim()) return say('Collez le jeton fourni par le service.', 'err');
      const c = {
        id: crypto.randomUUID(),
        name: n,
        url: u,
        auth: auth.value,
        ...(auth.value === 'bearer' ? { token: token.value.trim() } : {}),
        enabled: true,
      };
      await saveConnectors([...(await listConnectors()), c]);
      form.reset();
      showToken();
      changed();
      if (c.auth === 'oauth') {
        say(`Connecteur ${c.name} ajouté. Ouverture de la page de connexion…`);
        try {
          await authorize(c.id);
          say(`Connecteur ${c.name} ajouté et connecté.`, 'ok');
          changed();
        } catch (err) {
          say(err.message, 'err');
        }
      } else {
        say(`Connecteur ${c.name} ajouté.`, 'ok');
      }
      refresh();
    },
  },
    el('h3', {}, 'Ajouter un connecteur'),
    el('label', {}, 'Nom', name),
    el('label', {}, 'URL du serveur MCP', url),
    el('label', {}, 'Authentification', auth),
    tokenRow,
    el('div', { class: 'conn-form-actions' }, el('button', { type: 'submit' }, 'Ajouter')),
  );

  container.append(
    el('h2', {}, 'Connecteurs MCP'),
    el('p', { class: 'muted' },
      "Les outils des serveurs MCP distants que vous ajoutez ici (HTTP : Streamable HTTP ou SSE) sont proposés à l'agent. " +
      'Un serveur local en stdio peut être exposé en HTTP avec un proxy comme supergateway ou mcp-proxy.'),
    list,
    msg,
    form,
    el('p', { class: 'muted' }, 'Les jetons et connexions sont conservés dans ce navigateur (chrome.storage.local).'),
  );
  refresh();
}
