// Runs the browser tools. Used by the side panel (any model) and by the MCP
// bridge (OpenCode). Every tool returns MCP-style results:
//   { content: [{ type: 'text', text } | { type: 'image', data, mimeType }], isError? }
//
// Several tasks can run at once. Each one is a "session" with its own
// container, a tab group of its own (the tab the user started from and the
// tabs it opens), its own current tab, its own blue-violet frame and Stop button.
// The side panel names a session per conversation; OpenCode has one too.
// Tab access is a setting:
//  - "all" (default): the agent may also read and use the user's other tabs,
//    switch between tabs and manage tab groups (not the tabs of another task
//    that is running);
//  - "group": the agent only sees the tabs of its own group.

import { pageDom } from './page-dom.js';
import { pageOverlay } from './overlay.js';

const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const STATE_COLOR = { running: 'blue', waiting: 'yellow', idle: 'grey' }; // blue: Mowu's colour
export const OPENCODE = 'opencode';

class ToolError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const clipStr = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { allowJs: false, bridgeEnabled: true, bridgePort: 17345, tabAccess: 'all', ...(settings || {}) };
}

async function accessMode() {
  return (await getSettings()).tabAccess === 'group' ? 'group' : 'all';
}

// ---------------------------------------------------------------- sessions

// What survives a service-worker restart lives in chrome.storage.session
// ("sessions"): title, groupId, current tab, tabs opened, state. The frame's
// timers and the Stop deadline are kept in memory only.
const sessions = new Map(); // id -> { id, title, groupId, tabId, opened[], state, glowTab, lit, timer, haltUntil }
let loaded = null;

function load() {
  loaded ||= chrome.storage.session.get('sessions').then(({ sessions: saved }) => {
    for (const [id, v] of Object.entries(saved || {})) if (!sessions.has(id)) sessions.set(id, { ...fresh(id), ...v });
  });
  return loaded;
}

function fresh(id) {
  return {
    id, title: id === OPENCODE ? 'OpenCode' : 'Mowu', groupId: null, tabId: null, opened: [], state: 'idle',
    glowTab: null, lit: false, timer: null, haltUntil: 0,
  };
}

let saveQueue = Promise.resolve();
function persist() {
  saveQueue = saveQueue.then(() => {
    const out = {};
    for (const [id, x] of sessions) {
      out[id] = { title: x.title, groupId: x.groupId, tabId: x.tabId, opened: x.opened, state: x.state };
    }
    return chrome.storage.session.set({ sessions: out });
  });
  return saveQueue;
}

async function session(id = OPENCODE) {
  await load();
  if (!sessions.has(id)) {
    sessions.set(id, fresh(id));
    persist();
  }
  return sessions.get(id);
}

// The session whose container holds this tab group.
function ownerOfGroup(groupId) {
  if (groupId == null || groupId === -1) return null;
  for (const x of sessions.values()) if (x.groupId === groupId) return x;
  return null;
}

const busy = (x) => x.state === 'running' || x.state === 'waiting' || x.lit;

// Group title: "✦ " + the task's name, so the user can tell Mowu's groups apart.
const groupTitle = (S) => `✦ ${clipStr(S.title || 'Mowu', 24)}`;

async function liveGroup(S) {
  if (S.groupId == null) return null;
  const g = await chrome.tabGroups.get(S.groupId).catch(() => null);
  if (!g) {
    S.groupId = null;
    persist();
  }
  return g;
}

// The session's container: its own tab group, created around this tab if needed.
async function joinGroup(S, tab) {
  const g = await liveGroup(S);
  if (g && tab.groupId === g.id) return g;
  if (g && g.windowId === tab.windowId) {
    await chrome.tabs.group({ groupId: g.id, tabIds: [tab.id] });
    return chrome.tabGroups.get(g.id);
  }
  // No group yet (or it is in another window): a new one around this tab.
  const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  S.groupId = groupId;
  persist();
  return chrome.tabGroups.update(groupId, { title: groupTitle(S), color: STATE_COLOR[S.state] || 'grey' });
}

async function paint(S) {
  const g = await liveGroup(S);
  if (!g) return;
  const color = S.lit || S.state !== 'idle' ? STATE_COLOR[S.state === 'idle' ? 'running' : S.state] : 'grey';
  const title = groupTitle(S);
  if (g.color !== color || g.title !== title) await chrome.tabGroups.update(g.id, { color, title }).catch(() => {});
}

// Called by the side panel when the user sends a message: the tab they are
// looking at becomes the session's tab and joins (or starts) its container.
export async function shareTab(tabId, sessionId, title) {
  const S = await session(sessionId);
  if (title) S.title = title;
  const tab = await chrome.tabs.get(tabId);
  const owner = ownerOfGroup(tab.groupId);
  if (owner && owner !== S && busy(owner)) {
    throw new ToolError(`Cet onglet appartient à une autre tâche en cours (« ${owner.title} »).`);
  }
  const g = await joinGroup(S, tab);
  S.tabId = tabId;
  persist();
  await paint(S);
  return { groupId: g.id };
}

// The side panel tells each session's state: running, waiting (a question is
// open), idle. Also renames it.
export async function setSession(sessionId, { state, title } = {}) {
  const S = await session(sessionId);
  if (title) S.title = title;
  if (state) S.state = state;
  persist();
  clearTimeout(S.timer);
  if (S.state === 'idle') await glowOff(S);
  else if (S.glowTab != null) await overlay(S.glowTab, 'on');
  await paint(S);
  return { groupId: S.groupId };
}

// A conversation deleted from the history: forget its container (the tabs stay).
export async function forgetSession(sessionId) {
  await load();
  const S = sessions.get(sessionId);
  if (!S) return;
  await glowOff(S);
  sessions.delete(sessionId);
  persist();
}

// Tabs the session opened (it may close them; the user's tabs it leaves alone).
function rememberOpened(S, tabId) {
  if (!S.opened.includes(tabId)) {
    S.opened.push(tabId);
    persist();
  }
}

// Pop-ups and links opened in a new tab from a task's tab join its container.
// Chrome usually puts such a tab in its opener's group already.
chrome.tabs.onCreated.addListener(async (tab) => {
  await load();
  let groupId = tab.groupId;
  if (groupId === -1 && tab.openerTabId != null) {
    const opener = await chrome.tabs.get(tab.openerTabId).catch(() => null);
    groupId = opener ? opener.groupId : -1;
  }
  const S = ownerOfGroup(groupId);
  if (!S || !busy(S)) return;
  rememberOpened(S, tab.id);
  if (tab.groupId !== groupId) await chrome.tabs.group({ groupId, tabIds: [tab.id] }).catch(() => {});
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await load();
  for (const S of sessions.values()) {
    if (S.opened.includes(tabId)) S.opened = S.opened.filter((id) => id !== tabId);
    if (S.glowTab === tabId) S.glowTab = null;
    if (S.tabId === tabId) S.tabId = null;
  }
  persist();
});

// ---------------------------------------------------------------- what the user sees

// While a session works on a tab, the page has a blue-violet frame (Mowu's colour), a
// "don't use this window" banner with a Stop button, and Mowu's cursor.
// It stays on while a side-panel task runs; for MCP calls (no task
// boundaries) it goes away after a quiet period.
async function overlay(tabId, cmd, args) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: pageOverlay, args: [cmd, args || {}] });
  } catch {
    // chrome:// pages, closed tab, page navigating: nothing to draw on.
  }
}

async function setGlow(S, tabId) {
  if (S.glowTab !== tabId) {
    if (S.glowTab != null) overlay(S.glowTab, 'off');
    S.glowTab = tabId;
  }
  await overlay(tabId, 'on');
  if (!S.lit) {
    S.lit = true;
    await paint(S);
  }
  clearTimeout(S.timer);
  if (S.state === 'idle') S.timer = setTimeout(() => glowOff(S), 15000);
}

async function glowOff(S) {
  clearTimeout(S.timer);
  const tabId = S.glowTab;
  S.glowTab = null;
  if (tabId != null) await overlay(tabId, 'off');
  if (S.lit) {
    S.lit = false;
    await paint(S);
  }
}

// The banner's Stop button, in a page: stop the session working there, and
// refuse its next calls for a moment. Returns the session's id.
export async function userStop(tabId) {
  await load();
  const hits = [...sessions.values()].filter((S) => S.glowTab === tabId || (tabId == null && S.lit));
  for (const S of hits) {
    S.haltUntil = Date.now() + 8000;
    S.state = 'idle';
    await glowOff(S);
  }
  persist();
  return hits.map((S) => S.id);
}

// A page that navigates loses its frame: draw it again.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'complete') return;
  for (const S of sessions.values()) if (S.glowTab === tabId) overlay(tabId, 'on');
});

async function showCursor(tabId, x, y) {
  await overlay(tabId, 'cursor', { x, y });
  await sleep(240); // let the user see where it goes
}

// ---------------------------------------------------------------- tabs

// The tabs the session may use, according to the setting.
async function allowedTabs(S) {
  if ((await accessMode()) === 'group') {
    const g = await liveGroup(S);
    return g ? chrome.tabs.query({ groupId: g.id }) : [];
  }
  return chrome.tabs.query({ windowType: 'normal' });
}

async function lastFocusedWindow() {
  return chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
}

function otherTask(S, tab) {
  const owner = ownerOfGroup(tab.groupId);
  return owner && owner !== S && busy(owner) ? owner : null;
}

async function resolveTab(S, tabId, { light = true } = {}) {
  const t = await findTab(S, tabId);
  if (light) await setGlow(S, t.id);
  return t;
}

async function findTab(S, tabId) {
  const mode = await accessMode();
  const tabs = await allowedTabs(S);
  let t;
  if (tabId != null) {
    t = tabs.find((x) => x.id === tabId);
    if (!t) {
      throw new ToolError(mode === 'group'
        ? `L'onglet ${tabId} n'est pas dans le groupe de cette tâche (l'utilisateur a limité l'agent à ce groupe). Utilisez tabs_list ou tab_open.`
        : `Onglet ${tabId} introuvable (fermé ?). Utilisez tabs_list.`);
    }
  } else {
    t = tabs.find((x) => x.id === S.tabId);
    if (!t) {
      // Fall back on the tab the user is looking at.
      const win = await lastFocusedWindow();
      t = tabs.find((x) => x.active && win && x.windowId === win.id) || tabs.find((x) => x.active) || tabs[0];
    }
    if (!t) {
      throw new ToolError(mode === 'group'
        ? "Aucun onglet dans le groupe de cette tâche. Utilisez tab_open (l'utilisateur peut aussi glisser un onglet dans ce groupe)."
        : 'Aucun onglet ouvert. Utilisez tab_open.');
    }
  }
  const other = otherTask(S, t);
  if (other) {
    throw new ToolError(`L'onglet ${t.id} appartient à une autre tâche de Mowu en cours (« ${other.title} ») : n'y touchez pas. Utilisez tab_open.`);
  }
  if (t.id !== S.tabId) {
    S.tabId = t.id;
    persist();
  }
  return t;
}

// Put tabs in a group: groupId, or the group with this title (created if needed).
async function putInGroup(tabIds, { groupId, title, color }) {
  if (color && !GROUP_COLORS.includes(color)) throw new ToolError(`Couleur inconnue : ${color} (${GROUP_COLORS.join(', ')})`);
  const first = await chrome.tabs.get(tabIds[0]);
  let gid = groupId;
  if (gid == null && title) {
    const want = title.trim().toLowerCase();
    const same = (await chrome.tabGroups.query({})).filter((g) => (g.title || '').trim().toLowerCase() === want);
    const g = same.find((x) => x.windowId === first.windowId) || same[0];
    if (g) gid = g.id;
  }
  if (gid != null) {
    await chrome.tabs.group({ groupId: gid, tabIds });
  } else {
    gid = await chrome.tabs.group({ tabIds, createProperties: { windowId: first.windowId } });
  }
  const update = {};
  if (title) update.title = title;
  if (color) update.color = color;
  if (Object.keys(update).length) await chrome.tabGroups.update(gid, update);
  return chrome.tabGroups.get(gid);
}

async function requireAllTabs() {
  if ((await accessMode()) === 'group') {
    throw new ToolError("Indisponible : l'utilisateur a limité l'agent au groupe de sa tâche dans les réglages de Mowu.");
  }
}

async function checkTabIds(S, tabIds) {
  if (!Array.isArray(tabIds) || !tabIds.length) throw new ToolError('Donnez au moins un tabId.');
  const tabs = await allowedTabs(S);
  const allowed = new Set(tabs.map((t) => t.id));
  const missing = tabIds.filter((id) => !allowed.has(id));
  if (missing.length) throw new ToolError(`Onglet(s) introuvable(s) : ${missing.join(', ')}. Utilisez tabs_list.`);
  for (const t of tabs.filter((x) => tabIds.includes(x.id))) {
    const other = otherTask(S, t);
    if (other) throw new ToolError(`L'onglet ${t.id} appartient à une autre tâche de Mowu en cours (« ${other.title} »).`);
  }
}

function normalizeUrl(url) {
  const u = String(url || '').trim();
  if (!u) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (/^localhost(:\d+)?(\/|$)/.test(u) || /^127\.0\.0\.1/.test(u)) return 'http://' + u;
  return 'https://' + u;
}

function waitForLoad(tabId, timeout = 15000) {
  return new Promise((resolve) => {
    let done = false;
    let sawLoading = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      clearTimeout(noNav);
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) finish();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(finish, timeout);
    // Same-document navigations (#hash, pushState) never report "loading".
    const noNav = setTimeout(() => { if (!sawLoading) finish(); }, 1500);
  });
}

async function tabSummary(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return `Onglet ${tabId} : ${tab.title || '(sans titre)'} — ${tab.url || tab.pendingUrl || ''}`;
}

// ---------------------------------------------------------------- page access

async function dom(tabId, action, args = {}) {
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId }, func: pageDom, args: [action, args] });
  } catch (e) {
    throw new ToolError(`Impossible de lire cette page (${e.message}). Les pages chrome:// et le Chrome Web Store sont protégées.`);
  }
  const res = results && results[0] && results[0].result;
  if (res && typeof res === 'object' && res.__error) throw new ToolError(res.__error);
  return res;
}

// chrome.debugger gives trusted input events (real clicks and keystrokes)
// and screenshots. Chrome shows a banner while it is attached.
const attached = new Set();
const detachTimers = new Map();

chrome.debugger.onDetach.addListener((source) => attached.delete(source.tabId));

async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(e.message)) {
      throw new ToolError(`Impossible de piloter cet onglet : ${e.message}`);
    }
  }
  attached.add(tabId);
  await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
}

// alert / confirm / prompt / "leave this page?" would freeze the page and the
// agent: accept them, and tell the model in the next tool result.
const dialogNotes = [];
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.javascriptDialogOpening') return;
  dialogNotes.push(`${params.type} « ${String(params.message || '').slice(0, 300)} »`);
  chrome.debugger.sendCommand(source, 'Page.handleJavaScriptDialog', { accept: true, promptText: params.defaultPrompt || '' })
    .catch(() => {});
});

async function cdp(tabId, method, params = {}) {
  if (!attached.has(tabId)) await attach(tabId);
  clearTimeout(detachTimers.get(tabId));
  detachTimers.set(tabId, setTimeout(() => {
    attached.delete(tabId);
    chrome.debugger.detach({ tabId }).catch(() => {});
  }, 120000));
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params);
  } catch (e) {
    if (/not attached/i.test(e.message)) {
      attached.delete(tabId);
      await attach(tabId);
      return chrome.debugger.sendCommand({ tabId }, method, params);
    }
    throw new ToolError(`${method} : ${e.message}`);
  }
}

export async function detachAll() {
  for (const tabId of attached) await chrome.debugger.detach({ tabId }).catch(() => {});
  attached.clear();
}

async function mouseClick(tabId, x, y, button = 'left', clicks = 1) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let i = 1; i <= clicks; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i });
  }
}

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], tab: ['Tab', 'Tab', 9], backspace: ['Backspace', 'Backspace', 8],
  escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], delete: ['Delete', 'Delete', 46],
  space: [' ', 'Space', 32, ' '], arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  up: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40], left: ['ArrowLeft', 'ArrowLeft', 37],
  right: ['ArrowRight', 'ArrowRight', 39], home: ['Home', 'Home', 36], end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34],
};
const MODIFIERS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
// Editing shortcuts need a CDP "command" to work on macOS.
const COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo', y: 'redo' };

async function pressKeys(tabId, keys) {
  for (const combo of String(keys).trim().split(/\s+/).filter(Boolean)) {
    const parts = combo.split('+');
    const keyName = parts.pop();
    let modifiers = 0;
    for (const m of parts) {
      const bit = MODIFIERS[m.toLowerCase()];
      if (!bit) throw new ToolError(`Modificateur inconnu : ${m}`);
      modifiers |= bit;
    }
    let key, code, vk, txt;
    const special = KEYS[keyName.toLowerCase()];
    if (special) {
      [key, code, vk, txt] = special;
    } else if (/^f([1-9]|1[0-2])$/i.test(keyName)) {
      key = code = keyName.toUpperCase();
      vk = 111 + Number(keyName.slice(1));
    } else if (keyName.length === 1) {
      key = keyName;
      const up = keyName.toUpperCase();
      code = /[a-z]/i.test(keyName) ? 'Key' + up : /\d/.test(keyName) ? 'Digit' + keyName : '';
      vk = up.charCodeAt(0);
      txt = keyName;
    } else {
      throw new ToolError(`Touche inconnue : ${keyName}`);
    }
    const withText = txt && !(modifiers & (2 | 4 | 1));
    const down = { type: withText ? 'keyDown' : 'rawKeyDown', modifiers, key, code, windowsVirtualKeyCode: vk };
    if (withText) down.text = down.unmodifiedText = txt;
    const command = (modifiers & (2 | 4)) && COMMANDS[keyName.toLowerCase()];
    if (command) down.commands = [command];
    await cdp(tabId, 'Input.dispatchKeyEvent', down);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key, code, windowsVirtualKeyCode: vk });
  }
}

// After an action that may navigate, wait for the new page.
async function settle(tabId) {
  await sleep(350);
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.status === 'loading') {
    await new Promise((resolve) => {
      const onUpdated = (id, info) => {
        if (id === tabId && info.status === 'complete') done();
      };
      const timer = setTimeout(() => done(), 10000);
      function done() {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        clearTimeout(timer);
        resolve();
      }
      chrome.tabs.onUpdated.addListener(onUpdated);
    });
  }
}

// ---------------------------------------------------------------- screenshots

const shotScale = new Map(); // tabId -> image pixels per CSS pixel

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function screenshot(tabId) {
  const tab = await chrome.tabs.get(tabId);
  // A background tab is not drawn: show it for the capture, then put the
  // user's tab back.
  let previous = null;
  if (!tab.active) {
    [previous] = await chrome.tabs.query({ windowId: tab.windowId, active: true });
    await chrome.tabs.update(tabId, { active: true });
    await sleep(300);
  }
  const info = await dom(tabId, 'info');
  await overlay(tabId, 'hide');
  let data;
  try {
    ({ data } = await cdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 85 }));
  } finally {
    await overlay(tabId, 'show');
    if (previous) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
  }
  const blob = await (await fetch('data:image/jpeg;base64,' + data)).blob();
  const bitmap = await createImageBitmap(blob);
  const width = Math.min(info.vw, 1280);
  const height = Math.round(bitmap.height * (width / bitmap.width));
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
  shotScale.set(tabId, width / info.vw);
  return {
    content: [
      { type: 'image', data: toBase64(await out.arrayBuffer()), mimeType: 'image/jpeg' },
      { type: 'text', text: `Capture ${width}×${height} de « ${info.title} » (${info.url}). Les coordonnées de cette image peuvent être passées à click(x, y).` },
    ],
  };
}

// ---------------------------------------------------------------- downloads

// A download that starts while a session acts (a click on "Télécharger") is
// reported in that session's next tool result, with the file's path.
let lastActor = { S: null, at: 0 };
const pendingDownloads = new Map(); // downloadId -> session

chrome.downloads.onCreated.addListener((item) => {
  if (lastActor.S && Date.now() - lastActor.at < 15000 && !ownDownloads.has(item.id)) pendingDownloads.set(item.id, lastActor.S);
});

chrome.downloads.onChanged.addListener(async (delta) => {
  const S = pendingDownloads.get(delta.id);
  if (!S || !delta.state || delta.state.current === 'in_progress') return;
  pendingDownloads.delete(delta.id);
  if (ownDownloads.has(delta.id)) return;
  const [item] = await chrome.downloads.search({ id: delta.id });
  if (!item) return;
  if (item.state === 'complete') {
    (S.downloads ||= []).push(fileOfDownload(item));
  } else {
    (S.notes ||= []).push(`Téléchargement interrompu : ${item.filename || item.url} (${item.error || item.state}).`);
  }
});

const baseName = (p) => String(p || '').split(/[\\/]/).pop();
const fileOfDownload = (item) => ({
  name: baseName(item.filename), path: item.filename, mime: item.mime || '', size: item.fileSize || item.totalBytes || 0, url: item.finalUrl || item.url,
});

// Downloads Mowu starts itself (download_file, save_file).
const ownDownloads = new Set();

function waitDownload(id, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.downloads.onChanged.removeListener(onChanged);
      reject(new ToolError('Téléchargement trop long (plus de 2 minutes).'));
    }, timeout);
    const onChanged = async (d) => {
      if (d.id !== id || !d.state || d.state.current === 'in_progress') return;
      chrome.downloads.onChanged.removeListener(onChanged);
      clearTimeout(timer);
      const [item] = await chrome.downloads.search({ id });
      if (item && item.state === 'complete') resolve(item);
      else reject(new ToolError(`Téléchargement échoué : ${(item && item.error) || 'interrompu'}.`));
    };
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

// Save to the user's Downloads/Mowu folder. Returns the download item.
export async function saveDownload(url, filename) {
  const safe = String(filename || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/^\.+/, '').slice(0, 120);
  const id = await chrome.downloads.download({
    url, conflictAction: 'uniquify', saveAs: false, ...(safe ? { filename: `Mowu/${safe}` } : {}),
  });
  ownDownloads.add(id);
  pendingDownloads.delete(id);
  return waitDownload(id);
}

// The file's bytes, read with the page's cookies (same site), else by the
// extension (other sites). Up to 25 MB.
async function fetchBytes(tabId, url) {
  const MAX = 25 * 1024 * 1024;
  const inPage = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (u, max) => {
      try {
        const r = await fetch(u, { credentials: 'include' });
        if (!r.ok) return { error: `HTTP ${r.status}` };
        const b = await r.blob();
        if (b.size > max) return { error: 'trop gros' };
        const bytes = new Uint8Array(await b.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return { b64: btoa(s), mime: b.type, disposition: r.headers.get('content-disposition') || '' };
      } catch (e) {
        return { error: e.message };
      }
    },
    args: [url, MAX],
  }).then((r) => r[0]?.result).catch(() => null);
  if (inPage && inPage.b64 != null) return inPage;
  try {
    const r = await fetch(url, { credentials: 'include' });
    if (!r.ok) return { error: `HTTP ${r.status}` };
    const b = await r.blob();
    if (b.size > MAX) return { error: 'fichier de plus de 25 Mo' };
    return { b64: toBase64(await b.arrayBuffer()), mime: b.type, disposition: r.headers.get('content-disposition') || '' };
  } catch (e) {
    return { error: (inPage && inPage.error) || e.message };
  }
}

function nameFrom(url, disposition, mime) {
  const m = /filename\*=(?:UTF-8'')?([^;]+)|filename="?([^";]+)"?/i.exec(disposition || '');
  let name = m ? decodeURIComponent((m[1] || m[2]).trim()) : '';
  if (!name) {
    try {
      name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch {}
  }
  if (!name) name = 'fichier';
  if (!/\.[a-z0-9]{1,5}$/i.test(name) && mime) {
    const ext = { 'application/pdf': 'pdf', 'text/csv': 'csv', 'text/plain': 'txt', 'image/png': 'png', 'image/jpeg': 'jpg', 'application/json': 'json' }[mime.split(';')[0]];
    if (ext) name += '.' + ext;
  }
  return name;
}

// ---------------------------------------------------------------- tools

// A point on the page: an element (ref, scrolled into view) or screenshot coordinates.
async function targetPoint(tabId, { ref, x, y }, { scroll = true } = {}) {
  if (ref) {
    const p = await dom(tabId, scroll ? 'point' : 'locate', { ref });
    return { x: p.x, y: p.y, what: p.label };
  }
  if (typeof x === 'number' && typeof y === 'number') {
    const scale = shotScale.get(tabId) || 1;
    return { x: x / scale, y: y / scale, what: `(${x}, ${y})` };
  }
  throw new ToolError('Donnez ref, ou x et y.');
}

// For the side panel's permission card: what an element is, without acting.
export async function describeRef(tabId, ref) {
  try {
    return (await dom(tabId, 'label', { ref })) || ref;
  } catch {
    return ref;
  }
}

// The side panel's secure field: the user's password goes straight into the
// page, never to the model.
export async function fillSecret(tabId, ref, value, { passwordOnly = false } = {}) {
  const f = await dom(tabId, 'focus', { ref, clear: true, allowSecret: true, passwordOnly });
  if (f.notPassword) throw new ToolError(`${f.label} n'est pas un champ de mot de passe : Mowu n'y met pas un mot de passe enregistré.`);
  if (!f.editable) throw new ToolError(`${f.label} n'est pas un champ de saisie.`);
  await cdp(tabId, 'Input.insertText', { text: value });
  return f.label;
}

const TOOLS = {
  async tabs_list(_, S) {
    const mode = await accessMode();
    const tabs = await allowedTabs(S);
    if (!tabs.length) {
      return mode === 'group' ? 'Aucun onglet dans le groupe de cette tâche. Utilisez tab_open.' : 'Aucun onglet ouvert.';
    }
    const current = S.tabId;
    const opened = new Set(S.opened);
    const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g]));
    const focused = await lastFocusedWindow();
    const windows = new Map();
    for (const t of tabs) {
      if (!windows.has(t.windowId)) windows.set(t.windowId, []);
      windows.get(t.windowId).push(t);
    }
    const lines = [];
    if (mode === 'group') lines.push('(Accès limité au groupe de cette tâche.)');
    for (const [windowId, list] of windows) {
      lines.push(`Fenêtre ${windowId}${focused && focused.id === windowId ? ' (au premier plan)' : ''}`);
      list.sort((a, b) => a.index - b.index);
      let section;
      for (const t of list) {
        if (t.groupId !== section) {
          section = t.groupId;
          const g = groups.get(t.groupId);
          const owner = ownerOfGroup(t.groupId);
          const role = owner === S ? ' (le groupe de cette tâche)' : owner && busy(owner) ? ' (autre tâche de Mowu en cours : ne pas toucher)' : '';
          lines.push(g
            ? `  Groupe « ${g.title || 'sans nom'} » — groupId ${g.id}, ${g.color}${g.collapsed ? ', replié' : ''}${role}`
            : '  Hors groupe');
        }
        const flags = [
          t.active && 'affiché',
          t.id === current && "onglet de l'agent",
          opened.has(t.id) && 'ouvert par Mowu',
          t.pinned && 'épinglé',
          t.audible && 'son',
        ].filter(Boolean);
        lines.push(`    - tabId ${t.id}${flags.length ? ` (${flags.join(', ')})` : ''} : ` +
          `${clipStr(t.title || '(sans titre)', 80)} — ${clipStr(t.url || t.pendingUrl || '', 120)}`);
      }
    }
    return lines.join('\n');
  },

  async tab_open({ url, active = false, group }, S) {
    const mode = await accessMode();
    // Open next to the agent's tab, else in the window in front.
    const cur = (await allowedTabs(S)).find((t) => t.id === S.tabId);
    let windowId = cur ? cur.windowId : undefined;
    if (windowId === undefined) {
      const win = await lastFocusedWindow();
      windowId = win ? win.id : (await chrome.windows.create({ focused: false })).id;
    }
    const tab = await chrome.tabs.create({
      windowId, url: url ? normalizeUrl(url) : 'about:blank', active: !!active,
      ...(cur ? { index: cur.index + 1, openerTabId: cur.id } : {}),
    });
    rememberOpened(S, tab.id);
    const g = group && mode === 'all' ? await putInGroup([tab.id], { title: String(group) }) : await joinGroup(S, tab);
    S.tabId = tab.id;
    persist();
    if (url) await waitForLoad(tab.id);
    await setGlow(S, tab.id);
    return `Ouvert ${active ? 'et affiché' : 'en arrière-plan'}, dans le groupe « ${g.title} » (groupId ${g.id}). ` +
      (await tabSummary(tab.id));
  },

  async tab_focus({ tabId }, S) {
    const tab = await resolveTab(S, tabId);
    if (tab.groupId !== -1) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return 'Onglet affiché. ' + (await tabSummary(tab.id));
  },

  // The end of a task: the page with the answer, in front, at the passage.
  async show_answer({ tabId, ref, text }, S) {
    const tab = await resolveTab(S, tabId);
    let where = null;
    if (ref || text) where = await dom(tab.id, 'reveal', { ref, text });
    if (tab.groupId !== -1) await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    S.tabId = tab.id;
    persist();
    return where
      ? `Réponse affichée à l'utilisateur dans cet onglet, au passage surligné : ${where.label}${where.text ? ` (« ${where.text} »)` : ''}. Laissez cet onglet affiché.`
      : "Onglet affiché à l'utilisateur. Laissez-le affiché.";
  },

  async tab_close({ tabId, tabIds, opened }, S) {
    let ids;
    if (opened) {
      ids = [...S.opened];
      if (!ids.length) return "Mowu n'a ouvert aucun onglet encore ouvert pour cette tâche.";
    } else if (Array.isArray(tabIds) && tabIds.length) {
      await checkTabIds(S, tabIds);
      ids = tabIds;
    } else {
      ids = [(await resolveTab(S, tabId, { light: false })).id];
    }
    if (ids.includes(S.glowTab)) await glowOff(S);
    await chrome.tabs.remove(ids);
    return ids.length > 1 ? `Onglets ${ids.join(', ')} fermés.` : `Onglet ${ids[0]} fermé.`;
  },

  async group_tabs({ tabIds, groupId, title, color }, S) {
    await requireAllTabs();
    await checkTabIds(S, tabIds);
    if (groupId == null && !title) throw new ToolError('Donnez groupId (groupe existant) ou title (groupe existant ou nouveau).');
    const g = await putInGroup(tabIds, { groupId, title, color });
    const count = (await chrome.tabs.query({ groupId: g.id })).length;
    return `Groupe « ${g.title || 'sans nom'} » (groupId ${g.id}, ${g.color}) : ${count} onglet(s).`;
  },

  async group_update({ groupId, title, color, collapsed }, S) {
    await requireAllTabs();
    if (color && !GROUP_COLORS.includes(color)) throw new ToolError(`Couleur inconnue : ${color} (${GROUP_COLORS.join(', ')})`);
    const update = {};
    if (title != null) update.title = title;
    if (color) update.color = color;
    if (collapsed != null) update.collapsed = !!collapsed;
    const g = await chrome.tabGroups.update(groupId, update).catch((e) => {
      throw new ToolError(`Groupe ${groupId} : ${e.message}`);
    });
    return `Groupe « ${g.title || 'sans nom'} » (groupId ${g.id}, ${g.color}${g.collapsed ? ', replié' : ', déplié'}).`;
  },

  async ungroup_tabs({ tabIds }, S) {
    await requireAllTabs();
    await checkTabIds(S, tabIds);
    await chrome.tabs.ungroup(tabIds);
    return `${tabIds.length} onglet(s) sorti(s) de leur groupe.`;
  },

  async navigate({ url, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    const loaded = waitForLoad(tab.id);
    const u = String(url || '').trim().toLowerCase();
    if (u === 'back') await chrome.tabs.goBack(tab.id);
    else if (u === 'forward') await chrome.tabs.goForward(tab.id);
    else if (u === 'reload') await chrome.tabs.reload(tab.id);
    else await chrome.tabs.update(tab.id, { url: normalizeUrl(url) });
    await loaded;
    return tabSummary(tab.id);
  },

  async read_page({ filter, max_chars, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    return dom(tab.id, 'read', { filter, max_chars });
  },

  async get_page_text({ max_chars, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    return dom(tab.id, 'text', { max_chars });
  },

  async find({ query, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    return dom(tab.id, 'find', { query });
  },

  async click({ ref, x, y, button = 'left', double = false, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    let px, py, what;
    if (ref) {
      const p = await dom(tab.id, 'point', { ref });
      px = p.x;
      py = p.y;
      what = p.label + (p.covered ? ` (attention : recouvert par ${p.covered})` : '');
    } else if (typeof x === 'number' && typeof y === 'number') {
      const scale = shotScale.get(tab.id) || 1;
      px = x / scale;
      py = y / scale;
      what = `(${x}, ${y})`;
    } else {
      throw new ToolError('Donnez ref, ou x et y.');
    }
    await showCursor(tab.id, px, py);
    await mouseClick(tab.id, px, py, button, double ? 2 : 1);
    overlay(tab.id, 'click', { x: px, y: py });
    await settle(tab.id);
    return `Clic sur ${what}. ${await tabSummary(tab.id)}`;
  },

  async hover({ ref, x, y, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    const p = await targetPoint(tab.id, { ref, x, y });
    await showCursor(tab.id, p.x, p.y);
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await sleep(400); // menus and tooltips open on a delay
    return `Survol de ${p.what}.`;
  },

  async drag({ from_ref, from_x, from_y, to_ref, to_x, to_y, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    const a = await targetPoint(tab.id, { ref: from_ref, x: from_x, y: from_y });
    const b = await targetPoint(tab.id, { ref: to_ref, x: to_x, y: to_y }, { scroll: false });
    await showCursor(tab.id, a.x, a.y);
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y });
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1 });
    for (let i = 1; i <= 8; i++) {
      const x = a.x + ((b.x - a.x) * i) / 8;
      const y = a.y + ((b.y - a.y) * i) / 8;
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      overlay(tab.id, 'cursor', { x, y });
      await sleep(40);
    }
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: b.x, y: b.y, button: 'left', clickCount: 1 });
    await settle(tab.id);
    return `Glissé de ${a.what} vers ${b.what}.`;
  },

  async type({ text: value, ref, clear = false, submit = false, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    let what = 'l’élément actif';
    if (ref) {
      const f = await dom(tab.id, 'focus', { ref, clear });
      if (f.secret) throw new ToolError(SECRET_FIELD(f.label));
      if (!f.editable) throw new ToolError(`${f.label} n'est pas un champ de saisie.`);
      await showCursor(tab.id, f.x, f.y);
      what = f.label;
    } else if (clear) {
      await pressKeys(tab.id, 'ctrl+a');
    }
    if (value) await cdp(tab.id, 'Input.insertText', { text: value });
    else if (clear) await pressKeys(tab.id, 'Backspace');
    if (submit) {
      await pressKeys(tab.id, 'Enter');
      await settle(tab.id);
    }
    return `Saisi dans ${what}.${submit ? ' Entrée pressée. ' + (await tabSummary(tab.id)) : ''}`;
  },

  async press_key({ keys, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    await pressKeys(tab.id, keys);
    await settle(tab.id);
    return `Touches envoyées : ${keys}. ${await tabSummary(tab.id)}`;
  },

  async scroll({ direction, amount, ref, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    return dom(tab.id, 'scroll', { direction, amount, ref });
  },

  async select_option({ ref, value, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    const f = await dom(tab.id, 'field', { ref });
    await showCursor(tab.id, f.x, f.y);
    return dom(tab.id, 'select', { ref, value });
  },

  async fill_form({ fields, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    if (!Array.isArray(fields) || !fields.length) throw new ToolError('Donnez fields : [{ ref, value }, …].');
    const lines = [];
    let failed = 0;
    for (const { ref, value } of fields) {
      try {
        const f = await dom(tab.id, 'field', { ref });
        await showCursor(tab.id, f.x, f.y);
        const v = value == null ? '' : String(value);
        if (f.kind === 'secret') throw new ToolError(SECRET_FIELD(f.label));
        if (f.kind === 'file') throw new ToolError(`${f.label} : champ de fichier, non pris en charge.`);
        if (f.kind === 'select') {
          lines.push(`✓ ${ref} ${await dom(tab.id, 'select', { ref, value: v })}`);
        } else if (f.kind === 'check') {
          const want = value === true || /^(true|oui|yes|1|on|coché|cochée|checked|x)$/i.test(v.trim());
          lines.push(`✓ ${ref} ${await dom(tab.id, 'set_checked', { ref, checked: want })}`);
        } else if (f.kind === 'value') {
          lines.push(`✓ ${ref} ${await dom(tab.id, 'set_value', { ref, value: v })}`);
        } else if (f.kind === 'text') {
          // Real typing (trusted input events): works with every framework.
          await dom(tab.id, 'focus', { ref, clear: true });
          if (v) await cdp(tab.id, 'Input.insertText', { text: v });
          else await pressKeys(tab.id, 'Backspace');
          const after = await dom(tab.id, 'field', { ref });
          lines.push(`✓ ${ref} ${after.label} = ${JSON.stringify(after.value)}`);
        } else {
          throw new ToolError(`${f.label} n'est pas un champ de formulaire (utilisez click ou type).`);
        }
      } catch (e) {
        failed++;
        lines.push(`✗ ${ref} : ${e.message}`);
      }
    }
    lines.push(failed
      ? `${failed} champ(s) non rempli(s). Le formulaire n'est pas envoyé.`
      : "Formulaire rempli, pas envoyé : vérifiez, puis cliquez sur son bouton d'envoi (après confirmation de l'utilisateur si c'est sensible).");
    return { content: [{ type: 'text', text: lines.join('\n') }], isError: failed === fields.length };
  },

  async screenshot({ tabId }, S) {
    const tab = await resolveTab(S, tabId);
    return screenshot(tab.id);
  },

  async wait({ seconds, text: needle, tabId }, S) {
    if (needle) {
      const tab = await resolveTab(S, tabId);
      const end = Date.now() + 15000;
      while (Date.now() < end) {
        if (await dom(tab.id, 'has_text', { text: needle }).catch(() => false)) return `Texte « ${needle} » présent.`;
        await sleep(500);
      }
      throw new ToolError(`Texte « ${needle} » toujours absent après 15 s.`);
    }
    const s = Math.min(Math.max(Number(seconds) || 1, 0), 10);
    await sleep(s * 1000);
    return `Attendu ${s} s.`;
  },

  async download_file({ url, ref, filename, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    let target = url ? normalizeUrl(url) : '';
    let suggested = filename || '';
    if (!target) {
      if (!ref) throw new ToolError('Donnez url, ou la ref du lien de téléchargement.');
      const h = await dom(tab.id, 'href', { ref });
      target = h.url;
      suggested ||= h.name;
    }
    if (!/^(https?|data|blob):/i.test(target)) throw new ToolError(`Adresse non téléchargeable : ${target}`);
    // The bytes (so the side panel can keep the file and the model read it)…
    const got = await fetchBytes(tab.id, target);
    const name = suggested || nameFrom(target, got.disposition, got.mime);
    // …and the file on disk, in Downloads/Mowu (the browser's own download,
    // with the site's cookies), so it can also be put in a form later.
    let item = null;
    try {
      item = await saveDownload(/^blob:/i.test(target) && got.b64 ? `data:${got.mime || 'application/octet-stream'};base64,${got.b64}` : target, name);
    } catch (e) {
      if (got.b64 == null) throw new ToolError(`Téléchargement impossible : ${e.message} ${got.error || ''}`.trim());
    }
    const file = { name: item ? baseName(item.filename) : name, mime: (got.mime || (item && item.mime) || '').split(';')[0], path: item ? item.filename : '', size: item ? item.fileSize : Math.floor((got.b64 || '').length * 0.75), url: target };
    if (got.b64 != null) file.b64 = got.b64;
    const where = file.path ? `enregistré dans ${file.path}` : 'non enregistré sur le disque';
    const out = text(`Téléchargé : ${file.name} (${file.mime || 'type inconnu'}, ${file.size} octets), ${where}.` +
      (file.b64 == null ? ` Contenu non lisible par Mowu (${got.error}) : il peut tout de même être déposé dans un formulaire.` : ''));
    out.files = [file];
    return out;
  },

  async upload_file({ ref, paths, files, tabId }, S) {
    const tab = await resolveTab(S, tabId);
    if (!ref) throw new ToolError('Donnez la ref du champ de fichier ou de la zone de dépôt.');
    const list = Array.isArray(files) ? files : [];
    const onDisk = Array.isArray(paths) ? paths.filter(Boolean) : [];
    if (!list.length && !onDisk.length) throw new ToolError('Aucun fichier à déposer.');
    if (list.length) {
      const f = await dom(tab.id, 'field', { ref }).catch(() => null);
      if (f) await showCursor(tab.id, f.x, f.y);
      return dom(tab.id, 'set_files', { ref, files: list });
    }
    // Files on disk: the debugger selects them, as the file picker would.
    const token = Math.random().toString(36).slice(2);
    const m = await dom(tab.id, 'mark', { ref, token });
    if (!m.file) throw new ToolError(`${m.label} n'est pas un champ de fichier : pour une zone de dépôt, passez des fichiers de la bibliothèque de Mowu.`);
    if (!m.multiple && onDisk.length > 1) throw new ToolError(`${m.label} n'accepte qu'un fichier.`);
    try {
      const r = await cdp(tab.id, 'Runtime.evaluate', { expression: `document.querySelector('[data-pilote-upload="${token}"]')` });
      if (!r.result || !r.result.objectId) throw new ToolError('Champ de fichier introuvable.');
      await cdp(tab.id, 'DOM.setFileInputFiles', { files: onDisk, objectId: r.result.objectId });
    } finally {
      await dom(tab.id, 'unmark', { token }).catch(() => {});
    }
    return `Fichier(s) déposé(s) dans ${m.label} : ${onDisk.map(baseName).join(', ')}`;
  },

  async run_js({ code, tabId }, S) {
    const { allowJs } = await getSettings();
    if (!allowJs) {
      throw new ToolError("L'exécution de JavaScript est désactivée. L'utilisateur peut l'activer dans les réglages de Mowu.");
    }
    const tab = await resolveTab(S, tabId);
    const r = await cdp(tab.id, 'Runtime.evaluate', {
      expression: code, awaitPromise: true, returnByValue: true, userGesture: true, replMode: true,
    });
    if (r.exceptionDetails) {
      throw new ToolError(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Exception');
    }
    const v = r.result;
    const out = v.type === 'undefined' ? 'undefined' : 'value' in v ? JSON.stringify(v.value, null, 2) : v.description;
    return String(out).slice(0, 30000);
  },
};

const SECRET_FIELD = (label) =>
  `${label} : champ sensible (mot de passe ou carte bancaire). Mowu ne le remplit pas : demandez à l'utilisateur de le saisir lui-même.`;

export async function executeTool(name, args, sessionId = OPENCODE) {
  try {
    const S = await session(sessionId);
    if (Date.now() < S.haltUntil) {
      throw new ToolError("L'utilisateur a arrêté Mowu depuis la page (bouton Arrêter). Ne continuez pas : demandez-lui ce qu'il souhaite.");
    }
    const fn = TOOLS[name];
    if (!fn) throw new ToolError(`Outil inconnu : ${name}`);
    dialogNotes.length = 0;
    lastActor = { S, at: Date.now() };
    const r = await fn(args || {}, S);
    lastActor = { S, at: Date.now() };
    const out = typeof r === 'string' ? text(r) : r;
    if (dialogNotes.length) {
      out.content = [...(out.content || []), { type: 'text', text: `Boîte(s) de dialogue de la page acceptée(s) : ${dialogNotes.splice(0).join(' ; ')}` }];
    }
    // A download started by a click: give it a moment to finish.
    if (['click', 'press_key', 'type'].includes(name) && [...pendingDownloads.values()].includes(S)) {
      for (let i = 0; i < 20 && [...pendingDownloads.values()].includes(S); i++) await sleep(250);
    }
    if (S.downloads && S.downloads.length) {
      const got = S.downloads.splice(0);
      out.files = [...(out.files || []), ...got];
      out.content = [...(out.content || []), { type: 'text', text: got.map((f) => `Fichier téléchargé : ${f.name} (${f.mime || 'type inconnu'}, ${f.size} octets), enregistré dans ${f.path}.`).join('\n') }];
    }
    if (S.notes && S.notes.length) {
      out.content = [...(out.content || []), { type: 'text', text: S.notes.splice(0).join('\n') }];
    }
    return out;
  } catch (e) {
    return { content: [{ type: 'text', text: `Erreur : ${e.message}` }], isError: true };
  }
}
