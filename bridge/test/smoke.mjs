// End-to-end test of the bridge without Chrome: a fake extension answers the
// calls, and MCP requests are written to the bridges' stdin.
//   node test/smoke.mjs

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const PORT = 20000 + Math.floor(Math.random() * 20000);
const SERVER = fileURLToPath(new URL('../server.js', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startBridge(name, env = {}) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, PILOTE_PORT: String(PORT), PILOTE_EXTENSION_WAIT_MS: '1500', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const waiting = new Map();
  let id = 0;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
  child.stderr.on('data', (d) => process.stderr.write(`  [${name}] ${d}`));
  return {
    child,
    rpc(method, params) {
      const n = ++id;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
      return new Promise((resolve, reject) => {
        waiting.set(n, resolve);
        setTimeout(() => reject(new Error(`${name} ${method}: no answer`)), 10000);
      });
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
  };
}

// A stand-in for the Chrome extension, reconnecting like the real one.
function fakeExtension() {
  const ext = { calls: [], sock: null, closed: false };
  const connect = () => {
    if (ext.closed) return;
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: 'chrome-extension://abcdefghijklmnop' });
    sock.on('open', () => { ext.sock = sock; sock.send(JSON.stringify({ type: 'hello', version: 'test' })); });
    sock.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.type !== 'call') return;
      ext.calls.push(msg);
      sock.send(JSON.stringify({
        type: 'result',
        id: msg.id,
        result: { content: [{ type: 'text', text: `ok ${msg.tool} ${JSON.stringify(msg.args)}` }] },
      }));
    });
    sock.on('error', () => {});
    sock.on('close', () => setTimeout(connect, 300));
  };
  connect();
  return ext;
}

function textOf(res) {
  return res.result.content.map((c) => c.text).join('\n');
}

async function main() {
  console.log(`port ${PORT}`);

  // 1. MCP handshake
  const a = startBridge('A');
  const init = await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'pilote');
  a.notify('notifications/initialized');
  const list = await a.rpc('tools/list', {});
  assert.ok(list.result.tools.length >= 15);
  assert.ok(list.result.tools.every((t) => t.inputSchema && t.inputSchema.type === 'object'));
  console.log(`✓ initialize + tools/list (${list.result.tools.length} outils)`);

  // 2. no extension yet → a clear error
  const noExt = await a.rpc('tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(noExt.result.isError, true);
  assert.match(textOf(noExt), /n'est pas connectée/);
  console.log('✓ erreur claire sans extension');

  // 3. unknown method / tool
  const unknown = await a.rpc('resources/list', {});
  assert.equal(unknown.error.code, -32601);
  const badTool = await a.rpc('tools/call', { name: 'nope', arguments: {} });
  assert.equal(badTool.error.code, -32602);
  console.log('✓ méthode et outil inconnus refusés');

  // 4. a web page origin is refused
  const refused = await new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${PORT}`, { origin: 'https://evil.example' });
    s.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    s.on('open', () => resolve('open'));
    s.on('error', () => {});
  });
  assert.equal(refused, 403);
  console.log('✓ origine web refusée (403)');

  // 5. calls reach the extension and come back
  const ext = fakeExtension();
  await sleep(500);
  const nav = await a.rpc('tools/call', { name: 'navigate', arguments: { url: 'example.com' } });
  assert.equal(textOf(nav), 'ok navigate {"url":"example.com"}');
  console.log('✓ appel relayé à l’extension');

  // 6. a second bridge on the same port relays through the first
  const b = startBridge('B');
  await b.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await sleep(500);
  const viaB = await b.rpc('tools/call', { name: 'find', arguments: { query: 'Connexion' } });
  assert.equal(textOf(viaB), 'ok find {"query":"Connexion"}');
  console.log('✓ deuxième session relayée par la première');

  // 7. the first bridge exits: the second takes over
  a.child.stdin.end();
  await sleep(2500);
  const afterFailover = await b.rpc('tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(textOf(afterFailover), 'ok tabs_list {}');
  console.log('✓ reprise après la fermeture du premier pont');

  ext.closed = true;
  ext.sock?.close();
  b.child.stdin.end();
  console.log('\nTous les tests passent.');
}

main().then(
  () => setTimeout(() => process.exit(0), 300),
  (e) => {
    console.error('ÉCHEC :', e);
    process.exit(1);
  },
);
