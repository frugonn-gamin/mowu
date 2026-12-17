// The side panel. Several tasks ("sessions") can run at once: each has its
// own conversation and its own tab group. The panel shows the session of the
// tab you are looking at; a tab that belongs to no session gets an empty
// "new task" view, and your first message there starts a new session with a
// new group around that tab. Conversations are kept (history) and can be
// reopened with their context.

import { PRESETS, activeConfig, listModels, tierConfig, routeRequest, TIERS, TIER_HINTS } from './providers.js';
import { runAgent, runSubAgent } from './agent.js';
import { $, h, markdown, short } from './ui.js';
import { icon, hydrateIcons, NOTICE_ICONS } from './icons.js';
import { mowu, mowuHead, setPose, TIPS } from './mowu.js';
import { createDictation, dictationSupported, dictationLang } from './dictation.js';
import { lightCompact, summarize, estimateTokens, SUMMARY_BUDGET } from './compact.js';
import { exportProfile, profileToMarkdown, importProfile } from './profile.js';
import { feedbackSave, feedbackRemove, feedbackList, feedbackForPrompt, FEEDBACK_REASONS } from './assistant.js';
import { recordHabit, habitsClear, habitsList, summarizeHabits, habitsForPrompt, suggestTasks, speak, stopSpeaking, speaking, voiceSupported } from './assistant.js';
import {
  uid, dbPut, dbGet, memoryList, memoryAdd, memoryDelete, taskSave, tasksList,
  fileAdd, fileGet, fileList, fileUpdate, humanSize, toBase64, fromBase64,
} from './store.js';
import { vaultState, vaultUnlock, vaultAccounts, vaultAccount, siteMatches } from './vault.js';
import { readForModel } from './docs.js';
import { connectorTools, callConnectorTool } from './mcp-client.js';
import { PANEL_TOOLS, PLAN_TOOL, DELEGATE_TOOL, ACTION_TOOLS, SILENT_TOOLS, withFileIds, mimeFor } from './panel-tools.js';
import { renderPane } from './views.js';

let settings = {};
let toolDefs = [];
let editingProvider = null;
let windowId = null;

const live = new Map(); // id -> Session
let shown = null; // the Session on screen (null: the "new task" view)
let execSessions = {}; // the executor's sessions (tab groups): id -> { groupId, title, tabId, state }
let attachments = []; // library files joined to the next message: [{ id, name }]

// ---------------------------------------------------------------- settings

async function loadSettings() {
  const { settings: s } = await chrome.storage.local.get('settings');
  settings = {
    provider: 'anthropic', profiles: {}, maxSteps: 30, allowJs: false, tabAccess: 'all', mode: 'auto', memory: true,
    bridgeEnabled: true, bridgePort: 17345, dictationLang: 'auto', dictationAutoSend: false, voice: 'dictated', learnHabits: true, verbose: false, adaptive: true, subAgents: true,
    ...(s || {}),
  };
  settings.profiles ||= {};
  if (!MODES[settings.mode]) settings.mode = 'auto';
  delete settings.actMode; // replaced by the three modes
}

// ---------------------------------------------------------------- modes

// How Mowu works with the user, as in Claude: ask before acting on a site,
// propose a plan first, or act on its own (the default).
const MODES = {
  ask: { icon: 'shield', label: 'Demander', desc: "Je demande la permission avant d'agir sur chaque nouveau site." },
  plan: { icon: 'plan', label: 'Planifier', desc: "Je vous propose d'abord un plan ; une fois approuvé, j'agis sans redemander." },
  auto: { icon: 'zap', label: 'Auto', desc: "J'agis sans demander, sauf avant un paiement, un envoi ou une suppression." },
};
const MODE_ORDER = ['ask', 'plan', 'auto'];

function renderMode() {
  const m = MODES[settings.mode];
  const btn = $('modeBtn');
  btn.className = `mode-chip mode-${settings.mode}`;
  btn.replaceChildren(icon(m.icon, 14), h('span', {}, m.label), icon('chevronDown', 12));
  btn.title = `Mode ${m.label} : ${m.desc} (Maj+Tab pour changer)`;
  btn.setAttribute('aria-label', `Mode : ${m.label}. Changer de mode`);
  $('modeMenu').replaceChildren(...MODE_ORDER.map((id) => h('button', {
    type: 'button', role: 'menuitemradio', 'aria-checked': String(id === settings.mode), class: `mode-item mode-${id}`,
    onclick: () => { setMode(id); toggleModeMenu(false); $('input').focus(); },
  }, icon(MODES[id].icon, 16), h('span', {}, h('b', {}, MODES[id].label + (id === 'auto' ? ' (par défaut)' : '')), h('small', {}, MODES[id].desc)),
  id === settings.mode ? icon('check', 15) : h('i'))));
}

async function setMode(id) {
  if (!MODES[id] || id === settings.mode) return;
  settings.mode = id;
  await chrome.storage.local.set({ settings });
  renderMode();
  if (!shown) renderDraft(); // its text says how Mowu works in this mode
  if (shown && shown.running && id === 'plan') listenNote('Le mode Planifier s’appliquera à votre prochaine demande.', 'ka', 5000);
  else listenNote(`Mode ${MODES[id].label} : ${MODES[id].desc}`, id === 'auto' ? 'ja' : 'n', 4000);
}

function toggleModeMenu(open = $('modeMenu').hidden) {
  $('modeMenu').hidden = !open;
  $('modeBtn').setAttribute('aria-expanded', String(open));
  if (open) $('modeMenu').querySelector('[aria-checked="true"]')?.focus();
}

function fillProvider(id) {
  editingProvider = id;
  const cfg = activeConfig({ ...settings, provider: id });
  const preset = PRESETS[id];
  $('baseUrl').value = cfg.baseUrl;
  $('apiKey').value = cfg.key;
  $('model').value = cfg.model;
  $('model').placeholder = preset.placeholder || '';
  $('vision').checked = !!cfg.vision;
  const tiers = ((settings.profiles[id] || {}).tiers) || {};
  const hints = TIER_HINTS[id] || {};
  $('tierFast').value = tiers.fast || '';
  $('tierStrong').value = tiers.strong || '';
  $('tierFast').placeholder = hints.fast || 'le modèle ci-dessus';
  $('tierStrong').placeholder = hints.strong || 'le modèle ci-dessus';
  $('keyHint').textContent = preset.key ? '(requise)' : '(facultative)';
  $('modelList').innerHTML = '';
}

function rememberProviderFields() {
  if (!editingProvider) return;
  settings.profiles[editingProvider] = {
    baseUrl: $('baseUrl').value.trim(),
    key: $('apiKey').value.trim(),
    model: $('model').value.trim(),
    vision: $('vision').checked,
    tiers: { fast: $('tierFast').value.trim(), strong: $('tierStrong').value.trim() },
  };
}

function fillSettingsForm() {
  const sel = $('provider');
  if (!sel.options.length) {
    for (const [id, p] of Object.entries(PRESETS)) sel.add(new Option(p.label, id));
  }
  sel.value = settings.provider;
  fillProvider(settings.provider);
  $('maxSteps').value = settings.maxSteps;
  $('allowJs').checked = !!settings.allowJs;
  $('tabAccess').value = settings.tabAccess === 'group' ? 'group' : 'all';
  $('mode').value = settings.mode;
  $('useMemory').checked = settings.memory !== false;
  showAllowedSites();
  showHabitsInfo();
  $('bridgeEnabled').checked = !!settings.bridgeEnabled;
  $('bridgePort').value = settings.bridgePort;
  $('dictationLang').value = settings.dictationLang || 'auto';
  $('dictationAutoSend').checked = !!settings.dictationAutoSend;
  $('voice').value = settings.voice || 'dictated';
  $('learnHabits').checked = settings.learnHabits !== false;
  $('verbose').checked = !!settings.verbose;
  $('adaptive').checked = settings.adaptive !== false;
  $('subAgents').checked = settings.subAgents !== false;
  $('saved').textContent = '';
}

async function saveSettingsFromForm() {
  rememberProviderFields();
  settings.provider = $('provider').value;
  settings.maxSteps = Math.max(1, Math.min(200, Number($('maxSteps').value) || 30));
  settings.allowJs = $('allowJs').checked;
  settings.tabAccess = $('tabAccess').value;
  settings.mode = $('mode').value;
  settings.memory = $('useMemory').checked;
  settings.bridgeEnabled = $('bridgeEnabled').checked;
  settings.bridgePort = Number($('bridgePort').value) || 17345;
  settings.dictationLang = $('dictationLang').value;
  settings.dictationAutoSend = $('dictationAutoSend').checked;
  settings.voice = $('voice').value;
  settings.learnHabits = $('learnHabits').checked;
  settings.verbose = $('verbose').checked;
  settings.adaptive = $('adaptive').checked;
  settings.subAgents = $('subAgents').checked;
  await chrome.storage.local.set({ settings });
  updateModelLabel();
  renderMode();
  $('saved').textContent = 'Enregistré ✓';
}

function updateModelLabel() {
  const cfg = activeConfig(settings);
  const adaptive = settings.adaptive !== false && cfg.model;
  $('modelBtn').replaceChildren(
    h('span', { class: 'name' }, h('b', {}, adaptive ? 'Adaptatif' : cfg.model || 'aucun modèle'), ` · ${PRESETS[cfg.id].label}`),
    icon('chevronDown', 14));
  $('modelBtn').title = adaptive
    ? `Modèle adaptatif (${PRESETS[cfg.id].label}) : ${Object.entries(TIERS).map(([t, l]) => `${l} ${tierConfig(settings, t).model}`).join(' · ')} (cliquez pour changer)`
    : `Modèle : ${PRESETS[cfg.id].label} · ${cfg.model || 'aucun'} (cliquez pour changer)`;
}

function configured() {
  const cfg = activeConfig(settings);
  return cfg.model && !(PRESETS[cfg.id].key && !cfg.key);
}

async function allowedSites() {
  const { allowedSites: list } = await chrome.storage.local.get('allowedSites');
  return list || [];
}

async function showHabitsInfo() {
  const n = (await habitsList()).length;
  $('habitsInfo').textContent = n ? `${n} demandes retenues.` : 'Aucune habitude retenue pour le moment.';
  $('forgetHabits').hidden = !n;
}

async function showAllowedSites() {
  const list = await allowedSites();
  $('sitesInfo').textContent = list.length ? `Toujours autorisés : ${list.join(', ')}` : 'Aucun site ni connecteur autorisé en permanence.';
  $('forgetSites').hidden = !list.length;
}

// ---------------------------------------------------------------- screens

function setView(name) {
  for (const b of document.querySelectorAll('#nav button')) {
    b.classList.toggle('on', b.dataset.view === name);
    b.setAttribute('aria-current', b.dataset.view === name ? 'page' : 'false');
  }
  $('chat').hidden = name !== 'chat';
  $('settings').hidden = name !== 'settings';
  $('pane').hidden = name === 'chat' || name === 'settings';
  $('helpBtn').setAttribute('aria-pressed', String(name === 'help'));
  if (name !== 'chat') dictation.stop();
  if (name === 'settings') fillSettingsForm();
  else if (name !== 'chat') renderPane(name, $('pane'), app);
  else $('input').focus();
}

function showBridge(s) {
  const el = $('bridge');
  const status = (s && s.status) || 'off';
  el.className = 'bridge ' + status;
  el.title = {
    connected: `Pont OpenCode connecté (${s.detail}) : OpenCode peut piloter le navigateur.`,
    waiting: `En attente du pont OpenCode (${s && s.detail}). Lancez OpenCode avec le serveur MCP « pilote ».`,
    off: 'Pont OpenCode désactivé dans les réglages.',
  }[status] || '';
}

// ---------------------------------------------------------------- sessions

const STATE_LABEL = { running: 'Au travail', waiting: 'Attend votre réponse', idle: '' };
const kTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace('.', ',')} k` : String(n));

// Manual compaction: the whole conversation becomes a summary.
async function compactNow(S) {
  if (!S || S.running || !configured()) return;
  const btn = $('compactBtn');
  btn.disabled = true;
  thinking(S, true);
  try {
    const r = await summarize(activeConfig(settings), S.convo, { keepTurns: 0, signal: new AbortController().signal });
    if (r) push(S, { k: 'notice', icon: 'compact', text: `Conversation compactée : ≈ ${kTokens(r.before)} → ${kTokens(r.after)} jetons. Je garde un résumé de tout ce qu'on a fait.` });
    else push(S, { k: 'notice', icon: 'compact', text: 'Rien à compacter pour le moment.' });
  } catch (e) {
    push(S, { k: 'error', text: `Compaction impossible : ${e.message}` });
  } finally {
    thinking(S, false);
    btn.disabled = false;
    await S.saveNow();
    showHead();
  }
}

// Mowu's face in the chat header: thinks while working, asks when waiting,
// then shows how the last turn went.
const STATE_POSE = { running: 'de', waiting: 'ka' };
const headMowu = mowuHead(24);

class Session {
  constructor(d) {
    this.id = d.id;
    this.title = d.title || 'Tâche';
    this.created = d.created || Date.now();
    this.updated = d.updated || this.created;
    this.convo = d.convo || [];
    this.log = d.log || [];
    this.resumed = this.convo.length > 0;
    this.state = 'idle';
    this.ctrl = null;
    this.pendingAsk = null;
    this.notes = [];
    this.allowed = new Set(); // sites, connectors and accounts allowed for this task
    this.el = h('div', { class: 'messages', hidden: true });
    $('threads').append(this.el);
    // Stays at the bottom while the user is there, even when the area
    // shrinks (dictation bar, notes) or a card grows after it appears.
    this.stick = true;
    this.el.addEventListener('scroll', () => {
      this.stick = this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 48;
    }, { passive: true });
    new ResizeObserver(() => {
      if (this.stick && !this.el.hidden) this.el.scrollTop = this.el.scrollHeight;
    }).observe(this.el);
    for (const e of this.log) render(this, e, true);
  }

  get running() {
    return !!this.ctrl;
  }

  save() {
    if (this.id === 'opencode') return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 400);
  }

  async saveNow() {
    clearTimeout(this.saveTimer);
    if (this.id === 'opencode' || !this.log.length) return;
    this.updated = Date.now();
    await dbPut('sessions', {
      id: this.id, title: this.title, created: this.created, updated: this.updated,
      convo: forStorage(this.convo), log: this.log.map(({ el, ...e }) => e),
    }).catch(() => {});
  }
}

// Screenshots and documents are not kept: they weigh a lot and the model
// does not need old ones to continue.
function forStorage(convo) {
  return convo.map((m) => (m.role !== 'tool' ? m : {
    ...m,
    results: m.results.map((r) => ({
      ...r,
      content: r.content.map((c) => (c.type === 'image' ? { type: 'text', text: '[capture non conservée]' }
        : c.type === 'document' ? { type: 'text', text: `[document « ${c.name} » non conservé : relisez-le avec read_file]` } : c)),
    })),
  }));
}

// A conversation stopped between a tool call and its result (panel closed)
// cannot be continued as is: close the open calls.
function repairConvo(convo) {
  const last = convo[convo.length - 1];
  if (last && last.role === 'assistant' && last.toolCalls && last.toolCalls.length) {
    convo.push({
      role: 'tool',
      results: last.toolCalls.map((c) => ({ id: c.id, name: c.name, content: [{ type: 'text', text: 'Interrompu (le panneau a été fermé).' }], isError: true })),
    });
  }
}

async function getSession(id) {
  if (live.has(id)) return live.get(id);
  const saved = await dbGet('sessions', id).catch(() => null);
  if (live.has(id)) return live.get(id);
  const S = new Session(saved || { id, title: (execSessions[id] && execSessions[id].title) || 'Tâche' });
  live.set(id, S);
  return S;
}

function titleFrom(text) {
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
  return short(words || 'Tâche', 40);
}

function setState(S, state) {
  S.state = state;
  if (S.id !== 'opencode') chrome.runtime.sendMessage({ type: 'pilote:session', session: S.id, state, title: S.title }).catch(() => {});
  if (S === shown) showHead();
}

function showHead() {
  const S = shown;
  document.querySelector('.chathead').hidden = !S;
  $('chatTitle').textContent = S ? S.title : '';
  $('chatTitle').title = S ? S.title : '';
  $('chatState').textContent = S ? STATE_LABEL[S.state] || '' : '';
  $('chatState').className = 'badge ' + (S ? S.state : '');
  const pose = S ? STATE_POSE[S.state] || S.mood || 'n' : 'n';
  if (headMowu.dataset.p !== pose) setPose(headMowu, pose);
  $('saveTask').hidden = !S || S.id === 'opencode' || S.running || !S.convo.length;
  $('compactBtn').hidden = !S || S.id === 'opencode' || S.running || S.convo.length < 2;
  if (S && !$('compactBtn').hidden) {
    const u = S.usage;
    $('compactBtn').title = `Compacter la conversation : ≈ ${kTokens(estimateTokens(S.convo))} jetons de contexte`
      + (u && u.input ? ` · ${kTokens(u.input + u.output)} jetons utilisés, dont ${Math.round((100 * u.cached) / u.input)} % lus depuis le cache` : '');
  }
  const input = $('input');
  input.disabled = !!(S && S.id === 'opencode');
  $('mic').disabled = input.disabled;
  input.placeholder = S && S.id === 'opencode'
    ? 'Ce groupe est piloté par OpenCode.'
    : S && S.running ? 'Mowu travaille… Écrivez pour le guider ou répondre'
    : S ? 'Votre message… (Entrée pour envoyer)' : 'Décrivez la tâche… (Entrée pour envoyer)';
  $('stop').hidden = !(S && S.running);
}

function show(S) {
  shown = S;
  $('draft').hidden = !!S;
  for (const x of live.values()) x.el.hidden = x !== S;
  showHead();
  if (S) S.el.scrollTop = S.el.scrollHeight;
  else renderDraft();
}

// The session of a tab: the one whose group holds it.
function sessionIdOf(tab) {
  if (!tab || tab.groupId == null || tab.groupId === -1) return null;
  for (const [id, x] of Object.entries(execSessions)) if (x.groupId === tab.groupId) return id;
  return null;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  return tab || null;
}

let followTimer = null;
function follow() {
  clearTimeout(followTimer);
  // A screenshot of a background tab shows it for a moment: wait it out.
  followTimer = setTimeout(async () => {
    const tab = await activeTab();
    const name = tab ? tab.title || tab.url || 'Nouvel onglet' : '';
    $('tabChip').replaceChildren(...(tab ? [icon('tab', 14), h('span', {}, name)] : []));
    $('tabChip').title = tab ? `Onglet affiché : ${name}` : '';
    const id = sessionIdOf(tab);
    if (id === 'opencode') return show(opencodeSession());
    if (id) return show(await getSession(id));
    show(null);
  }, 450);
}

function opencodeSession() {
  if (!live.has('opencode')) {
    const S = new Session({ id: 'opencode', title: 'OpenCode' });
    live.set('opencode', S);
    push(S, { k: 'notice', icon: 'plug', text: "Ce groupe d'onglets est piloté par OpenCode (serveur MCP « pilote ») : ses actions s'affichent ici." });
  }
  return live.get('opencode');
}

// The "new task" view: a few ideas, what else is running, saved tasks to start.
const IDEAS = ['Résume cette page', 'Compare le prix de ce produit sur 3 sites', 'Remplis ce formulaire avec mes informations'];
let tipIndex = Math.floor(Math.random() * TIPS.length);

async function renderDraft() {
  const d = $('draft');
  const running = [...live.values()].filter((S) => S.running && S.id !== 'opencode');
  const tasks = await tasksList();
  const tab = await activeTab();
  const ideas = settings.learnHabits !== false ? suggestTasks(await habitsList(), { url: tab && tab.url, tasks }) : [];
  const idea = (t) => h('button', {
    type: 'button', class: 'suggestion',
    onclick: () => { $('input').value = t; autoGrow(); $('input').focus(); },
  }, t);
  const fig = mowu({ pose: 'hi', size: 76, label: 'Mowu, l’assistant de Gam’in' });
  const bubble = h('div', { class: 'bubble', role: 'note' });
  // Mowu greets, then suggests what the user often does here, or gives a tip.
  const tip = (first = false) => {
    if (first && ideas.length) {
      return bubble.replaceChildren(h('b', {}, 'Lowa ! On s’y remet ?'), h('span', {}, `${ideas[0].why} : « ${ideas[0].text} ».`));
    }
    const [, title, text] = TIPS[tipIndex % TIPS.length];
    bubble.replaceChildren(h('b', {}, 'Lowa ! Moi, c’est Mowu.'), h('span', {}, `${title} : ${text}`));
  };
  tip(true);
  d.replaceChildren(h('div', { class: 'hero' },
    h('div', { class: 'hero-top' },
      h('button', {
        type: 'button', class: 'hero-mowu', title: 'Une autre astuce', 'aria-label': 'Mowu : une autre astuce',
        onclick: () => { tipIndex++; tip(); setPose(fig, 'ja'); },
      }, fig),
      bubble),
    h('h1', {}, 'Que doit faire Mowu dans cet onglet ?'),
    h('p', {}, `Décrivez la tâche ou dictez-la avec le micro. Je travaille dans mon propre groupe d'onglets ${{
      ask: "et je vous demande avant d'agir sur un site.",
      plan: "et je vous montre mon plan avant d'agir.",
      auto: 'et je vous demande votre accord avant un paiement, un envoi ou une suppression.',
    }[settings.mode] || ''}`),
    h('div', { class: 'suggestions' }, ...IDEAS.map(idea))));
  if (ideas.length) {
    d.append(h('div', { class: 'section-title' }, 'Mowu vous suggère'),
      h('div', { class: 'rows' }, ...ideas.map((s) => h('button', {
        type: 'button', class: 'row-btn suggest', title: s.why,
        onclick: () => {
          if (s.task) return runSavedTask(s.task);
          $('input').value = s.text;
          autoGrow();
          $('input').focus();
        },
      }, icon(s.task ? 'star' : 'sparkle', 16), h('span', { class: 't' }, h('span', {}, s.text), h('small', {}, s.why)), icon(s.task ? 'play' : 'chevronRight', 14)))));
  }
  if (running.length) {
    d.append(h('div', { class: 'section-title' }, 'Tâches en cours'),
      h('div', { class: 'rows' }, ...running.map((S) => h('button', { class: 'row-btn', type: 'button', onclick: () => focusSession(S.id), title: 'Afficher ses onglets' },
        h('span', { class: S.state === 'waiting' ? 'dot-wait' : 'dot-live' }), h('span', { class: 't' }, S.title),
        h('span', { class: 'muted' }, S.state === 'waiting' ? 'attend' : 'au travail'), icon('chevronRight', 16)))));
  }
  if (tasks.length) {
    d.append(h('div', { class: 'section-title' }, 'Tâches enregistrées'),
      h('div', { class: 'rows' }, ...tasks.slice(0, 6).map((t) => h('button', { class: 'row-btn', type: 'button', title: t.prompt, onclick: () => runSavedTask(t) },
        icon('star', 16), h('span', { class: 't' }, t.name), h('span', { class: 'go' }, icon('play', 14))))));
  }
  d.append(h('p', { class: 'hint' }, icon('layers', 15),
    h('span', {}, "Une tâche par onglet : elles travaillent en même temps, chacune dans son groupe. Le panneau montre celle de l'onglet affiché.")));
}

// Show a session's tabs (its group), or reopen it on the tab displayed.
async function focusSession(id) {
  setView('chat');
  const x = execSessions[id];
  if (x && x.groupId != null) {
    const tabs = await chrome.tabs.query({ groupId: x.groupId }).catch(() => []);
    const t = tabs.find((y) => y.id === x.tabId) || tabs[0];
    if (t) {
      await chrome.tabGroups.update(x.groupId, { collapsed: false }).catch(() => {});
      await chrome.tabs.update(t.id, { active: true });
      if (t.windowId !== windowId) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
      follow();
      return;
    }
  }
  // Its tabs are gone: give it the tab on screen if it is free, or a new tab.
  const S = await getSession(id);
  let tab = await activeTab();
  if (!tab || sessionIdOf(tab)) tab = await chrome.tabs.create({ windowId, active: true });
  await joinTab(S, tab);
  show(S);
}

async function joinTab(S, tab) {
  const r = await chrome.runtime.sendMessage({ type: 'pilote:share-tab', tabId: tab.id, session: S.id, title: S.title }).catch((e) => ({ error: e.message }));
  if (r && r.ok) execSessions[S.id] = { ...(execSessions[S.id] || {}), groupId: r.groupId, tabId: tab.id, title: S.title };
  return r;
}

async function newSession(text, tab) {
  const S = new Session({ id: uid('s'), title: titleFrom(text) });
  live.set(S.id, S);
  const r = await joinTab(S, tab);
  if (!r || !r.ok) push(S, { k: 'error', text: `Onglet non partagé : ${(r && r.error) || 'erreur'}` });
  show(S);
  return S;
}

// ---------------------------------------------------------------- chat log

// Log entries (kept with the conversation, so it can be shown again):
// user, assistant, notice, error, tool { name, args, state, text }, card { cls, q, sub, answer }.
function push(S, entry) {
  S.log.push(entry);
  render(S, entry);
  S.save();
  return entry;
}

function scrollDown(S) {
  const go = () => {
    S.el.scrollTop = S.el.scrollHeight;
    S.stick = true;
  };
  go();
  requestAnimationFrame(go); // once icons and cards have their size
}

function render(S, e, restored = false) {
  let el;
  if (e.k === 'user') {
    el = h('div', { class: 'msg user' }, e.text);
    if (e.files && e.files.length) el.append(h('div', { class: 'files' }, ...e.files.map((n) => fileChip(n))));
    if (e.route) el = h('div', { class: 'user-wrap' }, el, h('div', { class: 'route', title: 'Modèle choisi pour cette demande (modèle adaptatif)' }, icon('sparkle', 12), e.route));
  } else if (e.k === 'assistant') {
    el = h('div', { class: 'msg assistant' }, h('div', { class: 'md', html: markdown(e.text) }), answerActions(S, e));
  }
  else if (e.k === 'notice') {
    const [name, text] = noticeParts(e);
    el = h('div', { class: 'msg notice' }, name ? icon(name, 14) : null, h('span', {}, text));
  } else if (e.k === 'error') el = h('div', { class: 'msg error', role: 'alert' }, icon('alert', 16), h('span', {}, e.text));
  else if (e.k === 'tool') el = toolRow(e, restored);
  else if (e.k === 'card') {
    el = cardEl(e);
    el.classList.add('answered');
    el.append(answerEl(e.answer || 'Sans réponse'));
  }
  if (!el) return;
  Object.defineProperty(e, 'el', { value: el, enumerable: false, configurable: true, writable: true });
  S.thinking?.remove();
  S.thinking = null;
  // What Mowu does (tool rows) is folded into one line per run of actions:
  // the answer stays in view; open it to see the details.
  if (e.k === 'tool') {
    const g = stepsGroup(S);
    g.querySelector('.steps-body').append(el);
    updateSteps(g);
  } else S.el.append(el);
  scrollDown(S);
}

function stepsGroup(S) {
  const last = S.el.lastElementChild;
  if (last && last.classList.contains('steps')) return last;
  const g = h('details', { class: 'steps' },
    h('summary', {}, h('span', { class: 'state' }), h('span', { class: 'what' }), icon('chevronDown', 14)),
    h('div', { class: 'steps-body' }));
  g.open = !!settings.verbose;
  S.el.append(g);
  return g;
}

// "5 actions · dernière : click …", with the state of the run.
function updateSteps(g) {
  const rows = [...g.querySelectorAll('.steps-body > details.tool')];
  const running = rows.some((r) => !r.classList.contains('ok') && !r.classList.contains('err') && r.querySelector('.spin'));
  const errors = rows.filter((r) => r.classList.contains('err')).length;
  const last = rows[rows.length - 1];
  const verb = last ? last.querySelector('.verb').textContent : '';
  g.querySelector('.state').replaceChildren(running ? h('span', { class: 'spin', 'aria-label': 'en cours' }) : icon(errors ? 'alert' : 'layers', 14));
  g.classList.toggle('has-err', !!errors);
  g.querySelector('.what').textContent = running
    ? `Mowu travaille… ${rows.length} action${rows.length > 1 ? 's' : ''} · ${verb}`
    : `${rows.length} action${rows.length > 1 ? 's' : ''}${errors ? ` dont ${errors} en erreur` : ''} · voir le détail`;
}

// Under each answer: copy, listen, thumbs up / down (teaches Mowu).
function answerActions(S, e) {
  const bar = h('div', { class: 'msg-actions' });
  const request = () => {
    const i = S.log.indexOf(e);
    for (let j = (i < 0 ? S.log.length : i) - 1; j >= 0; j--) if (S.log[j].k === 'user') return S.log[j].text;
    return '';
  };
  const copy = h('button', { type: 'button', class: 'act', title: 'Copier la réponse', 'aria-label': 'Copier la réponse' }, icon('copy', 14));
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(e.text);
    } catch {
      const t = h('textarea', {}, e.text);
      document.body.append(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    copy.replaceChildren(icon('check', 14));
    copy.classList.add('done');
    setTimeout(() => { copy.replaceChildren(icon('copy', 14)); copy.classList.remove('done'); }, 1500);
  });
  bar.append(copy);
  if (voiceSupported()) {
    bar.append(h('button', {
      type: 'button', class: 'act', title: 'Écouter Mowu', 'aria-label': 'Écouter cette réponse',
      onclick: () => (speaking() ? stopSpeaking() : speak(e.text, dictationLang(settings.dictationLang))),
    }, icon('speaker', 14)));
  }
  if (S.id === 'opencode') return bar;
  const up = h('button', { type: 'button', class: 'act thumb', title: 'Bonne réponse', 'aria-label': 'Bonne réponse', 'aria-pressed': String(e.rating === 'up') }, icon('thumbUp', 14));
  const down = h('button', { type: 'button', class: 'act thumb', title: 'Mauvaise réponse : dites-moi pourquoi', 'aria-label': 'Mauvaise réponse', 'aria-pressed': String(e.rating === 'down') }, icon('thumbDown', 14));
  const note = h('span', { class: 'thanks', role: 'status' });
  const set = async (rating, extra = {}) => {
    if (e.rating === rating && !extra.reasons) {
      e.rating = null;
      await feedbackRemove(S.id, e.text);
    } else {
      e.rating = rating;
      await feedbackSave({ rating, request: request(), answer: e.text, session: S.id, ...extra });
    }
    up.setAttribute('aria-pressed', String(e.rating === 'up'));
    down.setAttribute('aria-pressed', String(e.rating === 'down'));
    S.save();
  };
  up.addEventListener('click', async () => {
    bar.querySelector('.why')?.remove();
    await set('up');
    note.textContent = e.rating === 'up' ? 'Merci ! Je garde ce style.' : '';
  });
  down.addEventListener('click', () => {
    if (bar.querySelector('.why')) return bar.querySelector('.why').remove();
    const chosen = new Set();
    const comment = h('input', { placeholder: 'Ce qu’il fallait faire… (facultatif)', 'aria-label': 'Ce qui n’allait pas' });
    const why = h('form', { class: 'why' },
      h('div', { class: 'chips' }, ...Object.entries(FEEDBACK_REASONS).map(([id, r]) => {
        const b = h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false' }, r.label);
        b.addEventListener('click', () => {
          if (chosen.has(id)) chosen.delete(id); else chosen.add(id);
          b.setAttribute('aria-pressed', String(chosen.has(id)));
        });
        return b;
      })),
      h('div', { class: 'row' }, comment, h('button', { type: 'submit', class: 'btn sm primary' }, 'Envoyer')));
    why.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      await set('down', { reasons: [...chosen], comment: comment.value.trim() });
      why.remove();
      note.textContent = 'Merci, je m’en souviendrai pour les prochaines fois.';
    });
    bar.after(why);
    comment.focus();
  });
  bar.append(up, down, note);
  return bar;
}

// Older notices began with an emoji: show it as an icon.
function noticeParts(e) {
  if (e.icon) return [e.icon, e.text];
  for (const [emoji, name] of Object.entries(NOTICE_ICONS)) {
    if (e.text.startsWith(emoji)) return [name, e.text.slice(emoji.length).replace(/^[︎️]?\s*/, '')];
  }
  return [null, e.text];
}

function fileChip(name, onRemove) {
  return h('span', { class: 'file-chip', title: name }, icon('file', 13), h('span', {}, short(name, 34)),
    onRemove ? h('button', { type: 'button', 'aria-label': `Retirer ${name}`, title: 'Retirer', onclick: onRemove }, icon('x', 12)) : null);
}

function argsLabel(args) {
  return Object.entries(args || {}).map(([k, v]) => (k === 'ref' || k === 'url' || k === 'query' ? short(v) : `${k}=${short(v, 40)}`)).join(' ');
}

function stateIcon(state, restored) {
  if (state === 'ok') return icon('check', 14);
  if (state === 'err' || restored) return icon('x', 14);
  return h('span', { class: 'spin', 'aria-label': 'en cours' });
}

function toolRow(e, restored = false) {
  const d = h('details', { class: `tool ${e.state || ''}` },
    h('summary', {}, h('span', { class: 'state' }, stateIcon(e.state, restored)),
      e.mcp ? h('span', { class: 'who' }, 'OpenCode') : null,
      h('span', { class: 'verb' }, e.name), h('span', { class: 'args' }, argsLabel(e.args))),
    h('pre', {}, JSON.stringify(e.args || {}, null, 2)));
  if (e.text) d.append(h('pre', {}, e.text));
  return d;
}

function finishTool(S, e, result) {
  const err = !!(result && result.isError);
  e.state = err ? 'err' : 'ok';
  const texts = ((result && result.content) || []).filter((c) => c.text).map((c) => c.text).join('\n');
  e.text = texts.length > 3000 ? texts.slice(0, 3000) + '\n…' : texts;
  const d = e.el;
  if (d) {
    d.classList.add(e.state);
    d.querySelector('.state').replaceChildren(stateIcon(e.state));
    for (const c of (result && result.content) || []) {
      if (c.type === 'image') d.append(h('img', { src: `data:${c.mimeType};base64,${c.data}`, alt: "Capture d'écran" }));
    }
    if (e.text) d.append(h('pre', {}, e.text));
    if (err) d.open = true;
    const g = d.closest('details.steps');
    if (g) updateSteps(g);
  }
  S.save();
}

function thinking(S, on) {
  if (on && !S.thinking) {
    S.thinking = h('div', { class: 'thinking', role: 'status' }, mowuHead(26, { pose: 'de' }), 'Mowu réfléchit…');
    S.el.append(S.thinking);
    scrollDown(S);
  } else if (!on && S.thinking) {
    S.thinking.remove();
    S.thinking = null;
  }
}

const CARD_ICONS = { perm: 'shield', confirm: 'alert', secret: 'lock', plan: 'plan' };

function cardEl({ cls = '', q, sub, icon: name }) {
  return h('div', { class: `ask ${cls}` },
    h('div', { class: 'head' }, icon(name || CARD_ICONS[cls] || 'help', 18),
      h('div', {}, h('div', { class: 'q', html: markdown(q || '') }), sub ? h('div', { class: 'site' }, sub) : null)));
}

function answerEl(answer) {
  const no = /^(Refusé|Plan refusé|Interrompu|Question passée|Non |Sans réponse)/.test(answer);
  return h('div', { class: 'answer' + (no ? ' no' : '') }, icon(no ? 'x' : 'check', 14), h('span', {}, answer));
}

// A card waiting for the user (question, permission, secure field…).
function card(S, { cls = '', q, sub, icon: name }) {
  thinking(S, false);
  const entry = { k: 'card', cls, q, sub, icon: name };
  S.log.push(entry);
  const el = cardEl(entry);
  Object.defineProperty(entry, 'el', { value: el, enumerable: false, configurable: true, writable: true });
  S.el.append(el);
  scrollDown(S);
  setState(S, 'waiting');
  return {
    el,
    done(answer) {
      entry.answer = answer;
      el.classList.add('answered');
      el.querySelectorAll('button, input, textarea').forEach((x) => (x.disabled = true));
      el.append(answerEl(answer));
      scrollDown(S);
      if (S.running) setState(S, 'running');
      S.save();
    },
  };
}

const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

// ---------------------------------------------------------------- cards

function askUser(S, args, signal) {
  return new Promise((resolve) => {
    const c = card(S, { cls: args.confirm ? 'confirm' : '', q: String(args.question || '') });
    const options = (Array.isArray(args.options) ? args.options : []).map(String).filter(Boolean).slice(0, 8);
    const chosen = new Set();
    let finished = false;
    const finish = (answer, shownAs) => {
      if (finished) return;
      finished = true;
      S.pendingAsk = null;
      signal.removeEventListener('abort', onAbort);
      c.done(shownAs);
      resolve(textResult(answer));
    };
    const answerText = (t) => finish(`Réponse de l'utilisateur : « ${t} »`, t);
    let ok = null;
    if (options.length) {
      const row = h('div', { class: 'opts' });
      options.forEach((o, i) => {
        const b = h('button', { type: 'button', class: i === 0 && !args.multiple ? 'primary' : '' }, o);
        b.addEventListener('click', () => {
          if (!args.multiple) {
            b.classList.add('on');
            return answerText(o);
          }
          b.classList.toggle('on');
          if (b.classList.contains('on')) chosen.add(o);
          else chosen.delete(o);
          ok.disabled = !chosen.size;
        });
        row.append(b);
      });
      c.el.append(row);
      if (args.multiple) {
        ok = h('button', { type: 'button', class: 'primary validate', disabled: true }, 'Valider');
        ok.addEventListener('click', () => {
          const list = [...chosen];
          finish(`Choix de l'utilisateur : ${list.map((x) => `« ${x} »`).join(', ')}`, list.join(', '));
        });
        c.el.append(ok);
      }
    }
    const foot = h('form', { class: 'free' });
    if (args.allow_text !== false || !options.length) {
      const input = h('input', { placeholder: options.length ? 'Autre réponse…' : 'Votre réponse…', 'aria-label': 'Votre réponse' });
      foot.append(input, h('button', { type: 'submit' }, 'Répondre'));
      foot.addEventListener('submit', (e) => {
        e.preventDefault();
        if (input.value.trim()) answerText(input.value.trim());
      });
    }
    foot.append(h('button', { type: 'button', class: 'skip', onclick: () => finish("L'utilisateur a passé la question sans répondre.", 'Question passée') }, 'Passer'));
    c.el.append(foot);
    const onAbort = () => finish("Interrompu par l'utilisateur.", 'Interrompu');
    signal.addEventListener('abort', onAbort);
    S.pendingAsk = answerText;
    (c.el.querySelector('.opts button') || c.el.querySelector('.free input'))?.focus();
  });
}

// Sub-agents: text jobs run in parallel, each on the tier it asks for.
async function delegate(S, args, signal) {
  const jobs = (Array.isArray(args.jobs) ? args.jobs : []).filter((j) => j && j.task).slice(0, 5);
  if (!jobs.length) return textResult('Aucune tâche à confier.', true);
  const tools = PANEL_TOOLS.filter((t) => t.name === 'read_file' || t.name === 'list_files');
  const plans = jobs.map((j) => {
    const tier = ['fast', 'balanced', 'strong'].includes(j.tier) ? j.tier : 'balanced';
    return { j, tier, cfg: tierConfig(settings, tier) };
  });
  const answers = await Promise.all(plans.map(async ({ j, tier, cfg }, i) => {
    const text = [j.task,
      j.input ? `--- Contenu ---\n${String(j.input).slice(0, 200000)}` : '',
      j.file_ids && j.file_ids.length ? `Fichiers de la bibliothèque (read_file) : ${j.file_ids.join(', ')}` : ''].filter(Boolean).join('\n\n');
    try {
      const out = await runSubAgent({
        cfg, text, tools, signal,
        callTool: (name, a) => fileTool(S, name, a),
        onUsage: (u) => {
          S.usage ||= { input: 0, cached: 0, output: 0 };
          S.usage.input += u.input;
          S.usage.cached += u.cached;
          S.usage.output += u.output;
        },
      });
      return `### Sous-agent ${i + 1} (${TIERS[tier]} · ${cfg.model})\n${out}`;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      return `### Sous-agent ${i + 1} (${TIERS[tier]} · ${cfg.model}) : erreur\n${e.message}`;
    }
  }));
  return textResult(answers.join('\n\n'));
}

// Plan mode: the plan as a card; approve, change or refuse.
function proposePlan(S, args, signal) {
  return new Promise((resolve) => {
    const steps = (Array.isArray(args.steps) ? args.steps : []).map(String).filter(Boolean).slice(0, 20);
    const sites = (Array.isArray(args.sites) ? args.sites : []).map(String).filter(Boolean).slice(0, 10);
    const q = [`**Mon plan**${args.summary ? ` : ${args.summary}` : ''}`, steps.map((t, i) => `${i + 1}. ${t}`).join('\n')].join('\n\n');
    const c = card(S, { cls: 'plan', icon: 'plan', q, sub: sites.length ? `Sites : ${sites.join(', ')}` : '' });
    let finished = false;
    const finish = (text, shownAs, approved = false) => {
      if (finished) return;
      finished = true;
      S.pendingAsk = null;
      signal.removeEventListener('abort', onAbort);
      if (approved) S.planApproved = true;
      c.done(shownAs);
      resolve(textResult(text));
    };
    const change = (t) => finish(`L'utilisateur veut des changements : « ${t} ». Proposez un nouveau plan avec propose_plan.`, `Changer : ${t}`);
    c.el.append(h('div', { class: 'opts' },
      h('button', { type: 'button', class: 'primary', onclick: () => finish("Plan approuvé : suivez-le. Vous pouvez agir sur ces sites sans redemander.", 'Plan approuvé', true) }, 'Approuver le plan'),
      h('button', { type: 'button', class: 'deny', onclick: () => finish("Plan refusé. N'agissez pas : demandez à l'utilisateur ce qu'il souhaite.", 'Plan refusé') }, 'Refuser')));
    const input = h('input', { placeholder: 'Ou dites-moi quoi changer…', 'aria-label': 'Changements à apporter au plan' });
    const form = h('form', { class: 'free' }, input, h('button', { type: 'submit' }, 'Modifier'));
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      if (input.value.trim()) change(input.value.trim());
    });
    c.el.append(form);
    const onAbort = () => finish("Interrompu par l'utilisateur.", 'Interrompu');
    signal.addEventListener('abort', onAbort);
    S.pendingAsk = change;
    c.el.querySelector('.opts button')?.focus();
  });
}

// Buttons → a promise of the chosen value.
function choose(S, { cls, q, sub, buttons }, signal) {
  return new Promise((resolve) => {
    const c = card(S, { cls, q, sub });
    const row = h('div', { class: 'opts' });
    const done = (value, label) => {
      signal.removeEventListener('abort', onAbort);
      c.done(label);
      resolve(value);
    };
    for (const b of buttons) row.append(h('button', { type: 'button', class: b.cls || '', onclick: () => done(b.value, b.answer || b.label) }, b.label));
    c.el.append(row);
    const onAbort = () => done(null, 'Interrompu');
    signal.addEventListener('abort', onAbort);
    row.querySelector('button')?.focus();
  });
}

// "[r4] button \"OK\"" → "le bouton « OK »"
const ROLES = {
  button: 'le bouton', link: 'le lien', textbox: 'le champ', searchbox: 'le champ', checkbox: 'la case',
  radio: "l'option", combobox: 'la liste', listbox: 'la liste', option: "l'option", tab: "l'onglet", menuitem: "l'élément de menu",
};
function friendly(d) {
  const m = String(d).replace(/^\[r\d+\]\s*/, '').match(/^(\S+)\s+"([^"]*)"/);
  if (!m) return String(d).replace(/^\[r\d+\]\s*/, '');
  return `${ROLES[m[1]] || m[1]} « ${short(m[2], 60)} »`;
}

async function agentTab(S, args) {
  const id = args && typeof args.tabId === 'number' ? args.tabId : execSessions[S.id] && execSessions[S.id].tabId;
  return id != null ? chrome.tabs.get(id).catch(() => null) : null;
}

async function describeAction(name, args, tabId) {
  const label = async (ref) => (ref ? friendly((await chrome.runtime.sendMessage({ type: 'pilote:describe', tabId, ref })) || ref) : null);
  const quote = (t, n = 80) => `« ${short(String(t ?? ''), n)} »`;
  switch (name) {
    case 'click':
      return `${args.double ? 'double-cliquer' : args.button === 'right' ? 'faire un clic droit' : 'cliquer'} sur ${args.ref ? await label(args.ref) : `(${args.x}, ${args.y})`}`;
    case 'type':
      return `taper ${quote(args.text)} dans ${args.ref ? await label(args.ref) : 'le champ actif'}${args.submit ? ', puis Entrée' : ''}`;
    case 'press_key':
      return `appuyer sur ${args.keys}`;
    case 'select_option':
      return `choisir ${quote(args.value)} dans ${await label(args.ref)}`;
    case 'fill_form': {
      const lines = [];
      for (const f of (args.fields || []).slice(0, 12)) lines.push(`${await label(f.ref)} = ${quote(f.value, 60)}`);
      return `remplir ${(args.fields || []).length} champ(s) :\n${lines.join('\n')}`;
    }
    case 'upload_file': {
      const names = [];
      for (const id of args.file_ids || []) names.push((await fileGet(id))?.name || id);
      for (const p of args.paths || []) names.push(String(p).split(/[\\/]/).pop());
      return `déposer ${names.map((n) => `« ${n} »`).join(', ') || 'des fichiers'} dans ${await label(args.ref)}`;
    }
    case 'drag':
      return 'glisser un élément avec la souris';
    case 'run_js':
      return `exécuter du JavaScript : ${short(String(args.code || ''), 160)}`;
    default:
      return name;
  }
}

// Ask once per site (or connector) per task, unless always allowed.
async function permitted(S, key, what, where, signal) {
  if (settings.mode !== 'ask' || S.allowed.has(key) || (await allowedSites()).includes(key)) return true;
  const v = await choose(S, {
    cls: 'perm', q: `Mowu veut ${what}`, sub: where,
    buttons: [
      { label: 'Autoriser pour cette tâche', cls: 'primary', value: 'task', answer: `Autorisé (${key}) pour cette tâche` },
      { label: 'Toujours autoriser', value: 'always', answer: `${key} toujours autorisé` },
      { label: 'Refuser', cls: 'deny', value: null, answer: 'Refusé' },
    ],
  }, signal);
  if (v === 'task') S.allowed.add(key);
  if (v === 'always') await chrome.storage.local.set({ allowedSites: [...new Set([...(await allowedSites()), key])] });
  return !!v;
}

// A password box in the chat. onValue returns an error message, or null.
function secretBox(S, { q, sub, icon: name, placeholder = 'Tapez ici', submit = 'Remplir' }, signal, onValue) {
  return new Promise((resolve) => {
    const c = card(S, { cls: 'secret', q, sub, icon: name });
    const input = h('input', { type: 'password', autocomplete: 'off', placeholder, 'aria-label': placeholder });
    let finished = false;
    const finish = (value, shownAs) => {
      if (finished) return;
      finished = true;
      input.value = '';
      signal.removeEventListener('abort', onAbort);
      c.done(shownAs);
      resolve(value);
    };
    const form = h('form', { class: 'free' }, input, h('button', { type: 'submit', class: 'primary' }, submit),
      h('button', { type: 'button', class: 'skip', onclick: () => finish(null, 'Refusé') }, 'Refuser'));
    c.el.append(form);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!input.value) return;
      const err = await onValue(input.value);
      if (err) {
        input.value = '';
        c.el.querySelector('.err')?.remove();
        form.after(h('div', { class: 'err', role: 'alert' }, err));
        return;
      }
      finish(true, 'Fait');
    });
    const onAbort = () => finish(null, 'Interrompu');
    signal.addEventListener('abort', onAbort);
    input.focus();
  });
}

async function fillSecret(S, args, signal) {
  const tab = await agentTab(S, args);
  let label = '';
  const ok = await secretBox(S, {
    q: args.label || 'Valeur confidentielle',
    sub: 'Saisie sécurisée : Mowu la met directement dans la page, le modèle ne la voit jamais.',
  }, signal, async (value) => {
    const r = await chrome.runtime.sendMessage({ type: 'pilote:fill-secret', tabId: tab && tab.id, ref: args.ref, value });
    if (!r || !r.ok) return `Échec : ${r && r.error}`;
    label = r.label;
    return null;
  });
  return ok
    ? textResult(`L'utilisateur a rempli ${label} (valeur confidentielle, non communiquée).`)
    : textResult("L'utilisateur a refusé de saisir cette valeur.", true);
}

async function unlockVault(S, signal) {
  const state = await vaultState();
  if (state === 'open') return true;
  if (state === 'none') return false;
  return !!(await secretBox(S, {
    q: "Mowu a besoin de votre coffre d'identifiants", icon: 'key',
    sub: 'Mot de passe maître (il reste dans ce panneau ; le modèle ne le voit pas).',
    placeholder: 'Mot de passe maître', submit: 'Déverrouiller',
  }, signal, async (master) => {
    try {
      await vaultUnlock(master);
      return null;
    } catch (e) {
      return e.message;
    }
  }));
}

async function loginAccounts(S, args, signal) {
  if ((await vaultState()) === 'none') {
    return textResult("L'utilisateur n'a pas de coffre d'identifiants (il peut en créer un dans l'onglet Identifiants du panneau). Utilisez fill_secret pour un mot de passe.");
  }
  if (!(await unlockVault(S, signal))) return textResult("Le coffre n'a pas été déverrouillé.", true);
  const tab = await agentTab(S, args);
  const list = vaultAccounts();
  if (!list.length) return textResult("Le coffre est vide : l'utilisateur peut y ajouter des comptes (onglet Identifiants du panneau).");
  push(S, { k: 'notice', icon: 'key', text: 'Comptes du coffre consultés (noms et sites seulement).' });
  return textResult(list.map((a) => `- ${a.id} : « ${a.label} » — ${a.site}${tab && siteMatches(a.site, tab.url) ? ' (utilisable sur la page actuelle)' : ''}`).join('\n'));
}

async function login(S, args, signal) {
  if (!args.username_ref && !args.password_ref) return textResult('Donnez username_ref et/ou password_ref.', true);
  if (!(await unlockVault(S, signal))) return textResult("Le coffre n'a pas été déverrouillé.", true);
  const acc = vaultAccount(args.account);
  if (!acc) return textResult(`Compte ${args.account} introuvable : utilisez login_accounts.`, true);
  const tab = await agentTab(S, args);
  if (!tab || !siteMatches(acc.site, tab.url)) {
    return textResult(`Refusé : le compte « ${acc.label} » est réservé à ${acc.site} (en https), et la page est ${tab ? tab.url : 'inconnue'}. Mowu ne remplit jamais un identifiant sur un autre site.`, true);
  }
  const key = 'login:' + acc.id;
  if (!S.allowed.has(key)) {
    const v = await choose(S, {
      cls: 'perm', q: `Mowu veut se connecter avec le compte « ${acc.label} »`,
      sub: `sur ${new URL(tab.url).host} — identifiant et mot de passe tapés par Mowu, jamais montrés au modèle`,
      buttons: [
        { label: 'Autoriser', cls: 'primary', value: true, answer: 'Connexion autorisée' },
        { label: 'Refuser', cls: 'deny', value: false, answer: 'Refusé' },
      ],
    }, signal);
    if (!v) return textResult("L'utilisateur a refusé d'utiliser ce compte.", true);
    S.allowed.add(key);
  }
  const done = [];
  for (const [ref, value, what, passwordOnly] of [[args.username_ref, acc.username, 'identifiant', false], [args.password_ref, acc.password, 'mot de passe', true]]) {
    if (!ref) continue;
    const r = await chrome.runtime.sendMessage({ type: 'pilote:fill-secret', tabId: tab.id, ref, value, passwordOnly });
    if (!r || !r.ok) return textResult(`Échec pour le ${what} : ${r && r.error}`, true);
    done.push(what);
  }
  push(S, { k: 'notice', icon: 'key', text: `« ${acc.label} » : ${done.join(' et ')} rempli(s) par Mowu.` });
  return textResult(`${done.join(' et ')} du compte « ${acc.label} » rempli(s) (valeurs non communiquées). Le formulaire n'est pas envoyé : cliquez sur son bouton.`);
}

async function rememberTask(S, args, signal) {
  const name = String(args.name || 'Tâche').trim();
  const v = await choose(S, {
    cls: 'confirm', icon: 'star', q: `Enregistrer la tâche **${name}** ?\n\n${String(args.instructions || '')}`,
    buttons: [
      { label: 'Enregistrer', cls: 'primary', value: true, answer: 'Tâche enregistrée (dans Tâches)' },
      { label: 'Non', value: false, answer: 'Non enregistrée' },
    ],
  }, signal);
  if (!v) return textResult("L'utilisateur n'a pas voulu enregistrer cette tâche.");
  await taskSave({ name, prompt: args.instructions });
  return textResult(`Tâche « ${name} » enregistrée : l'utilisateur pourra la relancer depuis l'onglet Tâches du panneau.`);
}

// ---------------------------------------------------------------- files

function fileLine(f) {
  return `- ${f.id} : « ${f.name} » (${f.mime || 'type inconnu'}, ${humanSize(f.size)}, ${f.source || '?'}${f.path ? `, sur le disque : ${f.path}` : ''}${f.data ? '' : ', contenu non disponible'})`;
}

// Files the executor downloaded: into the library.
async function importFiles(list) {
  const out = [];
  for (const f of list || []) {
    let data = f.b64 != null ? fromBase64(f.b64, f.mime) : null;
    if (!data && f.url && /^https?:/.test(f.url)) {
      // A download started by a click: read it again, if the site allows it.
      data = await fetch(f.url, { credentials: 'include' }).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
    }
    out.push(await fileAdd({ name: f.name, mime: f.mime || (data && data.type), size: f.size || (data && data.size), data, path: f.path, url: f.url, source: 'téléchargé' }));
  }
  return out;
}

async function fileTool(S, name, args) {
  if (name === 'list_files') {
    const list = await fileList();
    return textResult(list.length ? list.map(fileLine).join('\n') : 'La bibliothèque est vide.');
  }
  if (name === 'read_file') {
    const f = await fileGet(args.id);
    if (!f) return textResult(`Fichier ${args.id} introuvable : utilisez list_files.`, true);
    return { content: await readForModel(f, { offset: Number(args.offset) || 0, provider: activeConfig(settings).kind }) };
  }
  if (name === 'create_file') {
    const fname = String(args.name || 'document.txt').trim();
    const mime = args.mime || mimeFor(fname);
    const f = await fileAdd({ name: fname, mime, data: new Blob([String(args.content ?? '')], { type: mime }), source: 'créé par Mowu' });
    push(S, { k: 'notice', icon: 'file', text: `Fichier créé : ${f.name} (dans Fichiers)` });
    return textResult(`Fichier créé : ${f.id} « ${f.name} » (${humanSize(f.size)}).`);
  }
  if (name === 'save_file') {
    const f = await fileGet(args.id);
    if (!f) return textResult(`Fichier ${args.id} introuvable.`, true);
    const r = await saveToDisk(f);
    if (r.ok) push(S, { k: 'notice', icon: 'download', text: `${f.name} enregistré dans ${r.path}` });
    return r.ok ? textResult(`Enregistré dans ${r.path}`) : textResult(`Échec : ${r.error}`, true);
  }
  return null;
}

export async function saveToDisk(f) {
  if (!f.data) return f.path ? { ok: true, path: f.path } : { ok: false, error: 'contenu non disponible' };
  const url = URL.createObjectURL(f.data);
  try {
    const r = await chrome.runtime.sendMessage({ type: 'pilote:save-download', url, filename: f.name });
    if (r && r.ok) {
      f.path = r.path;
      await fileUpdate(f);
    }
    return r || { ok: false, error: 'pas de réponse' };
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

// upload_file with library files: their bytes, or their paths on disk.
async function resolveUpload(args) {
  const ids = Array.isArray(args.file_ids) ? args.file_ids : [];
  if (!ids.length) return args;
  const files = [];
  for (const id of ids) {
    const f = await fileGet(id);
    if (!f) throw new Error(`Fichier ${id} introuvable : utilisez list_files.`);
    files.push(f);
  }
  const { file_ids, ...rest } = args;
  if (files.every((f) => f.data)) {
    const total = files.reduce((n, f) => n + f.data.size, 0);
    if (total > 25 * 1024 * 1024) throw new Error('Plus de 25 Mo de fichiers : déposez-les en plusieurs fois.');
    return { ...rest, files: await Promise.all(files.map(async (f) => ({ name: f.name, mime: f.mime, b64: toBase64(await f.data.arrayBuffer()) }))) };
  }
  if (files.every((f) => f.path)) return { ...rest, paths: [...(rest.paths || []), ...files.map((f) => f.path)] };
  throw new Error('Ces fichiers ne peuvent pas être déposés ensemble (certains sont seulement sur le disque) : déposez-les séparément.');
}

// ---------------------------------------------------------------- tools

async function callTool(S, name, args, signal) {
  args = args || {};
  try {
    // Plan mode: nothing is done on a site before the plan is approved.
    if (S.turnPlan && !S.planApproved && settings.mode === 'plan'
      && (ACTION_TOOLS.has(name) || name.includes('__') || name === 'login' || name === 'fill_secret')) {
      return textResult("Mode Planifier : rien n'est fait sur les sites avant l'accord de l'utilisateur. Proposez d'abord votre plan avec propose_plan.", true);
    }
    switch (name) {
      case 'ask_user': return await askUser(S, args, signal);
      case 'propose_plan': return await proposePlan(S, args, signal);
      case 'delegate': return await delegate(S, args, signal);
      case 'fill_secret': return await fillSecret(S, args, signal);
      case 'login_accounts': return await loginAccounts(S, args, signal);
      case 'login': return await login(S, args, signal);
      case 'remember_task': return await rememberTask(S, args, signal);
      case 'memory_save': {
        const m = await memoryAdd(args.text, S.title);
        const e = push(S, { k: 'notice', icon: 'memory', text: `Mémorisé : ${m.text}` });
        e.el?.append(' ', h('button', { type: 'button', class: 'link', onclick: async (ev) => { await memoryDelete(m.id); ev.target.replaceWith('(oublié)'); } }, 'Oublier'));
        return textResult(`Mémorisé (${m.id}).`);
      }
      case 'memory_forget':
        await memoryDelete(args.id);
        push(S, { k: 'notice', icon: 'memory', text: `Retiré de la mémoire : ${args.id}` });
        return textResult('Oublié.');
      case 'list_files': case 'read_file': case 'create_file': case 'save_file':
        return await fileTool(S, name, args);
    }

    // A connector's tool (MCP).
    if (name.includes('__')) {
      const t = (S.connectorTools || []).find((x) => x.name === name);
      const label = (t && (t.description.match(/^\[([^\]]+)\]/) || [])[1]) || name.split('__')[0];
      if (!(await permitted(S, `connecteur:${label}`, `utiliser l'outil « ${t ? t.toolName : name} » du connecteur ${label}`, short(JSON.stringify(args), 200), signal))) {
        return textResult("L'utilisateur a refusé cet outil. Ne le refaites pas : demandez-lui comment continuer.", true);
      }
      return await callConnectorTool(name, args);
    }

    if (ACTION_TOOLS.has(name) && settings.mode === 'ask') {
      const tab = await agentTab(S, args);
      if (tab) {
        let host;
        try {
          host = new URL(tab.url).host || tab.url;
        } catch {
          host = tab.url;
        }
        const what = await describeAction(name, args, tab.id);
        if (!(await permitted(S, host, what, `sur ${host}`, signal))) {
          return textResult("L'utilisateur a refusé cette action sur ce site. Ne la refaites pas : demandez-lui comment continuer.", true);
        }
      }
    }

    if (name === 'upload_file') args = await resolveUpload(args);

    const r = (await chrome.runtime.sendMessage({ type: 'pilote:tool', name, args, session: S.id }))
      || textResult('Erreur interne : pas de réponse.', true);
    if (r.files && r.files.length) {
      const added = await importFiles(r.files);
      delete r.files;
      r.content = [...(r.content || []), { type: 'text', text: `Ajouté aux fichiers de Mowu : ${added.map((f) => `${f.id} « ${f.name} »`).join(', ')}.` }];
      push(S, { k: 'notice', icon: 'download', text: `Téléchargé : ${added.map((f) => f.name).join(', ')} (dans Fichiers)` });
    }
    return r;
  } catch (e) {
    return textResult(`Erreur : ${e.message}`, true);
  }
}

// ---------------------------------------------------------------- turns

async function tabNote(S) {
  const tab = await activeTab();
  if (!tab || sessionIdOf(tab) !== S.id) return '';
  await joinTab(S, tab);
  const web = /^(https?|file):/.test(tab.url || '');
  return `[Onglet affiché à côté du panneau, votre onglet de travail : tabId ${tab.id} — ${tab.title || ''} — ${tab.url || 'nouvel onglet'}` +
    (web ? ']' : " (pas une page web : utilisez navigate pour y ouvrir un site)]");
}

async function runTurn(S, text, files = [], alreadyShown = false) {
  // Adaptive model: the tier that fits this request.
  const route = settings.adaptive !== false ? routeRequest(text, { files: files.length, plan: settings.mode === 'plan' }) : null;
  const cfg = route ? tierConfig(settings, route.tier) : activeConfig(settings);
  if (!alreadyShown) {
    push(S, { k: 'user', text, files: files.map((f) => f.name), ...(route ? { route: `${TIERS[route.tier]} · ${cfg.model} — ${route.why}` } : {}) });
  }
  S.ctrl = new AbortController();
  const signal = S.ctrl.signal;
  S.mood = null;
  S.turnPlan = settings.mode === 'plan';
  S.planApproved = false;
  setState(S, 'running');
  // Keeps the service worker awake during long model calls.
  const heartbeat = setInterval(() => setState(S, S.state), 25000);
  try {
    repairConvo(S.convo);
    const notes = [];
    if (S.resumed) notes.push("[Conversation reprise depuis l'historique : les onglets ont pu changer depuis. Vérifiez avec tabs_list avant d'agir.]");
    S.resumed = false;
    const tn = await tabNote(S);
    if (tn) notes.push(tn);
    if (files.length) {
      notes.push(`[Fichiers joints par l'utilisateur (bibliothèque de Mowu) :\n${files.map(fileLine).join('\n')}\nLisez-les avec read_file ; déposez-les dans une page avec upload_file (file_ids).]`);
    }
    S.convo.push({ role: 'user', text: [...notes, text].join('\n\n') });
    // Fewer tokens: earlier turns lose old screenshots and long results;
    // past the budget, the older turns become a summary.
    lightCompact(S.convo);
    if (estimateTokens(S.convo) > SUMMARY_BUDGET) {
      thinking(S, true);
      try {
        const r = await summarize(cfg, S.convo, { keepTurns: 2, signal });
        if (r) push(S, { k: 'notice', icon: 'compact', text: `Conversation compactée : ≈ ${kTokens(r.before)} → ${kTokens(r.after)} jetons (résumé des échanges plus anciens).` });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
      }
    }

    const conn = await connectorTools().catch((e) => ({ tools: [], errors: [{ connector: 'connecteurs', message: e.message }] }));
    S.connectorTools = conn.tools;
    for (const e of conn.errors || []) {
      push(S, { k: 'notice', icon: 'plug', text: `${e.message || e.connector}${e.needsAuth ? ' — connectez-le dans Connecteurs' : ''}` });
    }
    const tools = [
      ...toolDefs.filter((t) => t.name !== 'run_js' || settings.allowJs).map(withFileIds),
      ...PANEL_TOOLS,
      ...(S.turnPlan ? [PLAN_TOOL] : []),
      ...(settings.subAgents !== false ? [DELEGATE_TOOL] : []),
      ...conn.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    ];
    const rows = new Map();
    await runAgent({
      cfg,
      tabAccess: settings.tabAccess,
      mode: S.turnPlan ? 'plan' : settings.mode,
      memory: settings.memory !== false ? await memoryList() : [],
      habits: settings.learnHabits !== false ? habitsForPrompt(summarizeHabits(await habitsList())) : '',
      feedback: feedbackForPrompt(await feedbackList()),
      convo: S.convo,
      tools,
      maxSteps: settings.maxSteps,
      callTool: (name, args) => callTool(S, name, args, signal),
      signal,
      takeNotes: () => S.notes.splice(0),
      onEvent(ev) {
        if (ev.type === 'thinking') return thinking(S, true);
        if (ev.type === 'usage') {
          S.usage ||= { input: 0, cached: 0, output: 0 };
          S.usage.input += ev.usage.input;
          S.usage.cached += ev.usage.cached;
          S.usage.output += ev.usage.output;
          return;
        }
        thinking(S, false);
        if (ev.type === 'assistant') push(S, { k: 'assistant', text: ev.text });
        else if (ev.type === 'tool-start' && !SILENT_TOOLS.has(ev.call.name)) rows.set(ev.call.id, push(S, { k: 'tool', name: ev.call.name, args: ev.call.args }));
        else if (ev.type === 'tool-end' && rows.has(ev.call.id)) finishTool(S, rows.get(ev.call.id), ev.result);
        S.save();
      },
    });
    S.mood = 'ja';
    // Mowu reads its answer aloud: always, or when the request was dictated.
    const answer = [...S.log].reverse().find((x) => x.k === 'assistant');
    if (answer && (settings.voice === 'always' || (settings.voice === 'dictated' && S.dictated)) && S === shown) {
      speak(answer.text, dictationLang(settings.dictationLang));
    }
  } catch (e) {
    S.mood = 'ue';
    if (e.name === 'AbortError') push(S, { k: 'notice', icon: 'stop', text: 'Interrompu.' });
    else push(S, { k: 'error', text: e.message });
  } finally {
    clearInterval(heartbeat);
    thinking(S, false);
    S.ctrl = null;
    S.pendingAsk = null;
    setState(S, 'idle');
    await S.saveNow();
    if (!shown) renderDraft();
  }
  // Messages typed during the last step, after the agent had finished.
  if (S.notes.length) runTurn(S, S.notes.splice(0).join('\n'), [], true);
}

let dictated = false; // the message being written was dictated

async function send(text) {
  dictation.abort();
  stopSpeaking();
  text = String(text || '').trim();
  let S = shown;
  if (S && S.id === 'opencode') return;
  if (S && S.running) {
    if (!text) return;
    $('input').value = '';
    autoGrow();
    if (S.pendingAsk) return S.pendingAsk(text);
    push(S, { k: 'user', text });
    S.notes.push(text);
    push(S, { k: 'notice', icon: 'send', text: "Message transmis à l'agent à sa prochaine étape." });
    return;
  }
  if (!text && !attachments.length) return;
  if (!configured()) {
    setView('settings');
    $('saved').textContent = 'Choisissez un fournisseur, une clé API et un modèle.';
    return;
  }
  $('input').value = '';
  autoGrow();
  const files = (await Promise.all(attachments.splice(0).map((f) => fileGet(f.id)))).filter(Boolean);
  renderAttachments();
  if (!S) {
    const tab = await activeTab();
    if (!tab) return;
    S = await newSession(text || files.map((f) => f.name).join(', '), tab);
    if (settings.learnHabits !== false) recordHabit({ text: text || files.map((f) => f.name).join(', '), url: tab.url });
  }
  S.dictated = dictated;
  dictated = false;
  runTurn(S, text || 'Voici des fichiers.', files);
}

// A saved task: in a new session, on this tab if it is free, else a new tab.
export async function runSavedTask(t) {
  setView('chat');
  if (!configured()) return setView('settings');
  let tab = await activeTab();
  if (!tab || sessionIdOf(tab)) tab = await chrome.tabs.create({ windowId, active: true });
  const S = await newSession(t.name, tab);
  if (settings.learnHabits !== false) recordHabit({ text: t.name, url: tab.url, task: t.name });
  runTurn(S, `Tâche enregistrée « ${t.name} » :\n\n${t.prompt}`);
}

// ---------------------------------------------------------------- attachments

function renderAttachments() {
  const box = $('attached');
  box.replaceChildren(...attachments.map((f) => fileChip(f.name, () => { attachments = attachments.filter((x) => x !== f); renderAttachments(); })));
  box.hidden = !attachments.length;
}

// The message box grows with its text (up to 40 % of the panel).
function autoGrow() {
  const i = $('input');
  i.style.height = 'auto';
  i.style.height = `${Math.min(i.scrollHeight, Math.round(innerHeight * 0.4))}px`;
}

export async function addFilesFromComputer(list) {
  const added = [];
  for (const file of list) {
    added.push(await fileAdd({ name: file.name, mime: file.type, size: file.size, data: file, source: "joint depuis l'ordinateur" }));
  }
  return added;
}

// ---------------------------------------------------------------- what the other screens use

export const app = {
  openSession: focusSession,
  runSavedTask,
  addFilesFromComputer,
  saveToDisk,
  setView,
  isRunning: (id) => !!(live.get(id) && live.get(id).running),
  attach(f) {
    if (!attachments.some((x) => x.id === f.id)) attachments.push({ id: f.id, name: f.name });
    renderAttachments();
    setView('chat');
  },
  async forget(id) {
    const S = live.get(id);
    if (S) {
      if (S.running) S.ctrl.abort();
      S.el.remove();
      live.delete(id);
      if (shown === S) show(null);
    }
    delete execSessions[id];
    await chrome.runtime.sendMessage({ type: 'pilote:forget-session', session: id }).catch(() => {});
  },
};

// ---------------------------------------------------------------- dictation

let dictation = { abort() {}, stop() {}, start() {}, toggle() {}, listening: false };
let barNote = null; // timer of a short note shown in the listening strip

// The strip above the message box: Mowu listening, or a short note from him.
function listenBar(pose, ...content) {
  const bar = $('listenBar');
  bar.replaceChildren(mowuHead(26, { pose }), ...content);
  bar.hidden = false;
}

function listenNote(text, pose, ms = 7000) {
  clearTimeout(barNote);
  listenBar(pose, h('span', {}, text));
  barNote = setTimeout(() => { barNote = null; if (!dictation.listening) $('listenBar').hidden = true; }, ms);
}

function setupDictation() {
  const mic = $('mic');
  if (!dictationSupported()) {
    mic.hidden = true;
    return;
  }
  dictation = createDictation({
    input: $('input'),
    getLang: () => settings.dictationLang,
    ui: {
      setListening(on, info = {}) {
        mic.classList.toggle('listening', on);
        mic.setAttribute('aria-pressed', String(on));
        mic.setAttribute('aria-label', on ? 'Arrêter la dictée' : 'Dicter');
        mic.title = on ? 'Arrêter la dictée (Échap)' : 'Dicter votre demande';
        document.querySelector('.composer-box').classList.toggle('listening', on);
        if (on) {
          clearTimeout(barNote);
          barNote = null;
          listenBar('ki', h('span', {}, h('b', {}, 'Je vous écoute…'), info.local ? ' (sur cet ordinateur)' : ' Touchez le micro pour arrêter.'),
            h('span', { class: 'lvl', 'aria-hidden': 'true' }, h('i'), h('i'), h('i'), h('i')));
        } else if (!barNote) $('listenBar').hidden = true;
      },
      notice: (text, ic) => listenNote(text, ic === 'info' ? 'ka' : 'ue'),
      onFinal() {
        dictated = true;
        if (settings.dictationAutoSend) send($('input').value);
        else $('input').focus();
      },
      async askPermission(state) {
        listenNote(state === 'denied'
          ? "Le micro est bloqué pour moi : l'onglet qui s'ouvre explique comment l'autoriser."
          : "Autorisez le micro dans l'onglet qui vient de s'ouvrir, et je vous écoute.", 'ka', 12000);
        await chrome.tabs.create({ windowId, active: true, url: chrome.runtime.getURL('sidepanel/mic.html') });
      },
    },
  });
  mic.addEventListener('click', () => dictation.toggle());
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dictation.listening) {
      e.preventDefault();
      dictation.stop();
    }
  });
}

// ---------------------------------------------------------------- wiring

async function init() {
  hydrateIcons();
  $('brand').prepend(mowuHead(26));
  $('chatMowu').append(headMowu);
  // ?window=ID: the window this panel follows when it is opened as a page (tests).
  windowId = Number(new URLSearchParams(location.search).get('window')) || (await chrome.windows.getCurrent()).id;
  await loadSettings();
  toolDefs = await (await fetch(chrome.runtime.getURL('tool-defs.json'))).json();
  updateModelLabel();

  const { bridgeStatus, sessions } = await chrome.storage.session.get(['bridgeStatus', 'sessions']);
  execSessions = sessions || {};
  // Tasks that were running when the panel closed are stopped.
  for (const [id, x] of Object.entries(execSessions)) {
    if (id !== 'opencode' && x.state && x.state !== 'idle') chrome.runtime.sendMessage({ type: 'pilote:session', session: id, state: 'idle' }).catch(() => {});
  }
  showBridge(bridgeStatus);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    if (changes.bridgeStatus) showBridge(changes.bridgeStatus.newValue);
    if (changes.sessions) {
      const before = JSON.stringify(Object.entries(execSessions).map(([k, v]) => [k, v.groupId]));
      execSessions = changes.sessions.newValue || {};
      if (JSON.stringify(Object.entries(execSessions).map(([k, v]) => [k, v.groupId])) !== before) follow();
    }
  });

  chrome.tabs.onActivated.addListener((info) => { if (info.windowId === windowId) follow(); });
  chrome.tabs.onUpdated.addListener((_id, info, tab) => {
    if (tab.windowId === windowId && tab.active && (info.title || info.groupId !== undefined || info.status === 'complete')) follow();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    // The microphone was just allowed (mic.html): start listening.
    if (msg && msg.type === 'pilote:mic-ready') {
      setView('chat');
      dictation.start();
      return;
    }
    if (msg && msg.type === 'pilote:stop') {
      for (const id of msg.sessions || []) {
        const S = live.get(id);
        if (S && S.running) {
          S.ctrl.abort();
          push(S, { k: 'notice', icon: 'stop', text: 'Arrêté depuis la page (bouton Arrêter).' });
        }
      }
      return;
    }
    // What OpenCode does through the MCP bridge.
    if (msg && msg.type === 'pilote:activity') {
      const S = opencodeSession();
      const key = 'mcp-' + msg.id;
      S.rows ||= new Map();
      if (msg.phase === 'start') {
        S.rows.set(key, push(S, { k: 'tool', name: msg.tool, args: msg.args, mcp: true }));
      } else if (S.rows.has(key)) {
        finishTool(S, S.rows.get(key), { isError: msg.isError, content: [] });
        S.rows.delete(key);
      }
    }
  });

  $('input').addEventListener('input', autoGrow);
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    send($('input').value);
  });
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send($('input').value);
    }
  });
  $('stop').addEventListener('click', () => shown && shown.ctrl && shown.ctrl.abort());
  $('attach').addEventListener('click', () => $('attachInput').click());
  $('attachInput').addEventListener('change', async () => {
    const added = await addFilesFromComputer([...$('attachInput').files]);
    $('attachInput').value = '';
    for (const f of added) attachments.push({ id: f.id, name: f.name });
    renderAttachments();
  });
  // Files dropped on the panel are attached.
  document.addEventListener('dragover', (e) => {
    e.preventDefault();
    if ([...e.dataTransfer.types].includes('Files')) document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    if (!e.dataTransfer.files.length) return;
    const added = await addFilesFromComputer([...e.dataTransfer.files]);
    for (const f of added) attachments.push({ id: f.id, name: f.name });
    renderAttachments();
  });
  $('saveTask').addEventListener('click', () => send(
    "Enregistre ce que nous venons de faire comme tâche réutilisable avec remember_task : une consigne complète et autonome (sites, étapes, vérifications, ce qu'il faut me demander), sans données personnelles inutiles.",
  ));
  $('newTask').addEventListener('click', async () => {
    setView('chat');
    await chrome.tabs.create({ windowId, active: true });
  });
  for (const b of document.querySelectorAll('#nav button')) b.addEventListener('click', () => setView(b.dataset.view));
  $('modelBtn').addEventListener('click', () => setView('settings'));
  $('brand').addEventListener('click', () => setView('help'));
  renderMode();
  $('modeBtn').addEventListener('click', () => toggleModeMenu());
  $('modeMenu').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { toggleModeMenu(false); $('modeBtn').focus(); }
  });
  document.addEventListener('click', (e) => {
    if (!$('modeMenu').hidden && !e.target.closest('#modeMenu, #modeBtn')) toggleModeMenu(false);
  });
  // Maj+Tab in the message box: next mode (as in Claude).
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      setMode(MODE_ORDER[(MODE_ORDER.indexOf(settings.mode) + 1) % MODE_ORDER.length]);
    }
  });
  $('helpBtn').addEventListener('click', () => setView('help'));
  setupDictation();
  $('pane').addEventListener('connectors-changed', () => {});
  $('forgetSites').addEventListener('click', async () => {
    await chrome.storage.local.remove('allowedSites');
    showAllowedSites();
  });
  $('saveSettings').addEventListener('click', saveSettingsFromForm);
  $('compactBtn').addEventListener('click', () => compactNow(shown));
  $('forgetHabits').addEventListener('click', async () => {
    await habitsClear();
    showHabitsInfo();
  });
  // Your data, for another agent: export (JSON or Markdown brief), import.
  const download = (name, type, text) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  const day = () => new Date().toISOString().slice(0, 10);
  $('exportJson').addEventListener('click', async () => {
    const p = await exportProfile();
    download(`mowu-profil-${day()}.json`, 'application/json', JSON.stringify(p, null, 2));
    $('dataInfo').textContent = `Exporté : ${p.memory.length} souvenirs, ${p.saved_tasks.length} tâches, ${p.habits.events.length} habitudes, ${p.conversations.length} conversations.`;
  });
  $('exportMd').addEventListener('click', async () => {
    const p = await exportProfile();
    download(`mowu-profil-${day()}.md`, 'text/markdown', profileToMarkdown(p));
    $('dataInfo').textContent = 'Brief exporté : donnez-le à un autre agent ou LLM comme contexte.';
  });
  $('importProfile').addEventListener('click', () => $('importInput').click());
  $('importInput').addEventListener('change', async () => {
    const file = $('importInput').files[0];
    $('importInput').value = '';
    if (!file) return;
    try {
      const got = await importProfile(JSON.parse(await file.text()));
      await loadSettings();
      fillSettingsForm();
      renderMode();
      $('dataInfo').textContent = `Importé : ${got.memory} souvenirs, ${got.tasks} tâches, ${got.sites} sites autorisés, ${got.habits} habitudes, ${got.connectors} connecteurs (à reconnecter), ${got.conversations} conversations.`;
    } catch (e) {
      $('dataInfo').textContent = `Import impossible : ${e instanceof SyntaxError ? "le fichier n'est pas du JSON" : e.message}`;
    }
  });
  $('provider').addEventListener('change', () => {
    rememberProviderFields();
    fillProvider($('provider').value);
  });
  $('loadModels').addEventListener('click', async () => {
    const btn = $('loadModels');
    btn.disabled = true;
    try {
      rememberProviderFields();
      const models = await listModels(activeConfig({ ...settings, provider: editingProvider }));
      $('modelList').innerHTML = '';
      for (const m of models) $('modelList').append(new Option(m, m));
      $('saved').textContent = `${models.length} modèles trouvés : cliquez dans le champ Modèle.`;
    } catch (e) {
      $('saved').textContent = 'Erreur : ' + e.message;
    } finally {
      btn.disabled = false;
    }
  });

  follow();
  setView(configured() ? 'chat' : 'settings');
}

init();
