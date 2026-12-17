// Full test in a real Chrome (Chrome for Testing or Chromium: branded Chrome
// no longer accepts --load-extension), with a throwaway profile:
//   MCP client → bridge → extension → page, and the side panel's agent loop
//   against a fake OpenAI-compatible model.
//
//   CHROME_PATH=/path/to/chrome node test/e2e-chrome.mjs
// Set HEADFUL=1 to watch it.

import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { startFakeMcp } from './fake-mcp.mjs';

const CHROME = process.env.CHROME_PATH;
if (!CHROME) {
  console.error('Indiquez CHROME_PATH (Chrome for Testing ou Chromium).');
  process.exit(2);
}
const EXT_SRC = fileURLToPath(new URL('../../extension', import.meta.url));
const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
// Never the default port 17345: a Mowu installed in the user's own Chrome
// listens for it and would receive the test's commands. The test loads a copy
// of the extension whose default port is this one.
const BRIDGE_PORT = 20000 + Math.floor(Math.random() * 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- test site + fake model

const PAGE = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Page de test</title></head><body>
<h1>Formulaire de test</h1>
<p>Bonjour, ceci est une page de test.</p>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Reçu : ' + document.getElementById('q').value + ' / ' + document.getElementById('s').value;">
  <label for="q">Recherche</label> <input id="q" name="q" placeholder="Votre recherche">
  <select id="s"><option value="fr">France</option><option value="be">Belgique</option></select>
  <button type="submit">Envoyer</button>
</form>
<button id="b" onclick="this.textContent='Cliqué !'">Clique-moi</button>
<div id="out"></div>
<a href="/page2">Page suivante</a>
<div style="height:3000px"></div><p>Bas de page</p>
</body></html>`;

const FORM = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Inscription</title></head><body>
<h1>Inscription</h1>
<form id="g" onsubmit="event.preventDefault(); document.getElementById('res').textContent = JSON.stringify(Object.fromEntries(new FormData(this)))">
  <label>Nom <input name="nom"></label>
  <label>E-mail <input name="email" type="email"></label>
  <label>Message <textarea name="message"></textarea></label>
  <label>Pays <select name="pays"><option value="">—</option><option value="fr">France</option><option value="be">Belgique</option></select></label>
  <label><input type="checkbox" name="news"> Recevoir la lettre</label>
  <label><input type="radio" name="formule" value="simple"> Simple</label>
  <label><input type="radio" name="formule" value="pro"> Pro</label>
  <label>Date <input type="date" name="date"></label>
  <label>Mot de passe <input type="password" name="mdp"></label>
  <button>Valider</button>
</form>
<pre id="res"></pre>
<button onmouseenter="this.textContent='Menu ouvert'">Survolez-moi</button>
<button onclick="if (confirm('Vraiment supprimer ?')) this.textContent='Suppression confirmée'">Supprimer</button>
<div role="button" tabindex="0" onmousedown="window.dragFrom = true">Source</div>
<div style="height:40px"></div>
<div role="button" tabindex="0" onmouseup="if (window.dragFrom) this.textContent='Déposé ici'">Cible</div>
<a href="/page2" target="_blank">Ouvrir à part</a>
</body></html>`;

const UPLOAD = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Dépôt</title></head><body>
<h1>Déposer un document</h1>
<label>Pièce jointe <input type="file" id="up" multiple onchange="Promise.all([...this.files].map(async (f) => f.name + ' : ' + (await f.text()))).then((l) => document.getElementById('got').textContent = 'Reçu ' + l.join(' | '))"></label>
<pre id="got"></pre>
<a href="/files/CSVNAME" download>Télécharger le rapport</a>
</body></html>`;

const LOGIN = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Connexion</title></head><body>
<h1>Connexion</h1>
<form onsubmit="event.preventDefault(); window.gotUser = this.user.value; window.gotPw = this.pw.value; document.getElementById('res').textContent = 'Connecté en tant que ' + this.user.value">
  <label>Identifiant <input name="user" autocomplete="username"></label>
  <label>Mot de passe <input name="pw" type="password" autocomplete="current-password"></label>
  <button>Se connecter</button>
</form>
<p id="res"></p>
</body></html>`;

// A unique name, so the file the test downloads cannot be mistaken for another.
const CSV = `rapport-e2e-${Date.now().toString(36)}.csv`;

// The fake model plays a script: one function per model call. A task whose
// first message contains a key of `keyed` plays that script instead.
let modelCalls = [];
let script = [];
let keyed = {};
// Sub-agents and summaries answer on their own, without using the script.
const subCalls = [];
const summaryCalls = [];
const call = (name, args) => ({ tool_calls: [{ id: 'c' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
function fakeModel(body) {
  const sys = String((body.messages[0] && body.messages[0].role === 'system' && body.messages[0].content) || '');
  if (sys.startsWith('You are a sub-agent of Mowu')) {
    subCalls.push(body);
    return { content: `Réponse du sous-agent (${body.model}) à : ${String(body.messages[1].content).split('\n')[0]}` };
  }
  if (sys.startsWith('You compress a conversation')) {
    summaryCalls.push(body);
    return { content: "RÉSUMÉ-E2E : l'utilisateur a fait cliquer un bouton et résumer une page." };
  }
  modelCalls.push(body);
  const first = String((body.messages.find((m) => m.role === 'user') || {}).content || '');
  const key = Object.keys(keyed).find((k) => first.includes(k));
  const step = key ? keyed[key].shift() : script.shift();
  return step ? step(body) : { content: '(fin du script)' };
}
const lastText = (body) => String(body.messages[body.messages.length - 1].content);

const site = http.createServer((req, res) => {
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const message = { role: 'assistant', content: null, ...fakeModel(JSON.parse(body)) };
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }));
    });
    return;
  }
  if (req.url === '/files/' + CSV) {
    res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': `attachment; filename="${CSV}"` });
    res.end('a,b\n1,2\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url.split('?')[0] === '/page2' ? '<title>Page 2</title><h1>Deuxième page</h1>' : req.url === '/form' ? FORM
    : req.url === '/upload' ? UPLOAD.replace('CSVNAME', CSV) : req.url === '/login' ? LOGIN : PAGE);
});

// ---------------------------------------------------------------- MCP client

function startBridge() {
  const child = spawn(process.execPath, [SERVER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PILOTE_PORT: String(BRIDGE_PORT) },
  });
  const waiting = new Map();
  let id = 0;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
  child.stderr.on('data', (d) => process.stderr.write(`  [pont] ${d}`));
  const rpc = (method, params) => {
    const n = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      waiting.set(n, resolve);
      setTimeout(() => reject(new Error(`${method} : pas de réponse`)), 30000);
    });
  };
  const call = async (name, args = {}) => {
    const r = await rpc('tools/call', { name, arguments: args });
    if (r.error) throw new Error(r.error.message);
    return r.result;
  };
  return { child, rpc, call };
}
const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

// ---------------------------------------------------------------- CDP client

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url, { perMessageDeflate: false });
    this.id = 0;
    this.waiting = new Map();
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.id && this.waiting.has(msg.id)) {
        const { resolve, reject } = this.waiting.get(msg.id);
        this.waiting.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
    this.ready = new Promise((r) => this.ws.once('open', r));
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
  // A CDP session on the page with this URL (to look at it as the user would).
  async attachToUrl(url) {
    const { targetInfos } = await this.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page' && x.url === url);
    if (!t) throw new Error(`aucune page ${url}`);
    const { sessionId } = await this.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    return sessionId;
  }
  async eval(sessionId, expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', () => resolve(true));
  });
}

// ---------------------------------------------------------------- run

async function main() {
  assert.ok(await portFree(BRIDGE_PORT), `le port ${BRIDGE_PORT} est déjà pris : arrêtez l'autre pont`);
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const SITE = `http://127.0.0.1:${site.address().port}`;

  const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'pilote-e2e-'));
  const EXT = path.join(profile, 'pilote-ext-copy');
  fs.cpSync(EXT_SRC, EXT, { recursive: true });
  for (const f of ['lib/executor.js', 'sidepanel/app.js']) {
    const file = path.join(EXT, f);
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(src.includes('17345'), `port par défaut introuvable dans ${f}`);
    fs.writeFileSync(file, src.replaceAll('17345', String(BRIDGE_PORT)));
  }
  // Downloads go to a folder of the throwaway profile, never the user's.
  const DL = path.join(profile, 'downloads');
  fs.mkdirSync(path.join(profile, 'Default'), { recursive: true });
  fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: DL, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: DL },
  }));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${profile}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--window-size=1280,900',
    ...(process.env.HEADFUL ? [] : ['--headless=new']), 'about:blank',
  ], { stdio: 'ignore' });
  let cdp;
  const bridge = startBridge();
  try {
    let portFile;
    for (let i = 0; i < 100 && !portFile; i++) {
      await sleep(100);
      try { portFile = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'); } catch {}
    }
    const [port, wsPath] = portFile.trim().split('\n');
    cdp = new CDP(`ws://127.0.0.1:${port}${wsPath}`);
    await cdp.ready;

    await bridge.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });

    // The extension's service worker connects to the bridge by itself.
    let list;
    for (let i = 0; i < 20; i++) {
      list = await bridge.call('tabs_list');
      if (!textOf(list).includes("n'est pas connectée")) break;
    }
    assert.match(textOf(list), /Fenêtre \d+/);
    assert.match(textOf(list), /Hors groupe/);
    console.log("✓ extension connectée au pont, tabs_list voit les onglets de l'utilisateur");

    let r = await bridge.call('tab_open', { url: SITE + '/' });
    assert.match(textOf(r), /en arrière-plan, dans le groupe « ✦ OpenCode »/);
    assert.match(textOf(r), /Page de test/);
    const mainTab = Number(textOf(r).match(/Onglet (\d+)/)[1]);
    list = textOf(await bridge.call('tabs_list'));
    assert.match(list, new RegExp(`tabId ${mainTab} \\(onglet de l'agent, ouvert par Mowu\\) : Page de test`), list);
    assert.match(list, /Groupe « ✦ OpenCode » — groupId \d+, blue \(le groupe de cette tâche\)/, list);
    console.log("✓ tab_open en arrière-plan dans le groupe vert « ✦ OpenCode » (la session d'OpenCode), marqué « ouvert par Mowu »");

    r = await bridge.call('read_page', {});
    const page = textOf(r);
    assert.match(page, /# Formulaire de test/);
    assert.match(page, /Bonjour, ceci est une page de test/);
    const field = page.match(/\[(r\d+)\] textbox "Recherche"/)[1];
    const select = page.match(/\[(r\d+)\] combobox/)[1];
    const button = page.match(/\[(r\d+)\] button "Clique-moi"/)[1];
    console.log(`✓ read_page (champ ${field}, liste ${select}, bouton ${button})`);

    r = await bridge.call('select_option', { ref: select, value: 'Belgique' });
    assert.match(textOf(r), /Belgique/);
    r = await bridge.call('type', { ref: field, text: 'chaussures rouges', submit: true });
    assert.ok(!r.isError, textOf(r));
    r = await bridge.call('get_page_text', {});
    assert.match(textOf(r), /Reçu : chaussures rouges \/ be/);
    console.log('✓ select_option + type + Entrée (formulaire envoyé)');

    r = await bridge.call('click', { ref: button });
    assert.ok(!r.isError, textOf(r));
    r = await bridge.call('find', { query: 'cliqué' });
    assert.match(textOf(r), /Cliqué !/);
    console.log('✓ click + find');

    r = await bridge.call('type', { ref: field, text: 'nouveau', clear: true });
    r = await bridge.call('find', { query: 'Recherche' });
    assert.match(textOf(r), /value="nouveau"/);
    console.log('✓ type avec clear');

    r = await bridge.call('scroll', { direction: 'down', amount: 800 });
    assert.match(textOf(r), /800\//);
    console.log('✓ scroll');

    r = await bridge.call('screenshot', {});
    const img = r.content.find((c) => c.type === 'image');
    assert.ok(img && img.data.length > 1000 && img.mimeType === 'image/jpeg');
    console.log(`✓ screenshot (${Math.round(img.data.length * 0.75 / 1024)} Ko)`);

    r = await bridge.call('run_js', { code: '1 + 1' });
    assert.equal(r.isError, true);
    console.log('✓ run_js refusé par défaut');

    r = await bridge.call('click', { ref: (textOf(await bridge.call('find', { query: 'Page suivante' })).match(/\[(r\d+)\]/) || [])[1] });
    assert.match(textOf(r), /Page 2/);
    r = await bridge.call('navigate', { url: 'back' });
    assert.match(textOf(r), /Page de test/);
    // Back may restore the same document (bfcache); a reload never does.
    r = await bridge.call('navigate', { url: 'reload' });
    r = await bridge.call('click', { ref: button });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /introuvable/);
    console.log('✓ lien suivi, retour arrière, ref périmée signalée');

    r = await bridge.call('press_key', { keys: 'Tab shift+Tab Escape' });
    assert.ok(!r.isError, textOf(r));
    r = await bridge.call('wait', { text: 'Formulaire' });
    assert.ok(!r.isError);
    console.log('✓ press_key + wait');

    // Tabs and tab groups.
    r = await bridge.call('tab_open', { url: SITE + '/page2', group: 'Comparatif' });
    assert.match(textOf(r), /dans le groupe « Comparatif » \(groupId \d+\)/);
    const groupId = Number(textOf(r).match(/groupId (\d+)/)[1]);
    const secondTab = Number(textOf(r).match(/Onglet (\d+)/)[1]);
    r = await bridge.call('group_tabs', { tabIds: [mainTab], title: 'comparatif', color: 'green' });
    assert.match(textOf(r), new RegExp(`groupId ${groupId}, green\\) : 2 onglet`), textOf(r));
    r = await bridge.call('group_update', { groupId, title: 'Comparatif prix', collapsed: true });
    assert.match(textOf(r), /« Comparatif prix ».*replié/);
    list = textOf(await bridge.call('tabs_list'));
    assert.match(list, new RegExp(`Groupe « Comparatif prix » — groupId ${groupId}, green, replié`), list);
    console.log('✓ tab_open dans un groupe, group_tabs, group_update (renommer, couleur, replier)');

    r = await bridge.call('tab_focus', { tabId: secondTab });
    assert.match(textOf(r), /Onglet affiché/);
    list = textOf(await bridge.call('tabs_list'));
    assert.match(list, new RegExp(`tabId ${secondTab} \\(affiché, onglet de l'agent, ouvert par Mowu\\)`), list);
    assert.doesNotMatch(list, /replié/);
    r = await bridge.call('get_page_text', {});
    assert.match(textOf(r), /Deuxième page/);
    r = await bridge.call('get_page_text', { tabId: mainTab });
    assert.match(textOf(r), /Formulaire de test/);
    console.log("✓ tab_focus (onglet affiché, groupe déplié), passage d'un onglet à l'autre");

    r = await bridge.call('ungroup_tabs', { tabIds: [mainTab, secondTab] });
    assert.match(textOf(r), /2 onglet/);
    list = textOf(await bridge.call('tabs_list'));
    assert.doesNotMatch(list, /Comparatif/);
    r = await bridge.call('tab_close', { tabId: secondTab });
    assert.match(textOf(r), /fermé/);
    r = await bridge.call('group_tabs', { tabIds: [999999], title: 'X' });
    assert.equal(r.isError, true);
    r = await bridge.call('group_update', { groupId, color: 'violet' });
    assert.equal(r.isError, true);
    r = await bridge.call('tab_focus', { tabId: mainTab });
    assert.ok(!r.isError, textOf(r));
    console.log('✓ ungroup_tabs, tab_close, erreurs claires (onglet inconnu, couleur inconnue)');

    // Forms, the frame, hover, page dialogs, drag.
    r = await bridge.call('tab_open', { url: SITE + '/form' });
    const formTab = Number(textOf(r).match(/Onglet (\d+)/)[1]);
    const form = textOf(await bridge.call('read_page', {}));
    const refOf = (re) => (form.match(re) || [])[1];
    const f = {
      nom: refOf(/\[(r\d+)\] textbox "Nom"/), email: refOf(/\[(r\d+)\] textbox "E-mail"/),
      message: refOf(/\[(r\d+)\] textbox "Message"/), pays: refOf(/\[(r\d+)\] combobox "Pays"/),
      news: refOf(/\[(r\d+)\] checkbox "Recevoir la lettre"/), pro: refOf(/\[(r\d+)\] radio "Pro"/),
      date: refOf(/\[(r\d+)\] \S+ "Date"/), mdp: refOf(/\[(r\d+)\] \S+ "Mot de passe"/),
      valider: refOf(/\[(r\d+)\] button "Valider"/),
    };
    for (const [k, v] of Object.entries(f)) assert.ok(v, `ref ${k} absente :\n${form}`);
    r = await bridge.call('fill_form', { fields: [
      { ref: f.nom, value: 'Dupont' }, { ref: f.email, value: 'jean@exemple.fr' }, { ref: f.message, value: 'Bonjour à vous' },
      { ref: f.pays, value: 'Belgique' }, { ref: f.news, value: 'true' }, { ref: f.pro, value: 'true' },
      { ref: f.date, value: '2027-03-14' }, { ref: f.mdp, value: 'secret' },
    ] });
    const filled = textOf(r);
    assert.equal((filled.match(/✓/g) || []).length, 7, filled);
    assert.match(filled, new RegExp(`✗ ${f.mdp} : .*sensible`), filled);
    r = await bridge.call('type', { ref: f.mdp, text: 'secret' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /sensible/);
    r = await bridge.call('click', { ref: f.valider });
    r = await bridge.call('get_page_text', {});
    const sent = JSON.parse(textOf(r).match(/\{.*\}/)[0]);
    assert.deepEqual(sent, {
      nom: 'Dupont', email: 'jean@exemple.fr', message: 'Bonjour à vous', pays: 'be', news: 'on', formule: 'pro', date: '2027-03-14', mdp: '',
    });
    console.log('✓ fill_form : texte, e-mail, zone de texte, liste, case, radio, date ; mot de passe refusé ; formulaire envoyé');

    // The frame is on the page the agent works on, and the group is blue.
    const formPage = await cdp.attachToUrl(SITE + '/form');
    assert.equal(await cdp.eval(formPage, `!!document.querySelector('pilote-overlay')`), true);
    assert.equal(await cdp.eval(formPage, `document.querySelector('pilote-overlay').style.display`), 'block');
    console.log('✓ cadre bleu-violet présent sur la page pendant que Mowu agit');

    r = await bridge.call('find', { query: 'Survolez' });
    r = await bridge.call('hover', { ref: textOf(r).match(/\[(r\d+)\]/)[1] });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(await bridge.call('find', { query: 'Menu ouvert' })), /Menu ouvert/);
    console.log('✓ hover');

    r = await bridge.call('click', { ref: textOf(await bridge.call('find', { query: 'Supprimer' })).match(/\[(r\d+)\]/)[1] });
    assert.match(textOf(r), /dialogue de la page acceptée.*confirm « Vraiment supprimer \? »/, textOf(r));
    assert.match(textOf(await bridge.call('find', { query: 'Suppression confirmée' })), /Suppression confirmée/);
    console.log('✓ boîte de dialogue confirm() acceptée et signalée au modèle');

    const src = textOf(await bridge.call('find', { query: 'Source' })).match(/\[(r\d+)\] button "Source"/)[1];
    const dst = textOf(await bridge.call('find', { query: 'Cible' })).match(/\[(r\d+)\] button "Cible"/)[1];
    r = await bridge.call('drag', { from_ref: src, to_ref: dst });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(await bridge.call('find', { query: 'Déposé' })), /Déposé ici/);
    console.log('✓ drag');

    // The banner's Stop button (a real click, as a user would do it).
    // A link opening a new tab from a task tab: the new tab joins the container.
    r = await bridge.call('click', { ref: textOf(await bridge.call('find', { query: 'Ouvrir à part' })).match(/\[(r\d+)\]/)[1] });
    await sleep(800);
    list = textOf(await bridge.call('tabs_list'));
    const pilotSection = list.split(/\n  (?=Groupe|Hors groupe)/).find((sec) => sec.startsWith('Groupe « ✦ OpenCode »')) || '';
    assert.match(pilotSection, /ouvert par Mowu\) : Page 2/, list);
    await bridge.call('tab_close', { tabId: Number(pilotSection.match(/tabId (\d+) \([^)]*\) : Page 2/)[1]) });
    await bridge.call('tab_focus', { tabId: formTab });
    console.log('✓ un lien ouvert dans un nouvel onglet rejoint le groupe de la tâche');

    // Files through MCP: download to disk, then put the file in a form by its path.
    r = await bridge.call('download_file', { url: SITE + '/files/' + CSV });
    assert.ok(!r.isError, textOf(r));
    const csvPath = textOf(r).match(/enregistré dans (.+?\.csv)/)[1];
    assert.ok(csvPath.startsWith(DL), csvPath);
    assert.equal(fs.readFileSync(csvPath, 'utf8'), 'a,b\n1,2\n');
    assert.ok(!('files' in r), 'les octets du fichier ne doivent pas passer par le pont');
    r = await bridge.call('navigate', { url: SITE + '/upload' });
    r = await bridge.call('upload_file', { ref: textOf(await bridge.call('find', { query: 'Pièce jointe' })).match(/\[(r\d+)\]/)[1], paths: [csvPath] });
    assert.ok(!r.isError, textOf(r));
    await sleep(300);
    assert.match(textOf(await bridge.call('get_page_text', {})), new RegExp(`Reçu ${CSV.replace('.', '\\.')} : a,b`));
    await bridge.call('navigate', { url: SITE + '/form' });
    console.log(`✓ download_file (enregistré dans le dossier de téléchargements/Mowu) puis upload_file par son chemin`);

    if (process.env.SHOTS_DIR) {
      await bridge.call('hover', { ref: f.valider });
      await sleep(300);
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 560, deviceScaleFactor: 1, mobile: false }, formPage);
      await sleep(300);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, formPage);
      fs.writeFileSync(path.join(process.env.SHOTS_DIR, 'cadre.png'), Buffer.from(data, 'base64'));
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, formPage);
    }

    // Find the button inside the overlay's closed shadow root (CDP can pierce it).
    await cdp.send('DOM.enable', {}, formPage);
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }, formPage);
    let stopBtn = null;
    (function walk(n, inOverlay) {
      if (!n || stopBtn) return;
      const here = inOverlay || n.nodeName === 'PILOTE-OVERLAY';
      if (here && n.nodeName === 'BUTTON') stopBtn = n;
      for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c, here);
    })(root, false);
    assert.ok(stopBtn, 'bouton Arrêter introuvable dans le cadre');
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: stopBtn.backendNodeId }, formPage);
    const q = model.content;
    const bx = (q[0] + q[2]) / 2;
    const by = (q[1] + q[5]) / 2;
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: bx, y: by }, formPage);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bx, y: by, button: 'left', clickCount: 1 }, formPage);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bx, y: by, button: 'left', clickCount: 1 }, formPage);
    await sleep(400);
    r = await bridge.call('get_page_text', {});
    const stopped = r.isError && /arrêté Mowu depuis la page/.test(textOf(r));
    assert.ok(stopped, 'le bouton Arrêter de la page est sans effet');
    assert.equal(await cdp.eval(formPage, `!!document.querySelector('pilote-overlay')`), false);
    console.log('✓ bouton Arrêter sur la page : cadre retiré, appels suivants refusés');
    await sleep(8200); // the refusal lasts 8 s

    r = await bridge.call('tab_close', { tabId: formTab });
    assert.match(textOf(r), /fermé/);
    r = await bridge.call('tab_focus', { tabId: mainTab });
    assert.ok(!r.isError, textOf(r));

    // Side panel: its agent loop with a fake OpenAI-compatible model. Opened as
    // a page in its own window, following the test window (?window=).
    const targets = await cdp.send('Target.getTargets');
    const sw = targets.targetInfos.find((t) => t.type === 'service_worker' && t.url.endsWith('/background.js'));
    const extId = new URL(sw.url).host;
    const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/sidepanel/index.html`, newWindow: true });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await sleep(800);
    const P = (expr) => cdp.eval(sessionId, expr);
    const W = await P(`chrome.tabs.get(${mainTab}).then((t) => t.windowId)`);
    await P(`chrome.storage.local.set({ settings: {
      provider: 'custom', mode: 'ask', maxSteps: 12, allowJs: false, bridgeEnabled: true, bridgePort: ${BRIDGE_PORT},
      profiles: { custom: { baseUrl: '${SITE}/v1', model: 'faux-modele', key: '' } } } })`);
    await cdp.send('Page.navigate', { url: `chrome-extension://${extId}/sidepanel/index.html?window=${W}` }, sessionId);
    await sleep(1000);
    const panelText = () => P(`document.getElementById('chat').innerText`);
    const paneText = () => P(`document.getElementById('pane').innerText`);
    async function waitFor(get, re, what) {
      for (let i = 0; i < 80; i++) {
        const t = await get();
        if (re.test(t)) return t;
        await sleep(250);
      }
      throw new Error(`panneau : ${what} n'apparaît pas.\n` + (await get()));
    }
    const waitPanel = (re, what) => waitFor(panelText, re, what);
    const waitPane = (re, what) => waitFor(paneText, re, what);
    const say = (text) => P(`document.getElementById('input').value = ${JSON.stringify(text)}; document.getElementById('send').click()`);
    const nav = (view) => P(`document.querySelector('#nav [data-view=${view}]').click()`);
    const newTab = async (url) => {
      const id = await P(`chrome.tabs.create({ windowId: ${W}, url: ${JSON.stringify(url)}, active: true }).then((t) => t.id)`);
      await sleep(900);
      return id;
    };
    const groupOf = (tabId) => P(`chrome.tabs.get(${tabId}).then((t) => t.groupId === -1 ? null : chrome.tabGroups.get(t.groupId).then((g) => g.title + '|' + g.color))`);
    const shot = async (name, { w = 400, hgt = 700, dark = false } = {}) => {
      if (!process.env.SHOTS_DIR) return;
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: hgt, deviceScaleFactor: 2, mobile: false }, sessionId);
      if (dark) await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }, sessionId);
      await sleep(300);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
      fs.writeFileSync(path.join(process.env.SHOTS_DIR, name), Buffer.from(data, 'base64'));
      if (dark) await cdp.send('Emulation.setEmulatedMedia', { features: [] }, sessionId);
      await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId);
    };

    // A tab that belongs to no task: the panel offers a new task there.
    const T1 = await newTab(SITE + '/?t=1');
    await waitPanel(/Que doit faire Mowu dans cet onglet/, "la vue « nouvelle tâche »");
    await shot('panneau-nouvelle-tache.png');

    // 1. find → click (asks the permission for this site) → answer.
    script = [
      () => call('find', { query: 'Clique-moi' }),
      (body) => call('click', { ref: (lastText(body).match(/\[(r\d+)\] button "Clique-moi"/) || [])[1] }),
      () => ({ content: 'Terminé : le bouton a été cliqué.' }),
    ];
    let calls0 = modelCalls.length;
    await say('Clique sur le bouton');
    await waitPanel(/Mowu veut cliquer sur le bouton « Clique-moi »/, 'la demande de permission');
    await waitPanel(/sur 127\.0\.0\.1:\d+/, 'le site');
    assert.equal(await groupOf(T1), '✦ Clique sur le bouton|yellow', 'groupe de la tâche en attente');
    await shot('panneau-permission.png');
    await shot('panneau-permission-sombre.png', { dark: true });
    await P(`document.querySelector('.ask.perm:not(.answered) button.primary').click()`);
    await waitPanel(/Terminé : le bouton a été cliqué/, 'la réponse finale');
    assert.equal(modelCalls.length - calls0, 3);
    const tools = modelCalls[calls0].tools.map((t) => t.function.name);
    for (const t of ['read_page', 'fill_form', 'ask_user', 'fill_secret', 'hover', 'download_file', 'upload_file', 'login', 'login_accounts',
      'memory_save', 'remember_task', 'list_files', 'read_file', 'create_file', 'save_file']) assert.ok(tools.includes(t), t);
    await sleep(400);
    assert.equal(await cdp.eval(await cdp.attachToUrl(SITE + '/?t=1'), `!!document.querySelector('pilote-overlay')`), false);
    assert.equal(await groupOf(T1), '✦ Clique sur le bouton|grey');
    console.log('✓ panneau : nouvelle tâche dans un onglet libre → son propre groupe « ✦ Clique sur le bouton » (jaune en attente, gris à la fin) ; permission, find → click → réponse');

    // 2. ask_user with buttons.
    script = [
      () => call('ask_user', { question: 'Quel pays choisir ?', options: ['France', 'Belgique'] }),
      (body) => ({ content: 'Pays retenu : ' + ((lastText(body).match(/« (.*) »/) || [])[1]) }),
    ];
    await say('Choisis un pays');
    await waitPanel(/Quel pays choisir \?/, 'la question');
    await shot('panneau-question.png');
    await shot('panneau-question-sombre.png', { dark: true });
    await P(`[...document.querySelectorAll('.ask .opts button')].find((b) => b.textContent === 'Belgique').click()`);
    await waitPanel(/Pays retenu : Belgique/, 'la réponse après le choix');
    console.log('✓ panneau : question à boutons (ask_user), réponse transmise au modèle');

    // 3. A message typed while the agent works reaches it at the next step.
    script = [
      () => call('wait', { seconds: 2 }),
      (body) => ({ content: lastText(body).includes('Prends plutôt la Belgique') ? 'Consigne reçue en cours de route.' : 'Consigne PERDUE' }),
    ];
    await say('Attends un peu');
    await sleep(700);
    await say('Prends plutôt la Belgique');
    await waitPanel(/Consigne reçue en cours de route/, 'la prise en compte du message');
    console.log("✓ panneau : un message tapé pendant le travail est transmis à l'agent");

    // 4. Secure field: the value goes to the page, never to the model.
    script = [
      () => call('find', { query: 'Recherche' }),
      (body) => call('fill_secret', { ref: (lastText(body).match(/\[(r\d+)\] textbox "Recherche"/) || [])[1], label: 'Code secret' }),
      (body) => ({ content: lastText(body).includes('zorglub') ? 'FUITE' : 'Code saisi sans que je le voie.' }),
    ];
    await say('Saisis le code');
    await waitPanel(/Code secret/, 'le champ sécurisé');
    await P(`document.querySelector('.ask.secret:not(.answered) input').value = 'zorglub'; document.querySelector('.ask.secret:not(.answered) form').requestSubmit()`);
    await waitPanel(/Code saisi sans que je le voie/, 'la fin');
    assert.ok(!JSON.stringify(modelCalls.at(-1)).includes('zorglub'), 'le modèle a vu le secret');
    assert.equal(await cdp.eval(await cdp.attachToUrl(SITE + '/?t=1'), `document.getElementById('q').value`), 'zorglub');
    console.log('✓ panneau : saisie sécurisée remplie dans la page, jamais envoyée au modèle');

    // 5. Memory shared by every task.
    script = [
      () => call('memory_save', { text: "La couleur préférée de l'utilisateur est le vert." }),
      () => ({ content: 'Noté.' }),
    ];
    await say('Retiens que ma couleur préférée est le vert');
    await waitPanel(/Mémorisé : La couleur préférée/, 'la mémorisation');
    await waitPanel(/Noté\./, 'la fin');
    script = [(body) => ({ content: body.messages[0].content.includes('couleur préférée') ? 'Mémoire présente.' : 'Mémoire ABSENTE' })];
    await say('Quelle est ma couleur ?');
    await waitPanel(/Mémoire présente\./, 'la mémoire dans les consignes');
    await nav('memory');
    await waitPane(/La couleur préférée de l'utilisateur est le vert/, 'la mémoire dans Mémoire');
    await shot('panneau-memoire.png');
    await nav('chat');
    console.log('✓ mémoire : memory_save affiché dans le chat, visible dans 🧠, donnée au modèle à la tâche suivante');

    // 6. Files: create, read, upload into a page; download from a site, read it.
    let noteId = null;
    script = [
      () => call('create_file', { name: 'note-e2e.txt', content: 'Bonjour depuis Mowu' }),
      (body) => {
        noteId = (lastText(body).match(/(f\w+) « note-e2e\.txt »/) || [])[1];
        return call('read_file', { id: noteId });
      },
      (body) => (lastText(body).includes('Bonjour depuis Mowu') ? call('navigate', { url: SITE + '/upload' }) : { content: 'LECTURE RATÉE' }),
      () => call('find', { query: 'Pièce jointe' }),
      (body) => call('upload_file', { ref: (lastText(body).match(/\[(r\d+)\]/) || [])[1], file_ids: [noteId] }),
      () => call('get_page_text', {}),
      (body) => ({ content: lastText(body).includes('Reçu note-e2e.txt : Bonjour depuis Mowu') ? 'Note déposée.' : 'DÉPÔT RATÉ' }),
    ];
    await say('Écris une note et dépose-la');
    await waitPanel(/Note déposée\./, 'le dépôt de la note');
    script = [
      () => call('download_file', { url: SITE + '/files/' + CSV }),
      // Already downloaded through MCP above: this copy is named "… (1).csv".
      (body) => call('read_file', { id: (lastText(body).match(/(f\w+) « rapport-e2e[^»]*»/) || [])[1] }),
      (body) => ({ content: lastText(body).includes('a,b') ? 'Rapport lu.' : 'RAPPORT ILLISIBLE' }),
    ];
    await say('Télécharge le rapport et lis-le');
    await waitPanel(/Rapport lu\./, 'la lecture du rapport');
    await waitPanel(/Téléchargé : rapport-e2e/, "l'avis de téléchargement");
    script = [
      () => call('find', { query: 'Télécharger le rapport' }),
      (body) => call('click', { ref: (lastText(body).match(/\[(r\d+)\]/) || [])[1] }),
      (body) => ({ content: /Fichier téléchargé : rapport-e2e/.test(lastText(body)) ? 'Téléchargement vu.' : 'TÉLÉCHARGEMENT NON VU' }),
    ];
    await say('Clique sur le lien de téléchargement');
    await waitPanel(/Téléchargement vu\./, 'le téléchargement par un clic');
    // Attaching a file from the computer (the panel's file picker).
    await P(`(() => { const dt = new DataTransfer(); dt.items.add(new File(['x;y\\n3;4'], 'joint-e2e.csv', { type: 'text/csv' }));
      const i = document.getElementById('attachInput'); i.files = dt.files; i.dispatchEvent(new Event('change')); })()`);
    await sleep(300);
    script = [(body) => ({ content: /joint-e2e\.csv/.test(lastText(body)) ? 'Pièce jointe reçue.' : 'PIÈCE JOINTE ABSENTE' })];
    await say('Voici un fichier');
    await waitPanel(/Pièce jointe reçue\./, 'la pièce jointe');
    await nav('files');
    await waitPane(/note-e2e\.txt[\s\S]*créé par Mowu/, 'les fichiers');
    const filesPane = await paneText();
    assert.match(filesPane, /joint-e2e\.csv/);
    assert.match(filesPane, new RegExp(CSV.replace('.', '\\.')));
    await shot('panneau-fichiers.png');
    await nav('chat');
    console.log('✓ fichiers : create_file → read_file → upload_file dans la page ; download_file ; téléchargement par un clic ; pièce jointe ; liste 📎');

    // 7. The login vault.
    await nav('vault');
    await waitPane(/Créer le coffre/, 'la création du coffre');
    await P(`(() => { const [a, b] = document.querySelectorAll('#pane input[type=password]'); a.value = b.value = 'maitre-e2e-123'; a.closest('form').requestSubmit(); })()`);
    await waitPane(/Déverrouillé/, 'le coffre ouvert');
    const HOST = new URL(SITE).host;
    for (const [label, site, user, pw] of [['Compte test', HOST, 'jean.test', 'mdp-e2e-42'], ['Autre site', 'exemple.com', 'autre', 'autre-mdp']]) {
      await P(`(() => { const f = [...document.querySelectorAll('#pane form.card-form')].at(-1); const i = f.querySelectorAll('input:not([type=checkbox])');
        i[0].value = ${JSON.stringify(label)}; i[1].value = ${JSON.stringify(site)}; i[2].value = ${JSON.stringify(user)}; i[3].value = ${JSON.stringify(pw)}; f.requestSubmit(); })()`);
      await waitPane(new RegExp(label), 'le compte ajouté');
    }
    const stored = await P(`chrome.storage.local.get(null).then((x) => JSON.stringify(x))`);
    assert.ok(!stored.includes('mdp-e2e-42') && !stored.includes('jean.test'), 'identifiants en clair dans le stockage');
    await shot('panneau-identifiants.png');
    await P(`[...document.querySelectorAll('#pane button')].find((b) => b.textContent === 'Verrouiller').click()`);
    await waitPane(/Déverrouiller/, 'le coffre verrouillé');
    await nav('chat');
    let ids = {};
    let refs = {};
    script = [
      () => call('navigate', { url: SITE + '/login' }),
      () => call('read_page', {}),
      (body) => {
        const t = lastText(body);
        refs = { user: (t.match(/\[(r\d+)\] \S+ "Identifiant"/) || [])[1], pw: (t.match(/\[(r\d+)\] \S+ "Mot de passe"/) || [])[1], ok: (t.match(/\[(r\d+)\] button "Se connecter"/) || [])[1] };
        return call('login_accounts', {});
      },
      (body) => {
        const t = lastText(body);
        ids = { test: (t.match(/(a\w+) : « Compte test » — \S+ \(utilisable sur la page actuelle\)/) || [])[1], other: (t.match(/(a\w+) : « Autre site »/) || [])[1] };
        return call('login', { account: ids.other, username_ref: refs.user, password_ref: refs.pw });
      },
      (body) => (/Refusé : le compte « Autre site » est réservé à exemple\.com/.test(lastText(body))
        ? call('login', { account: ids.test, username_ref: refs.pw, password_ref: refs.user }) : { content: 'MAUVAIS SITE ACCEPTÉ' }),
      (body) => (/n'est pas un champ de mot de passe/.test(lastText(body))
        ? call('login', { account: ids.test, username_ref: refs.user, password_ref: refs.pw }) : { content: 'MOT DE PASSE DANS UN CHAMP TEXTE' }),
      () => call('click', { ref: refs.ok }),
      () => call('get_page_text', {}),
      (body) => ({ content: /Connecté en tant que jean\.test/.test(lastText(body)) ? 'Connexion réussie.' : 'CONNEXION RATÉE' }),
    ];
    await say('Connecte-toi');
    await waitPanel(/Mowu a besoin de votre coffre/, 'la demande de déverrouillage');
    await P(`document.querySelector('.ask.secret:not(.answered) input').value = 'mauvais'; document.querySelector('.ask.secret:not(.answered) form').requestSubmit()`);
    await waitPanel(/Mot de passe maître incorrect/, 'le refus du mauvais mot de passe maître');
    await P(`document.querySelector('.ask.secret:not(.answered) input').value = 'maitre-e2e-123'; document.querySelector('.ask.secret:not(.answered) form').requestSubmit()`);
    await waitPanel(/Mowu veut se connecter avec le compte « Compte test »/, 'la demande de connexion');
    await P(`document.querySelector('.ask.perm:not(.answered) button.primary').click()`);
    await waitPanel(/Connexion réussie\./, 'la connexion');
    const loginPage = await cdp.attachToUrl(SITE + '/login');
    assert.equal(await cdp.eval(loginPage, 'window.gotPw'), 'mdp-e2e-42');
    const seen = JSON.stringify(modelCalls);
    assert.ok(!seen.includes('mdp-e2e-42') && !seen.includes('autre-mdp'), 'le modèle a vu un mot de passe du coffre');
    console.log("✓ coffre : création chiffrée (rien en clair), déverrouillage demandé dans le chat (mauvais mot de passe refusé), autre site refusé, mot de passe jamais dans un champ texte, connexion réussie sans que le modèle voie le mot de passe");

    // 8. Saved tasks: remember_task, then run it from ⭐.
    script = [
      () => call('remember_task', { name: 'Tâche e2e', instructions: 'Dis bonjour (tâche e2e enregistrée).' }),
      () => ({ content: 'Tâche notée.' }),
    ];
    await say('Mémorise cette tâche');
    await waitPanel(/Enregistrer la tâche Tâche e2e/, 'la confirmation');
    await P(`[...document.querySelectorAll('.ask.confirm:not(.answered) button')].find((b) => b.textContent === 'Enregistrer').click()`);
    await waitPanel(/Tâche notée\./, 'la fin');
    keyed['Tâche enregistrée « Tâche e2e »'] = [(body) => ({ content: lastText(body).includes('Dis bonjour') ? 'Bonjour de la tâche enregistrée.' : 'CONSIGNE ABSENTE' })];
    await nav('tasks');
    await waitPane(/Tâche e2e/, 'la tâche enregistrée');
    await shot('panneau-taches.png');
    await P(`[...document.querySelectorAll('#pane .item')].find((i) => i.innerText.includes('Tâche e2e')).querySelector('button.primary').click()`);
    await waitPanel(/Bonjour de la tâche enregistrée\./, 'la tâche relancée');
    const T2 = await P(`chrome.tabs.query({ active: true, windowId: ${W} }).then(([t]) => t.id)`);
    assert.notEqual(T2, T1, 'la tâche relancée doit avoir son onglet');
    assert.match(await groupOf(T2), /^✦ Tâche e2e\|/);
    console.log('✓ tâches : remember_task (confirmée), puis ⭐ Lancer → nouvelle tâche dans un nouvel onglet et son groupe');

    // 9. Two tasks at the same time, each in its own group.
    keyed['Tâche A longue'] = [() => call('wait', { seconds: 3 }), () => ({ content: 'A terminée.' })];
    keyed['Tâche B rapide'] = [
      () => call('tabs_list', {}),
      (body) => ({ content: /\(autre tâche de Mowu en cours : ne pas toucher\)/.test(lastText(body)) ? 'B a vu A.' : 'B N’A PAS VU A' }),
    ];
    const T3 = await newTab(SITE + '/?t=3');
    await waitPanel(/Que doit faire Mowu dans cet onglet/, 'la vue nouvelle tâche (A)');
    await say('Tâche A longue');
    await sleep(600);
    const T4 = await newTab(SITE + '/?t=4');
    await waitPanel(/Que doit faire Mowu dans cet onglet[\s\S]*Tâches en cours[\s\S]*Tâche A longue/, 'la vue nouvelle tâche (B), avec A en cours');
    await say('Tâche B rapide');
    await waitPanel(/B a vu A\./, 'la tâche B');
    assert.match(await groupOf(T3), /^✦ Tâche A longue\|blue$/);
    assert.match(await groupOf(T4), /^✦ Tâche B rapide\|/);
    await shot('panneau-deux-taches.png');
    await P(`chrome.tabs.update(${T3}, { active: true })`);
    await waitPanel(/A terminée\./, 'la fin de A');
    assert.match(await groupOf(T3), /\|grey$/);
    console.log("✓ deux tâches en même temps, chacune dans son groupe ; le panneau suit l'onglet affiché ; B voit le groupe de A comme « autre tâche en cours »");

    // 10. History: the panel closes and reopens; a conversation continues with its context.
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1200);
    await waitPanel(/A terminée\./, 'la conversation A après rechargement');
    await P(`chrome.tabs.update(${T1}, { active: true })`);
    await waitPanel(/Pays retenu : Belgique/, 'la conversation 1 après rechargement');
    script = [(body) => ({
      content: JSON.stringify(body.messages).includes('Choisis un pays') && /Conversation reprise/.test(JSON.stringify(body.messages.at(-1)))
        ? 'Reprise avec le contexte.' : 'CONTEXTE PERDU',
    })];
    await say('On continue ?');
    await waitPanel(/Reprise avec le contexte\./, 'la reprise');
    await nav('history');
    await waitPane(/Clique sur le bouton[\s\S]*Reprendre/, "l'historique");
    const hist = await paneText();
    for (const t of ['Tâche A longue', 'Tâche B rapide', 'Tâche e2e']) assert.ok(hist.includes(t), t);
    await shot('panneau-historique.png');
    await P(`[...document.querySelectorAll('#pane .item')].find((i) => i.innerText.includes('Tâche B rapide')).querySelector('button.primary').click()`);
    await waitPanel(/B a vu A\./, 'la conversation B rouverte depuis l’historique');
    assert.equal(await P(`chrome.tabs.query({ active: true, windowId: ${W} }).then(([t]) => t.id)`), T4);
    console.log("✓ historique : conversations rechargées après fermeture du panneau, reprise avec tout le contexte, « Reprendre » rouvre l'onglet de la tâche");

    // 11. An MCP connector (in conversation B, whose own script is over).
    keyed = {};
    const mcp = await startFakeMcp({});
    try {
      await P(`chrome.storage.local.set({ connectors: [{ id: 'c1', name: 'Demo outils', url: ${JSON.stringify(mcp.url)}, auth: 'none', enabled: true }] })`);
      script = [
        (body) => call(body.tools.map((t) => t.function.name).find((n) => n.endsWith('__add')) || 'ABSENT', { a: 2, b: 3 }),
        (body) => ({ content: /\b5\b/.test(lastText(body)) ? 'Connecteur : 2 + 3 = 5.' : 'CONNECTEUR EN ÉCHEC : ' + lastText(body) }),
      ];
      await say('Additionne 2 et 3 avec le connecteur');
      await waitPanel(/Mowu veut utiliser l'outil « add » du connecteur Demo outils/, 'la permission du connecteur');
      await P(`document.querySelector('.ask.perm:not(.answered) button.primary').click()`);
      await waitPanel(/Connecteur : 2 \+ 3 = 5\./, "l'appel au connecteur");
      await nav('connectors');
      await waitPane(/Demo outils/, 'le connecteur dans Connecteurs');
      await shot('panneau-connecteurs.png');
      await nav('chat');
      console.log('✓ connecteur MCP : outils du serveur donnés au modèle, permission demandée, appel réussi');
    } finally {
      await mcp.close();
    }

    // 12. Assistant: Auto mode, adaptive model, folded steps, copy, thumbs, sub-agents,
    //     Plan mode, dictation, compaction, export / import, about page.
    await P(`chrome.storage.local.set({ connectors: [] })`);
    await P(`chrome.storage.local.get('settings').then(({ settings }) => chrome.storage.local.set({ settings: {
      ...settings, mode: 'auto', adaptive: true, subAgents: true,
      profiles: { ...settings.profiles, custom: { ...settings.profiles.custom, tiers: { fast: 'faux-rapide', strong: 'faux-puissant' } } } } }))`);
    await cdp.send('Page.reload', {}, sessionId);
    await sleep(1200);
    const T5 = await newTab(SITE + '/?t=5');
    await waitPanel(/Que doit faire Mowu dans cet onglet/, 'la vue « nouvelle tâche »');
    assert.match(await P(`document.getElementById('modeBtn').innerText`), /Auto/);

    // Auto: no permission card; a multi-step request goes to the strong model.
    script = [
      () => call('find', { query: 'Clique-moi' }),
      (body) => call('click', { ref: (lastText(body).match(/\[(r\d+)\] button "Clique-moi"/) || [])[1] }),
      () => ({ content: 'Cliqué sans demander.' }),
    ];
    calls0 = modelCalls.length;
    await say('Clique sur le bouton puis vérifie le résultat');
    await waitPanel(/Cliqué sans demander\./, 'la réponse en mode Auto');
    // Every conversation stays in #chat; only the one shown is visible.
    const VIS = (sel) => `[...document.querySelectorAll('#chat ${sel}')].filter((e) => e.offsetParent !== null)`;
    assert.equal(await P(`${VIS('.ask.perm')}.length`), 0, 'permission demandée en mode Auto');
    assert.equal(modelCalls[calls0].model, 'faux-puissant', 'modèle adaptatif : tâche en plusieurs étapes');
    assert.match(await panelText(), /Puissant · faux-puissant — tâche en plusieurs étapes/);
    const steps = JSON.parse(await P(`(() => { const g = ${VIS('details.steps')}.at(-1);
      return JSON.stringify({ open: g.open, rows: g.querySelectorAll('details.tool').length, what: g.querySelector('.what').textContent }); })()`));
    assert.deepEqual(steps, { open: false, rows: 2, what: '2 actions · voir le détail' });
    await shot('panneau-reponse.png');
    console.log('✓ mode Auto (aucune permission), modèle adaptatif « Puissant », étapes repliées en une ligne');

    // A simple request goes to the fast model; copy; thumbs down teaches Mowu.
    script = [() => ({ content: 'Une page de test avec un bouton.' })];
    calls0 = modelCalls.length;
    await say('Résume cette page');
    await waitPanel(/Une page de test avec un bouton\./, 'la réponse rapide');
    assert.equal(modelCalls[calls0].model, 'faux-rapide', 'modèle adaptatif : demande simple');
    const lastAnswer = `${VIS('.msg.assistant')}.at(-1)`;
    await P(`${lastAnswer}.querySelector('[aria-label="Copier la réponse"]').click()`);
    await sleep(200);
    assert.equal(await P(`${lastAnswer}.querySelector('[aria-label="Copier la réponse"]').classList.contains('done')`), true, 'copie');
    await P(`${lastAnswer}.querySelector('[aria-label="Mauvaise réponse"]').click()`);
    await sleep(150);
    await P(`[...document.querySelectorAll('.why .chip')].find((b) => b.textContent === 'Trop long').click();
      document.querySelector('.why input').value = 'Une phrase suffit.'`);
    await shot('panneau-retour.png');
    await P(`document.querySelector('.why').requestSubmit()`);
    await waitPanel(/je m’en souviendrai/, 'le merci après le pouce baissé');
    const fb = JSON.parse(await P(`chrome.storage.local.get('feedback').then(({ feedback }) => JSON.stringify(feedback))`));
    assert.equal(fb.length, 1);
    assert.deepEqual([fb[0].rating, fb[0].reasons, fb[0].comment, fb[0].request], ['down', ['long'], 'Une phrase suffit.', 'Résume cette page']);
    script = [(body) => ({ content: /Answer more briefly[\s\S]*Une phrase suffit\./.test(String(body.messages[0].content)) ? 'Retour pris en compte.' : 'RETOUR IGNORÉ' })];
    calls0 = modelCalls.length;
    await say('Encore une petite question');
    await waitPanel(/Retour pris en compte\./, 'le retour dans les consignes');
    assert.equal(modelCalls[calls0].model, 'faux-modele', 'modèle adaptatif : demande courante');
    await P(`${lastAnswer}.querySelector('[aria-label="Bonne réponse"]').click()`);
    await waitPanel(/Je garde ce style/, 'le merci après le pouce levé');
    assert.equal(await P(`chrome.storage.local.get('feedback').then(({ feedback }) => feedback.filter((f) => f.rating === 'up').length)`), 1);
    console.log('✓ modèle « Rapide » pour une demande simple, copier, 👎 avec raison → consigne au tour suivant, 👍 retenu');

    // Sub-agents, in parallel, each on its tier.
    script = [
      () => call('delegate', { jobs: [
        { task: 'Résume ce texte en une phrase.', input: 'Un long texte de test.', tier: 'fast' },
        { task: 'Compare ces deux offres.', input: 'A : 10 €, B : 12 €', tier: 'strong' },
      ] }),
      (body) => ({ content: /Sous-agent 1 \(Rapide · faux-rapide\)[\s\S]*Résume ce texte[\s\S]*Sous-agent 2 \(Puissant · faux-puissant\)[\s\S]*Compare ces deux offres/.test(lastText(body))
        ? 'Les sous-agents ont répondu.' : 'SOUS-AGENTS EN ÉCHEC : ' + lastText(body) }),
    ];
    const sub0 = subCalls.length;
    await say('Fais travailler des sous-agents');
    await waitPanel(/Les sous-agents ont répondu\./, 'les sous-agents');
    assert.deepEqual(subCalls.slice(sub0).map((b) => b.model).sort(), ['faux-puissant', 'faux-rapide']);
    assert.ok(subCalls.slice(sub0).every((b) => b.tools.every((t) => ['read_file', 'list_files'].includes(t.function.name))), 'outils des sous-agents');
    console.log('✓ sous-agents : deux tâches en parallèle, sur les modèles Rapide et Puissant');

    // Plan mode, from the mode menu: nothing happens on the site before the plan is approved.
    await P(`document.getElementById('modeBtn').click()`);
    await sleep(200);
    await shot('panneau-modes.png');
    await P(`document.querySelector('#modeMenu .mode-plan').click()`);
    await sleep(200);
    assert.match(await P(`document.getElementById('modeBtn').innerText`), /Planifier/);
    script = [
      () => call('click', { ref: 'r1' }),
      (body) => (/Proposez d'abord votre plan/.test(lastText(body))
        ? call('propose_plan', { summary: 'Cliquer sur le bouton de la page.', steps: ['Trouver le bouton « Clique-moi »', 'Cliquer dessus'], sites: ['127.0.0.1'] })
        : { content: 'ACTION NON BLOQUÉE' }),
      () => call('find', { query: 'Clique-moi' }),
      (body) => call('click', { ref: (lastText(body).match(/\[(r\d+)\] button "Clique-moi"/) || [])[1] }),
      () => ({ content: 'Plan exécuté.' }),
    ];
    calls0 = modelCalls.length;
    await say('Clique encore sur le bouton');
    await waitPanel(/Mon plan[\s\S]*Trouver le bouton/, 'la carte du plan');
    assert.ok(modelCalls[calls0].tools.some((t) => t.function.name === 'propose_plan'), 'propose_plan proposé au modèle');
    assert.equal(modelCalls[calls0].model, 'faux-puissant', 'mode Planifier : modèle Puissant');
    await shot('panneau-plan.png');
    await shot('panneau-plan-sombre.png', { dark: true });
    await P(`[...document.querySelectorAll('.ask.plan:not(.answered) button')].find((b) => b.textContent.includes('Approuver')).click()`);
    await waitPanel(/Plan exécuté\./, 'la fin du plan');
    assert.equal(modelCalls.length - calls0, 5);
    await P(`document.getElementById('modeBtn').click()`);
    await P(`document.querySelector('#modeMenu .mode-auto').click()`);
    console.log('✓ mode Planifier : action refusée avant le plan, carte « Mon plan », exécution après « Approuver »');

    // Dictation (fake recognizer): the words land in the input; the answer is read aloud.
    await P(`
      window.__spoken = [];
      window.SpeechRecognition = class {
        start() {
          const said = (isFinal) => this.onresult && this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: 'Résume cette page' }], { isFinal })] });
          setTimeout(() => said(false), 150);
          setTimeout(() => { window.__barSeen = !!document.querySelector('.composer-box.listening'); said(true); }, 400);
          setTimeout(() => this.onend && this.onend(), 600);
        }
        stop() {}
        abort() {}
      };
      const query = navigator.permissions.query.bind(navigator.permissions);
      navigator.permissions.query = (d) => (d && d.name === 'microphone' ? Promise.resolve({ state: 'granted' }) : query(d));
      speechSynthesis.speak = (u) => { window.__spoken.push(u.text); setTimeout(() => u.onend && u.onend(), 10); };
      true`);
    script = [() => ({ content: 'Résumé de la page dictée.' })];
    calls0 = modelCalls.length;
    assert.equal(await P(`document.getElementById('mic').hidden`), false, 'bouton micro absent');
    await P(`document.getElementById('mic').click()`);
    await sleep(900); // the fake recognizer ends after 600 ms
    assert.equal(await P(`document.getElementById('mic').classList.contains('listening')`), false, 'dictée terminée');
    await waitFor(() => P(`document.getElementById('input').value`), /^Résume cette page$/, 'le texte dicté');
    assert.equal(await P(`window.__barSeen`), true, "barre d'écoute");
    await P(`document.getElementById('send').click()`);
    await waitPanel(/Résumé de la page dictée\./, 'la réponse à la dictée');
    assert.equal(modelCalls[calls0].model, 'faux-rapide');
    await sleep(300);
    assert.ok((await P(`window.__spoken.join('|')`)).includes('Résumé de la page dictée.'), 'réponse lue à voix haute');
    console.log('✓ dictée : texte dicté dans la zone de saisie, réponse lue à voix haute');

    // show_answer: the answer page comes to the front, at the passage, highlighted; Mowu stays there.
    script = [
      () => call('tab_open', { url: SITE + '/page2?reponse=1' }),
      () => call('show_answer', { text: 'Deuxième page' }),
      (body) => ({ content: /surligné[\s\S]*Deuxième page/.test(lastText(body)) ? 'La réponse est sur la page 2.' : 'SHOW_ANSWER EN ÉCHEC : ' + lastText(body) }),
    ];
    calls0 = modelCalls.length;
    await say('Montre-moi la réponse');
    await waitPanel(/La réponse est sur la page 2\./, 'la réponse montrée dans sa page');
    assert.ok(modelCalls[calls0].tools.some((t) => t.function.name === 'show_answer'), 'show_answer proposé au modèle');
    await sleep(600);
    assert.match(await P(`chrome.tabs.query({ active: true, windowId: ${W} }).then(([t]) => t.url)`), /\/page2\?reponse=1$/, "l'onglet de la réponse doit rester affiché");
    assert.equal(await cdp.eval(await cdp.attachToUrl(SITE + '/page2?reponse=1'),
      `CSS.highlights.has('pilote-answer') ? [...CSS.highlights.get('pilote-answer')][0].toString() : 'AUCUN SURLIGNAGE'`), 'Deuxième page');
    assert.match(await panelText(), /La réponse est sur la page 2\./, 'le panneau garde la conversation');
    console.log("✓ show_answer : la page de la réponse passe au premier plan, au passage surligné, et y reste");

    // Compaction: earlier turns lose screenshots and long results, the same way every time.
    const comp = JSON.parse(await P(`import('/sidepanel/compact.js').then((m) => {
      const convo = [
        { role: 'user', text: 'Q1' },
        { role: 'assistant', text: '', toolCalls: [{ id: 'a', name: 'screenshot', args: {} }], raw: [{ type: 'thinking' }], rawKind: 'anthropic' },
        { role: 'tool', results: [{ id: 'a', name: 'screenshot', content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }, { type: 'text', text: 'x'.repeat(5000) }] }] },
        { role: 'assistant', text: 'R1', toolCalls: [] },
        { role: 'user', text: 'Q2' },
        { role: 'assistant', text: '', toolCalls: [{ id: 'b', name: 'screenshot', args: {} }] },
        { role: 'tool', results: [{ id: 'b', name: 'screenshot', content: [{ type: 'image', data: 'BBBB', mimeType: 'image/png' }] }] },
      ];
      const before = m.estimateTokens(convo);
      const saved = m.lightCompact(convo);
      const snapshot = JSON.stringify(convo);
      const again = m.lightCompact(convo);
      return JSON.stringify({ before, saved, again, same: snapshot === JSON.stringify(convo), raw: 'raw' in convo[1],
        img: convo[2].results[0].content[0].type, len: convo[2].results[0].content[1].text.length, current: convo[6].results[0].content[0].type });
    })`));
    assert.ok(comp.saved > 1500, JSON.stringify(comp));
    assert.deepEqual([comp.again, comp.same, comp.raw, comp.img, comp.current], [0, true, false, 'text', 'image']);
    assert.ok(comp.len < 1400);
    await P(`document.getElementById('compactBtn').click()`);
    await waitPanel(/Conversation compactée/, 'la compaction');
    assert.equal(summaryCalls.length, 1);
    assert.match(summaryCalls[0].messages[1].content, /Clique sur le bouton puis vérifie le résultat/);
    assert.ok(!summaryCalls[0].tools, 'un appel sans outils ne doit pas envoyer de liste vide');
    script = [(body) => {
      const all = JSON.stringify(body.messages.slice(1)); // the conversation, without the instructions
      return { content: all.includes('RÉSUMÉ-E2E') && !all.includes('Clique sur le bouton puis') ? 'Je repars du résumé.' : 'RÉSUMÉ PERDU' };
    }];
    await say('Et maintenant ?');
    await waitPanel(/Je repars du résumé\./, 'la suite après compaction');
    console.log('✓ compaction : captures et longs résultats retirés des tours passés (identique à chaque tour), résumé par le modèle à la demande');

    // Your data: export (no keys, no vault, no secret), Markdown brief, import that merges.
    await P(`chrome.storage.local.get('settings').then(({ settings }) => chrome.storage.local.set({ settings: {
      ...settings, profiles: { ...settings.profiles, custom: { ...settings.profiles.custom, key: 'cle-secrete-e2e' } } } }))`);
    const exp = JSON.parse(await P(`import('/sidepanel/profile.js').then(async (m) => {
      const p = await m.exportProfile();
      return JSON.stringify({ p, md: m.profileToMarkdown(p) });
    })`));
    const pj = JSON.stringify(exp.p);
    assert.equal(exp.p.$schema, 'mowu.profile');
    assert.equal(exp.p.version, 1);
    assert.equal(exp.p.user.preferences.mode, 'auto');
    assert.ok(exp.p.memory.some((m) => /couleur préférée/.test(m.text)), 'mémoire exportée');
    assert.ok(exp.p.saved_tasks.some((t) => t.name === 'Tâche e2e'), 'tâches exportées');
    assert.ok(exp.p.feedback.some((f) => f.rating === 'down' && f.reasons.includes('long')), 'retours exportés');
    assert.ok(exp.p.conversations.length >= 5 && pj.includes('Choisis un pays'), 'conversations exportées');
    for (const secret of ['cle-secrete-e2e', 'maitre-e2e-123', 'mdp-e2e-42', 'zorglub']) assert.ok(!pj.includes(secret), `secret exporté : ${secret}`);
    assert.match(exp.md, /^# Profil Mowu/);
    assert.match(exp.md, /couleur préférée/);
    assert.match(exp.md, /Answer more briefly/);
    const got = JSON.parse(await P(`import('/sidepanel/profile.js').then(async (m) => {
      const p = ${JSON.stringify(exp.p)};
      p.memory.push({ text: 'Import e2e : thé vert le matin.' });
      p.saved_tasks.push({ name: 'Tâche importée e2e', instructions: 'Ouvre la page 2.' });
      return JSON.stringify(await m.importProfile(p));
    })`));
    assert.deepEqual([got.memory, got.tasks, got.conversations, got.sites], [1, 1, 0, 0], JSON.stringify(got));
    assert.ok(await P(`chrome.storage.local.get('memory').then(({ memory }) => memory.some((m) => m.text.includes('thé vert')))`));
    await P(`chrome.storage.local.get('settings').then(({ settings }) => chrome.storage.local.set({ settings: {
      ...settings, profiles: { ...settings.profiles, custom: { ...settings.profiles.custom, key: '' } } } }))`);
    console.log('✓ vos données : export JSON (schéma mowu.profile, sans clé, coffre ni secret), brief Markdown, import qui fusionne sans doublons');

    // Help and about.
    await P(`document.getElementById('helpBtn').click()`);
    await waitPane(/Lowa ! Moi, c’est Mowu/, "l'aide");
    await shot('panneau-aide.png');
    await P(`document.querySelector('#pane .about-link').click()`);
    const aboutText = await waitPane(/Gam’in Tech SAS/, 'la page À propos');
    assert.match(aboutText, /Version 0\.3\.0/);
    assert.match(aboutText, /Licence MIT/);
    assert.match(aboutText, /gamin\.kids/);
    assert.match(aboutText, /l’assistant de Gam’in, le compagnon de l’équipe/);
    await shot('panneau-a-propos.png');
    await shot('panneau-a-propos-sombre.png', { dark: true });
    await nav('chat');
    console.log('✓ aide et page À propos (Gam’in Tech, licence MIT, version)');

    // A new tab on a site used before: Mowu suggests from the habits.
    await newTab(SITE + '/?t=6');
    await waitPanel(/Mowu vous suggère[\s\S]*(souvent sur|dernière demande sur) 127\.0\.0\.1/, 'les suggestions');
    await shot('panneau-suggestions.png');
    await shot('panneau-suggestions-sombre.png', { dark: true });
    console.log('✓ nouvelle tâche : Mowu suggère selon les habitudes');

    // Setting: limit the agent to its task's tab group.
    await cdp.eval(sessionId, `chrome.storage.local.get('settings').then(({ settings }) =>
      chrome.storage.local.set({ settings: { ...settings, tabAccess: 'group' } }))`);
    list = textOf(await bridge.call('tabs_list'));
    assert.match(list, /Aucun onglet dans le groupe de cette tâche/);
    r = await bridge.call('get_page_text', { tabId: mainTab });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /limité l'agent à ce groupe/);
    r = await bridge.call('group_tabs', { tabIds: [mainTab], title: 'X' });
    assert.equal(r.isError, true);
    r = await bridge.call('tab_open', { url: SITE + '/page2' });
    assert.ok(!r.isError, textOf(r));
    list = textOf(await bridge.call('tabs_list'));
    assert.match(list, /Accès limité au groupe de cette tâche/);
    assert.match(list, /Groupe « ✦ OpenCode » — groupId \d+, (blue|grey)/);
    assert.match(list, /Page 2/);
    assert.doesNotMatch(list, /Page de test/);
    console.log('✓ réglage « Seulement le groupe de la tâche » respecté');

    r = await bridge.call('tab_close', {});
    assert.match(textOf(r), /fermé/);
    console.log('✓ tab_close');
    console.log('\nTous les tests de bout en bout passent.');
  } finally {
    bridge.child.stdin.end();
    try { await cdp?.send('Browser.close'); } catch {}
    chrome.kill();
    site.close();
    await sleep(300);
    // Chrome may still be writing its profile for a moment.
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await sleep(300);
      }
    }
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error('ÉCHEC :', e);
    process.exit(1);
  },
);
