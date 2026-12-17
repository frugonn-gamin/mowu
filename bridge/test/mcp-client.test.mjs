// Tests of the side panel's MCP client (extension/sidepanel/mcp-client.js)
// against fake MCP servers, with a minimal fake `chrome` API.
// Run from bridge/: node test/mcp-client.test.mjs

import assert from 'node:assert/strict';
import http from 'node:http';
import { startFakeMcp } from './fake-mcp.mjs';

// ---------------------------------------------------------------- fake chrome

const store = {};
let authWindows = 0;
globalThis.chrome = {
  storage: {
    local: {
      async get(keys) {
        const list = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
        const out = {};
        for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
        return out;
      },
      async set(obj) {
        for (const [k, v] of Object.entries(obj)) store[k] = structuredClone(v);
      },
      async remove(keys) {
        for (const k of [].concat(keys)) delete store[k];
      },
    },
  },
  identity: {
    getRedirectURL: (path = '') => `https://fakeextensionid.chromiumapp.org/${path}`,
    // The fake /authorize redirects at once: follow it and hand back the URL.
    async launchWebAuthFlow({ url, interactive }) {
      assert.equal(interactive, true);
      authWindows++;
      const res = await fetch(url, { redirect: 'manual' });
      const location = res.headers.get('location');
      if (!location) throw new Error(`pas de redirection (HTTP ${res.status} ${await res.text()})`);
      return location;
    },
  },
};

const mcp = await import('../../extension/sidepanel/mcp-client.js');
const text = (r) => r.content.map((c) => c.text || '').join('\n');
const servers = [];
const start = async (opts) => {
  const s = await startFakeMcp(opts);
  servers.push(s);
  return s;
};

async function main() {
  // ------------------------------------------------ Streamable HTTP
  const plain = await start();
  await mcp.saveConnectors([{ id: 'a', name: 'Démo Outils', url: plain.url, auth: 'none', enabled: true }]);
  let { tools, errors } = await mcp.connectorTools();
  assert.deepEqual(errors, []);
  assert.deepEqual(tools.map((t) => t.name), ['demo_outils__add', 'demo_outils__echo'], 'pagination suivie');
  assert.ok(tools[0].description.startsWith('[Démo Outils] '));
  assert.equal(tools[1].toolName, 'echo');
  assert.equal(tools[1].connectorId, 'a');
  assert.equal(tools[1].inputSchema.type, 'object');
  assert.equal(tools[1].inputSchema.$schema, undefined);
  let r = await mcp.callConnectorTool('demo_outils__add', { a: 2, b: 3 });
  assert.equal(r.isError, false);
  assert.equal(text(r), '5');
  r = await mcp.callConnectorTool('demo_outils__echo', { text: 'Bonjour' });
  assert.equal(text(r), 'Bonjour');
  assert.ok(plain.stats.sseResponses >= 2 && plain.stats.jsonResponses >= 2, 'réponses JSON et SSE');
  assert.equal(plain.stats.missingVersion, 0, 'en-tête MCP-Protocol-Version envoyé');
  await new Promise((res) => setTimeout(res, 100));
  assert.ok(plain.stats.pingAnswers >= 1, 'ping du serveur pendant un flux SSE : répondu');
  assert.equal(plain.stats.initialize, 1, 'session réutilisée');
  r = await mcp.callConnectorTool('inconnu__outil', {});
  assert.equal(r.isError, true);
  // The server forgets the session: the client initializes again, once.
  plain.forgetSessions();
  r = await mcp.callConnectorTool('demo_outils__add', { a: 10, b: 5 });
  assert.equal(text(r), '15');
  assert.equal(plain.stats.initialize, 2);
  let t = await mcp.testConnector({ id: 'x', name: 'Test', url: plain.url, auth: 'none' });
  assert.deepEqual(t, { ok: true, toolCount: 2, serverName: 'fake-mcp', needsAuth: false, error: null });
  console.log('✓ Streamable HTTP : outils listés (pagination), appels en JSON et en SSE, session renouvelée');

  // ------------------------------------------------ legacy HTTP + SSE
  const old = await start({ legacySse: true });
  t = await mcp.testConnector({ id: 'b', name: 'Ancien', url: old.url, auth: 'none' });
  assert.equal(t.ok, true, t.error);
  assert.equal(t.toolCount, 2);
  await mcp.saveConnectors([{ id: 'b', name: 'Ancien', url: old.url, auth: 'none', enabled: true }]);
  ({ tools, errors } = await mcp.connectorTools());
  assert.deepEqual(errors, []);
  assert.deepEqual(tools.map((x) => x.name), ['ancien__add', 'ancien__echo']);
  r = await mcp.callConnectorTool('ancien__add', { a: 1, b: 2 });
  assert.equal(text(r), '3');
  console.log('✓ ancien transport HTTP + SSE');

  // ------------------------------------------------ bearer token
  const guarded = await start({ bearerToken: 'jeton-correct' });
  t = await mcp.testConnector({ id: 'c', name: 'Gardé', url: guarded.url, auth: 'bearer', token: 'faux' });
  assert.equal(t.ok, false);
  assert.equal(t.needsAuth, true);
  assert.match(t.error, /jeton/);
  t = await mcp.testConnector({ id: 'c', name: 'Gardé', url: guarded.url, auth: 'none' });
  assert.equal(t.needsAuth, true);
  t = await mcp.testConnector({ id: 'c', name: 'Gardé', url: guarded.url, auth: 'bearer', token: 'jeton-correct' });
  assert.equal(t.ok, true, t.error);
  console.log('✓ jeton Bearer (refusé, absent, accepté)');

  // ------------------------------------------------ OAuth
  const account = await start({ oauth: true });
  const conn = { id: 'd', name: 'Mon compte', url: account.url, auth: 'oauth', enabled: true };
  await mcp.saveConnectors([conn]);
  t = await mcp.testConnector(conn);
  assert.equal(t.needsAuth, true);
  assert.match(t.error, /Se connecter/);
  ({ tools, errors } = await mcp.connectorTools());
  assert.equal(tools.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].needsAuth, true);
  assert.equal(authWindows, 0, "aucune fenêtre ouverte sans qu'on le demande");

  assert.deepEqual(await mcp.authorize('d'), { ok: true });
  assert.equal(authWindows, 1);
  assert.equal(account.stats.registrations, 1);
  assert.equal(account.stats.tokens, 1);
  assert.equal(await mcp.hasTokens('d'), true);
  ({ tools, errors } = await mcp.connectorTools());
  assert.deepEqual(errors, []);
  assert.deepEqual(tools.map((x) => x.name), ['mon_compte__add', 'mon_compte__echo']);
  r = await mcp.callConnectorTool('mon_compte__add', { a: 1, b: 1 });
  assert.equal(text(r), '2');

  // Access token refused -> refresh, then it works.
  account.expireAccessTokens();
  r = await mcp.callConnectorTool('mon_compte__add', { a: 2, b: 2 });
  assert.equal(r.isError, false, text(r));
  assert.equal(text(r), '4');
  assert.equal(account.stats.refreshes, 1);

  // Token about to expire -> refreshed before the call.
  store.connectorTokens.d.expires_at = Date.now() + 10000;
  r = await mcp.callConnectorTool('mon_compte__echo', { text: 'ok' });
  assert.equal(text(r), 'ok');
  assert.equal(account.stats.refreshes, 2);

  // Refresh refused -> the user must sign in again; no window opened by itself.
  account.revokeRefreshTokens();
  account.expireAccessTokens();
  r = await mcp.callConnectorTool('mon_compte__add', { a: 3, b: 3 });
  assert.equal(r.isError, true);
  assert.match(text(r), /Se connecter/);
  assert.equal(authWindows, 1);

  // Signing in again reuses the registered client.
  await mcp.authorize('d');
  assert.equal(account.stats.registrations, 1);
  r = await mcp.callConnectorTool('mon_compte__add', { a: 3, b: 3 });
  assert.equal(text(r), '6');
  assert.ok(!JSON.stringify(r).includes('at-'), 'pas de jeton dans les résultats');
  await mcp.forgetTokens('d');
  assert.equal(await mcp.hasTokens('d'), false);
  console.log("✓ OAuth : découverte, inscription, PKCE, connexion, rafraîchissement (après 401 et avant expiration), reconnexion");

  // ------------------------------------------------ dead, hanging and duplicate connectors
  const hang = http.createServer(() => {}); // never answers
  await new Promise((res) => hang.listen(0, '127.0.0.1', res));
  const hangUrl = `http://127.0.0.1:${hang.address().port}/mcp`;
  await mcp.saveConnectors([
    { id: 'e', name: 'Démo', url: plain.url, auth: 'none', enabled: true },
    { id: 'f', name: 'Démo', url: plain.url, auth: 'none', enabled: true },
    { id: 'g', name: 'Mort', url: 'http://127.0.0.1:1/mcp', auth: 'none', enabled: true },
    { id: 'h', name: 'Muet', url: hangUrl, auth: 'none', enabled: true },
    { id: 'i', name: 'Éteint', url: plain.url, auth: 'none', enabled: false },
  ]);
  const t0 = Date.now();
  ({ tools, errors } = await mcp.connectorTools({ timeoutMs: 600 }));
  assert.ok(Date.now() - t0 < 3000, 'un connecteur muet ne bloque pas les autres');
  assert.deepEqual(tools.map((x) => x.name), ['demo__add', 'demo__echo', 'demo__add_2', 'demo__echo_2']);
  assert.deepEqual(errors.map((e) => e.connector).sort(), ['Mort', 'Muet']);
  assert.ok(errors.every((e) => /injoignable/.test(e.message)), JSON.stringify(errors));
  r = await mcp.callConnectorTool('demo__add_2', { a: 4, b: 4 });
  assert.equal(text(r), '8');
  hang.closeAllConnections();
  hang.close();
  console.log('✓ connecteurs mort, muet (délai), désactivé et en double');

  await mcp.saveConnectors([]);
}

try {
  await main();
  for (const s of servers) await s.close();
  console.log('\nTous les tests MCP passent.');
  process.exit(0);
} catch (e) {
  console.error('ÉCHEC :', e);
  process.exit(1);
}
