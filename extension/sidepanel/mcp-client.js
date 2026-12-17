// MCP client of the side panel: remote MCP servers ("connectors") over
// Streamable HTTP, or the older HTTP+SSE transport, with no authentication,
// a bearer token, or OAuth (MCP authorization: discovery, dynamic client
// registration, PKCE, refresh). Their tools are offered to the agent.
//
// Storage (chrome.storage.local):
//   connectors       [{ id, name, url, auth: 'none'|'bearer'|'oauth', token?, enabled }]
//   connectorTokens  { [connectorId]: { access_token, refresh_token, expires_at,
//                      client_id, client_secret?, token_endpoint, auth_method, ... } }

const PROTOCOL = '2025-06-18';
const CONNECTORS_KEY = 'connectors';
const TOKENS_KEY = 'connectorTokens';
const CLIENT_INFO = { name: 'Mowu', version: '0.1.0' };
const INIT_PARAMS = { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT_INFO };
const MAX_TEXT = 60000;

class ConnectorError extends Error {
  constructor(message, { needsAuth = false, legacy = false, notSse = false } = {}) {
    super(message);
    this.needsAuth = needsAuth;
    this.legacy = legacy;
    this.notSse = notSse;
  }
}

const needsAuthError = (c) =>
  new ConnectorError(`Le connecteur ${c.name} demande une connexion : cliquez sur « Se connecter » dans Connecteurs.`, { needsAuth: true });

// ---------------------------------------------------------------- storage

export async function listConnectors() {
  const { [CONNECTORS_KEY]: list } = await chrome.storage.local.get(CONNECTORS_KEY);
  return Array.isArray(list) ? list : [];
}

export async function saveConnectors(list) {
  await chrome.storage.local.set({ [CONNECTORS_KEY]: list });
  // Sessions of removed, disabled or changed connectors are dropped.
  for (const [id, entry] of sessions) {
    const c = list.find((x) => x.id === id);
    if (!c || c.enabled === false || sessionKey(c) !== entry.key) dropSession(id);
  }
  const all = await allTokens();
  const kept = Object.fromEntries(Object.entries(all).filter(([id]) => list.some((c) => c.id === id)));
  if (Object.keys(kept).length !== Object.keys(all).length) await chrome.storage.local.set({ [TOKENS_KEY]: kept });
}

async function allTokens() {
  const { [TOKENS_KEY]: all } = await chrome.storage.local.get(TOKENS_KEY);
  return all && typeof all === 'object' ? all : {};
}

async function getTokens(id) {
  return (await allTokens())[id] || null;
}

async function setTokens(id, value) {
  const all = { ...(await allTokens()) };
  if (value) all[id] = value;
  else delete all[id];
  await chrome.storage.local.set({ [TOKENS_KEY]: all });
}

// Has the user signed in to this OAuth connector?
export async function hasTokens(connectorId) {
  const t = await getTokens(connectorId);
  return !!(t && t.access_token);
}

export async function forgetTokens(connectorId) {
  await setTokens(connectorId, null);
  dropSession(connectorId);
}

// ---------------------------------------------------------------- helpers

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new ConnectorError(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function drain(res) {
  try {
    await res.body?.cancel();
  } catch {
    /* already consumed */
  }
}

function clip(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

async function fetchOrFail(c, url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ConnectorError(`Connecteur ${c.name} injoignable : ${e.message}`);
  }
}

async function httpError(c, res) {
  let detail = '';
  try {
    detail = clip((await res.text()).replace(/\s+/g, ' ').trim(), 200);
  } catch {
    /* no body */
  }
  return new ConnectorError(`Connecteur ${c.name} : erreur HTTP ${res.status}${detail ? ` (${detail})` : ''}.`);
}

// Server-sent events from a fetch body.
async function* sseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let ev = { event: '', data: [] };
  const line = function* (l) {
    if (l === '') {
      if (ev.data.length) yield { event: ev.event || 'message', data: ev.data.join('\n') };
      ev = { event: '', data: [] };
      return;
    }
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    const field = i < 0 ? l : l.slice(0, i);
    let value = i < 0 ? '' : l.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') ev.event = value;
    else if (field === 'data') ev.data.push(value);
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (;;) {
        const m = /\r\n|\r|\n/.exec(buf);
        if (!m) break;
        // A lone \r at the end may be the first half of \r\n.
        if (m[0] === '\r' && m.index === buf.length - 1) break;
        const l = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        yield* line(l);
      }
    }
    if (buf) yield* line(buf);
    yield* line('');
  } finally {
    reader.cancel().catch(() => {});
  }
}

function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(n = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

function parseWwwAuthenticate(header) {
  const out = {};
  if (!header) return out;
  const re = /([a-zA-Z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  let m;
  while ((m = re.exec(header))) out[m[1].toLowerCase()] = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3];
  return out;
}

async function getJson(url) {
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json', 'MCP-Protocol-Version': PROTOCOL } });
    if (!res.ok) {
      await drain(res);
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

// /.well-known/<name> for a URL: path-aware form first, then at the root.
function wellKnown(url, name) {
  const u = new URL(url);
  const path = u.pathname.replace(/\/+$/, '');
  const list = [];
  if (path && path !== '/') list.push(`${u.origin}/.well-known/${name}${path}`);
  list.push(`${u.origin}/.well-known/${name}`);
  return list;
}

// ---------------------------------------------------------------- auth

const refreshing = new Map();

async function authHeaders(c) {
  if (c.auth === 'bearer') return c.token ? { Authorization: `Bearer ${c.token}` } : {};
  if (c.auth !== 'oauth') return {};
  let t = await getTokens(c.id);
  if (!t || !t.access_token) throw needsAuthError(c);
  if (t.expires_at && t.expires_at - 60000 < Date.now()) {
    if (!t.refresh_token) throw needsAuthError(c);
    t = await refreshTokens(c);
  }
  return { Authorization: `Bearer ${t.access_token}` };
}

function clientAuth(t, form, headers) {
  if (t.auth_method === 'client_secret_basic' && t.client_secret) {
    headers.Authorization = 'Basic ' + btoa(`${encodeURIComponent(t.client_id)}:${encodeURIComponent(t.client_secret)}`);
  } else {
    form.set('client_id', t.client_id);
    if (t.auth_method === 'client_secret_post' && t.client_secret) form.set('client_secret', t.client_secret);
  }
}

async function tokenRequest(t, form) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  clientAuth(t, form, headers);
  const res = await fetch(t.token_endpoint, { method: 'POST', headers, body: form.toString() });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok || !data || !data.access_token) {
    const why = data && (data.error_description || data.error);
    throw new ConnectorError(`Échec de l'obtention du jeton${why ? ` : ${why}` : ` (HTTP ${res.status})`}.`);
  }
  return {
    ...t,
    access_token: data.access_token,
    token_type: data.token_type || 'Bearer',
    refresh_token: data.refresh_token || t.refresh_token || null,
    expires_at: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : null,
    scope: data.scope || t.scope || null,
  };
}

// Refresh the access token (one refresh at a time per connector).
function refreshTokens(c) {
  if (refreshing.has(c.id)) return refreshing.get(c.id);
  const p = (async () => {
    const t = await getTokens(c.id);
    if (!t || !t.refresh_token || !t.token_endpoint) throw needsAuthError(c);
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
    if (t.resource) form.set('resource', t.resource);
    let next;
    try {
      next = await tokenRequest(t, form);
    } catch {
      throw needsAuthError(c);
    }
    await setTokens(c.id, next);
    return next;
  })().finally(() => refreshing.delete(c.id));
  refreshing.set(c.id, p);
  return p;
}

async function discoverAuthServer(c) {
  // 1. Ask the server: a 401 names its protected-resource metadata.
  let challenge = {};
  try {
    const res = await fetch(c.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT_PARAMS }),
    });
    if (res.status === 401) challenge = parseWwwAuthenticate(res.headers.get('www-authenticate'));
    await drain(res);
  } catch (e) {
    throw new ConnectorError(`Connecteur ${c.name} injoignable : ${e.message}`);
  }

  // 2. Protected-resource metadata.
  let prm = null;
  if (challenge.resource_metadata) prm = await getJson(new URL(challenge.resource_metadata, c.url).href);
  if (!prm) {
    for (const u of wellKnown(c.url, 'oauth-protected-resource')) {
      prm = await getJson(u);
      if (prm) break;
    }
  }
  const issuer = prm && Array.isArray(prm.authorization_servers) && prm.authorization_servers[0]
    ? prm.authorization_servers[0]
    : new URL(c.url).origin; // older servers: the MCP origin is the authorization server

  // 3. Authorization-server metadata.
  const candidates = [...wellKnown(issuer, 'oauth-authorization-server'), ...wellKnown(issuer, 'openid-configuration')];
  const issuerPath = new URL(issuer).pathname.replace(/\/+$/, '');
  if (issuerPath) candidates.push(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`);
  let meta = null;
  for (const u of candidates) {
    meta = await getJson(u);
    if (meta && meta.authorization_endpoint && meta.token_endpoint) break;
    meta = null;
  }
  if (!meta) {
    if (prm) throw new ConnectorError(`Connecteur ${c.name} : serveur d'autorisation introuvable (${issuer}).`);
    if (!challenge.resource_metadata && Object.keys(challenge).length === 0) {
      throw new ConnectorError(`Le connecteur ${c.name} ne propose pas de connexion OAuth : choisissez « Aucune » ou « Jeton ».`);
    }
    const o = new URL(c.url).origin;
    meta = { authorization_endpoint: `${o}/authorize`, token_endpoint: `${o}/token`, registration_endpoint: `${o}/register` };
  }
  const methods = meta.code_challenge_methods_supported;
  if (Array.isArray(methods) && methods.length && !methods.includes('S256')) {
    throw new ConnectorError(`Connecteur ${c.name} : le serveur n'accepte pas PKCE S256, connexion impossible.`);
  }
  const scope = challenge.scope || (prm && Array.isArray(prm.scopes_supported) ? prm.scopes_supported.join(' ') : '');
  return { meta, resource: (prm && prm.resource) || c.url, scope };
}

async function registerClient(c, meta, redirectUri, previous) {
  if (previous && previous.client_id && previous.token_endpoint === meta.token_endpoint && previous.redirect_uri === redirectUri) {
    return { client_id: previous.client_id, client_secret: previous.client_secret, auth_method: previous.auth_method };
  }
  if (!meta.registration_endpoint) {
    throw new ConnectorError(`Le connecteur ${c.name} ne permet pas l'inscription automatique de Mowu : utilisez un jeton (Bearer).`);
  }
  const supported = meta.token_endpoint_auth_methods_supported;
  const wanted = !Array.isArray(supported) || supported.includes('none')
    ? 'none'
    : supported.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic';
  const res = await fetch(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'Mowu',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: wanted,
    }),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok || !data || !data.client_id) {
    const why = data && (data.error_description || data.error);
    throw new ConnectorError(`Connecteur ${c.name} : inscription de Mowu refusée${why ? ` (${why})` : ` (HTTP ${res.status})`}.`);
  }
  return {
    client_id: data.client_id,
    client_secret: data.client_secret,
    auth_method: data.token_endpoint_auth_method || wanted,
  };
}

// Sign in to an OAuth connector: opens the provider's page in a window.
export async function authorize(connectorId) {
  const c = (await listConnectors()).find((x) => x.id === connectorId);
  if (!c) throw new ConnectorError('Connecteur introuvable.');
  if (c.auth !== 'oauth') throw new ConnectorError(`Le connecteur ${c.name} n'utilise pas OAuth.`);

  const { meta, resource, scope } = await discoverAuthServer(c);
  const redirectUri = chrome.identity.getRedirectURL('mcp');
  const client = await registerClient(c, meta, redirectUri, await getTokens(c.id));

  const verifier = randomString(48);
  const state = randomString(16);
  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', client.client_id);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('code_challenge', await pkceChallenge(verifier));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('resource', resource);
  if (scope) url.searchParams.set('scope', scope);

  let redirect;
  try {
    redirect = await chrome.identity.launchWebAuthFlow({ url: url.href, interactive: true });
  } catch (e) {
    throw new ConnectorError(`Connexion à ${c.name} interrompue : ${e.message}`);
  }
  if (!redirect) throw new ConnectorError(`Connexion à ${c.name} interrompue.`);
  const back = new URL(redirect);
  const p = back.searchParams;
  if (p.get('error')) throw new ConnectorError(`Connexion à ${c.name} refusée : ${p.get('error_description') || p.get('error')}.`);
  if (p.get('state') !== state) throw new ConnectorError(`Connexion à ${c.name} : réponse inattendue (state), réessayez.`);
  const code = p.get('code');
  if (!code) throw new ConnectorError(`Connexion à ${c.name} : aucun code reçu.`);

  const base = {
    ...client,
    token_endpoint: meta.token_endpoint,
    redirect_uri: redirectUri,
    resource,
  };
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource });
  const tokens = await tokenRequest(base, form);
  await setTokens(c.id, tokens);
  dropSession(c.id);
  return { ok: true };
}

// ---------------------------------------------------------------- sessions

class Session {
  constructor(c) {
    this.c = c;
    this.url = c.url;
    this.nextId = 0;
    this.sessionId = null;
    this.protocolVersion = null;
    this.serverInfo = {};
    this.legacy = null;
    this.dead = false;
  }

  async connect() {
    try {
      await this.initStreamable();
    } catch (e) {
      if (!e.legacy) throw e;
      try {
        await this.initLegacy();
      } catch (e2) {
        if (e2.notSse) throw new ConnectorError(`Connecteur ${this.c.name} : ce n'est pas un serveur MCP reconnu (${e.message}).`);
        throw e2;
      }
    }
    return this;
  }

  applyInit(result) {
    this.protocolVersion = (result && result.protocolVersion) || PROTOCOL;
    this.serverInfo = (result && result.serverInfo) || {};
  }

  request(method, params, opts = {}) {
    if (this.dead) return Promise.reject(new ConnectorError(`Connecteur ${this.c.name} : connexion fermée.`));
    return this.legacy ? this.legacyRequest(method, params, opts) : this.streamableRequest(method, params, opts);
  }

  close() {
    this.dead = true;
    if (this.legacy) {
      this.legacy.ctrl.abort();
      for (const p of this.legacy.pending.values()) p.reject(new ConnectorError(`Connecteur ${this.c.name} : connexion fermée.`));
      this.legacy.pending.clear();
    } else if (this.sessionId) {
      authHeaders(this.c)
        .then((h) => fetch(this.url, { method: 'DELETE', headers: { ...h, 'Mcp-Session-Id': this.sessionId } }))
        .then(drain, () => {});
    }
  }

  // ---- Streamable HTTP

  async headers() {
    const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(await authHeaders(this.c)) };
    if (this.sessionId) h['Mcp-Session-Id'] = this.sessionId;
    if (this.protocolVersion) h['MCP-Protocol-Version'] = this.protocolVersion;
    return h;
  }

  async post(body, signal) {
    return fetchOrFail(this.c, this.url, { method: 'POST', headers: await this.headers(), body: JSON.stringify(body), signal });
  }

  // After a 401: refresh the OAuth token and try once more.
  async retryAfter401(res, again) {
    await drain(res);
    if (this.c.auth === 'oauth') {
      try {
        await refreshTokens(this.c);
      } catch {
        throw needsAuthError(this.c);
      }
      const res2 = await again();
      if (res2.status !== 401) return res2;
      await drain(res2);
      throw needsAuthError(this.c);
    }
    if (this.c.auth === 'bearer') {
      throw new ConnectorError(`Le connecteur ${this.c.name} a refusé le jeton : vérifiez-le dans Connecteurs.`, { needsAuth: true });
    }
    throw new ConnectorError(
      `Le connecteur ${this.c.name} demande une connexion : choisissez « OAuth automatique » ou « Jeton » dans Connecteurs.`,
      { needsAuth: true },
    );
  }

  async initStreamable() {
    this.sessionId = null;
    this.protocolVersion = null;
    const result = await this.streamableRequest('initialize', INIT_PARAMS, { initializing: true, timeoutMs: 20000 });
    this.applyInit(result);
    await this.streamableNotify('notifications/initialized');
  }

  async streamableNotify(method, params) {
    try {
      const res = await this.post({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
      await drain(res);
    } catch {
      /* a lost notification is not fatal */
    }
  }

  async streamableRequest(method, params, opts = {}) {
    const { initializing = false, timeoutMs = 60000, retried = false } = opts;
    const id = ++this.nextId;
    const body = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res = await this.post(body, ctrl.signal);
      if (res.status === 401) res = await this.retryAfter401(res, () => this.post(body, ctrl.signal));
      if (initializing && [400, 404, 405].includes(res.status)) {
        await drain(res);
        throw new ConnectorError(`HTTP ${res.status}`, { legacy: true });
      }
      if (res.status === 404 && this.sessionId && !retried && !initializing) {
        // The server forgot our session: start a new one, once.
        await drain(res);
        clearTimeout(timer);
        await this.initStreamable();
        return this.streamableRequest(method, params, { ...opts, retried: true });
      }
      if (!res.ok) throw await httpError(this.c, res);
      if (initializing) {
        const sid = res.headers.get('mcp-session-id');
        if (sid) this.sessionId = sid;
      }
      const msg = await this.readResponse(res, id);
      if (msg.error) throw new ConnectorError(`${this.c.name} : ${msg.error.message || 'erreur'} (code ${msg.error.code}).`);
      return msg.result;
    } catch (e) {
      if (e.name === 'AbortError') {
        throw new ConnectorError(`Connecteur ${this.c.name} : pas de réponse après ${Math.round(timeoutMs / 1000)} s.`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async readResponse(res, id) {
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (type.includes('text/event-stream')) {
      for await (const ev of sseEvents(res.body)) {
        if (ev.event !== 'message') continue;
        let parsed;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          continue;
        }
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!m || typeof m !== 'object') continue;
          if (m.method && m.id !== undefined) this.answerServer(m);
          else if (m.id === id && !m.method) return m;
        }
      }
      throw new ConnectorError(`${this.c.name} : le flux s'est terminé sans réponse.`);
    }
    const raw = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new ConnectorError(`${this.c.name} : réponse illisible (${type || 'sans type'}).`);
    }
    const m = (Array.isArray(parsed) ? parsed : [parsed]).find((x) => x && x.id === id);
    if (!m) throw new ConnectorError(`${this.c.name} : réponse sans rapport avec la requête.`);
    return m;
  }

  // Requests from the server: answer ping, decline the rest.
  answerServer(m) {
    const reply = m.method === 'ping'
      ? { jsonrpc: '2.0', id: m.id, result: {} }
      : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Méthode non prise en charge par Mowu' } };
    const send = this.legacy ? this.legacyPost(reply) : this.post(reply).then(drain);
    Promise.resolve(send).catch(() => {});
  }

  // ---- legacy HTTP + SSE

  async initLegacy() {
    const ctrl = new AbortController();
    this.legacy = { ctrl, pending: new Map(), endpoint: null };
    const open = async () =>
      fetchOrFail(this.c, this.url, { headers: { Accept: 'text/event-stream', ...(await authHeaders(this.c)) }, signal: ctrl.signal });
    let res;
    try {
      res = await open();
      if (res.status === 401) res = await this.retryAfter401(res, open);
    } catch (e) {
      this.legacy = null;
      throw e;
    }
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (!res.ok || !type.includes('text/event-stream')) {
      await drain(res);
      this.legacy = null;
      ctrl.abort();
      throw new ConnectorError(`HTTP ${res.status}`, { notSse: true });
    }
    let gotEndpoint;
    const endpoint = new Promise((resolve) => (gotEndpoint = resolve));
    this.readLegacy(res.body, gotEndpoint);
    try {
      this.legacy.endpoint = await withTimeout(endpoint, 10000, `Connecteur ${this.c.name} : le serveur SSE n'a pas donné son adresse d'envoi.`);
      const result = await this.legacyRequest('initialize', INIT_PARAMS, { timeoutMs: 20000 });
      this.applyInit(result);
      await this.legacyPost({ jsonrpc: '2.0', method: 'notifications/initialized' }).catch(() => {});
    } catch (e) {
      this.close();
      throw e;
    }
  }

  async readLegacy(body, gotEndpoint) {
    const L = this.legacy;
    try {
      for await (const ev of sseEvents(body)) {
        if (ev.event === 'endpoint') {
          gotEndpoint(new URL(ev.data.trim(), this.url).href);
          continue;
        }
        if (ev.event !== 'message') continue;
        let parsed;
        try {
          parsed = JSON.parse(ev.data);
        } catch {
          continue;
        }
        for (const m of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!m || typeof m !== 'object') continue;
          if (m.method && m.id !== undefined) this.answerServer(m);
          else if (!m.method && L.pending.has(m.id)) {
            L.pending.get(m.id).resolve(m);
            L.pending.delete(m.id);
          }
        }
      }
    } catch {
      /* stream aborted or broken */
    }
    this.dead = true;
    for (const p of L.pending.values()) p.reject(new ConnectorError(`Connecteur ${this.c.name} : connexion fermée.`));
    L.pending.clear();
  }

  async legacyPost(body) {
    const res = await fetchOrFail(this.c, this.legacy.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(await authHeaders(this.c)) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await httpError(this.c, res);
    await drain(res);
  }

  async legacyRequest(method, params, { timeoutMs = 60000 } = {}) {
    const id = ++this.nextId;
    const L = this.legacy;
    const answer = new Promise((resolve, reject) => L.pending.set(id, { resolve, reject }));
    try {
      await this.legacyPost({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      const msg = await withTimeout(answer, timeoutMs, `Connecteur ${this.c.name} : pas de réponse après ${Math.round(timeoutMs / 1000)} s.`);
      if (msg.error) throw new ConnectorError(`${this.c.name} : ${msg.error.message || 'erreur'} (code ${msg.error.code}).`);
      return msg.result;
    } finally {
      L.pending.delete(id);
    }
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < 50; page++) {
      const r = await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs: 30000 });
      tools.push(...((r && r.tools) || []));
      cursor = r && r.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }
}

const sessions = new Map(); // connectorId -> { key, ready: Promise<Session>, session }

const sessionKey = (c) => JSON.stringify([c.url, c.auth, c.auth === 'bearer' ? c.token || '' : '']);

function dropSession(id) {
  const entry = sessions.get(id);
  if (!entry) return;
  sessions.delete(id);
  entry.session.close();
}

function getSession(c) {
  const key = sessionKey(c);
  const entry = sessions.get(c.id);
  if (entry && entry.key === key && !entry.session.dead) return entry.ready;
  if (entry) dropSession(c.id);
  const session = new Session(c);
  const ready = session.connect();
  sessions.set(c.id, { key, session, ready });
  ready.catch(() => {
    if (sessions.get(c.id)?.session === session) sessions.delete(c.id);
  });
  return ready;
}

// ---------------------------------------------------------------- tools

function slug(s, max = 20) {
  const out = String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase()
    .slice(0, max)
    .replace(/_+$/, '');
  return out || 'mcp';
}

function safeSchema(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { type: 'object', properties: {} };
  if (s.type && s.type !== 'object') return { type: 'object', properties: {} };
  const out = { ...s, type: 'object' };
  delete out.$schema;
  if (!out.properties || typeof out.properties !== 'object' || Array.isArray(out.properties)) out.properties = {};
  if (out.required !== undefined && !Array.isArray(out.required)) delete out.required;
  return out;
}

const toolIndex = new Map(); // qualified name -> { connectorId, toolName }

// The tools of every enabled connector, for the agent.
export async function connectorTools({ timeoutMs = 8000 } = {}) {
  const list = (await listConnectors()).filter((c) => c.enabled !== false);
  const settled = await Promise.all(
    list.map((c) =>
      withTimeout(
        getSession(c).then((s) => s.listTools()),
        timeoutMs,
        `Connecteur ${c.name} injoignable : pas de réponse après ${Math.round(timeoutMs / 1000)} s.`,
      ).then(
        (tools) => ({ c, tools }),
        (error) => {
          if (!error.needsAuth) dropSession(c.id); // a timed-out session is not reused
          return { c, error };
        },
      ),
    ),
  );

  const tools = [];
  const errors = [];
  const used = new Set();
  toolIndex.clear();
  for (const { c, tools: list2, error } of settled) {
    if (error) {
      errors.push({ connector: c.name, connectorId: c.id, message: error.message, needsAuth: !!error.needsAuth });
      continue;
    }
    const prefix = slug(c.name);
    for (const t of list2) {
      if (!t || !t.name) continue;
      const base = `${prefix}__${String(t.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
      let name = base;
      for (let n = 2; used.has(name); n++) name = `${base.slice(0, 64 - String(n).length - 1)}_${n}`;
      used.add(name);
      toolIndex.set(name, { connectorId: c.id, toolName: t.name });
      tools.push({
        name,
        description: clip(`[${c.name}] ${t.description || t.title || t.name}`, 1024),
        inputSchema: safeSchema(t.inputSchema),
        connectorId: c.id,
        toolName: t.name,
      });
    }
  }
  return { tools, errors };
}

const textBlock = (text) => ({ type: 'text', text: clip(text, MAX_TEXT) });

function convertResult(r) {
  const content = [];
  for (const c of (r && r.content) || []) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'text') content.push(textBlock(c.text));
    else if (c.type === 'image' && c.data) content.push({ type: 'image', data: c.data, mimeType: c.mimeType || 'image/png' });
    else if (c.type === 'audio') content.push(textBlock(`[Contenu audio${c.mimeType ? ` (${c.mimeType})` : ''}, non transmis]`));
    else if (c.type === 'resource') {
      const res = c.resource || {};
      if (typeof res.text === 'string') content.push(textBlock(`[Ressource ${res.uri || ''}${res.mimeType ? ` (${res.mimeType})` : ''}]\n${res.text}`));
      else content.push(textBlock(`[Ressource binaire ${res.uri || ''}${res.mimeType ? ` (${res.mimeType})` : ''}, non transmise]`));
    } else if (c.type === 'resource_link') {
      const what = c.title || c.name || '';
      content.push(textBlock(`[Lien vers une ressource${what ? ` « ${what} »` : ''} : ${c.uri}${c.mimeType ? ` (${c.mimeType})` : ''}${c.description ? ` — ${c.description}` : ''}]`));
    } else content.push(textBlock(`[Contenu de type ${c.type}]`));
  }
  if (!content.length && r && r.structuredContent !== undefined) content.push(textBlock(JSON.stringify(r.structuredContent, null, 2)));
  if (!content.length) content.push(textBlock('(résultat vide)'));
  return { content, isError: !!(r && r.isError) };
}

// Call a connector's tool by its qualified name ("slug__tool").
export async function callConnectorTool(qualifiedName, args) {
  let entry = toolIndex.get(qualifiedName);
  if (!entry) {
    await connectorTools().catch(() => {});
    entry = toolIndex.get(qualifiedName);
  }
  if (!entry) {
    return { content: [textBlock(`Outil ${qualifiedName} inconnu : son connecteur a peut-être été retiré ou désactivé.`)], isError: true };
  }
  const c = (await listConnectors()).find((x) => x.id === entry.connectorId);
  if (!c || c.enabled === false) {
    return { content: [textBlock(`Le connecteur de l'outil ${qualifiedName} a été retiré ou désactivé.`)], isError: true };
  }
  try {
    const session = await getSession(c);
    const r = await session.request('tools/call', { name: entry.toolName, arguments: args || {} }, { timeoutMs: 120000 });
    return convertResult(r);
  } catch (e) {
    if (!e.needsAuth) dropSession(c.id);
    return { content: [textBlock(e.message)], isError: true };
  }
}

// Check a connector (not necessarily saved): connect and count its tools.
export async function testConnector(connector) {
  const session = new Session(connector);
  try {
    await withTimeout(session.connect(), 20000, `Connecteur ${connector.name} injoignable : pas de réponse après 20 s.`);
    const tools = await session.listTools();
    return { ok: true, toolCount: tools.length, serverName: session.serverInfo.name || '', needsAuth: false, error: null };
  } catch (e) {
    return { ok: false, toolCount: 0, serverName: '', needsAuth: !!e.needsAuth, error: e.message };
  } finally {
    session.close();
  }
}
