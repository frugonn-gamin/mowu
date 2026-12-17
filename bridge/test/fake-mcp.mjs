// A small MCP server for tests: Streamable HTTP (some answers in JSON, some
// as SSE) or the legacy HTTP+SSE transport, tools `add` and `echo`, and
// optionally a bearer token or a minimal OAuth authorization server
// (discovery, dynamic registration, PKCE, refresh) whose /authorize
// redirects at once, so a test needs no clicks.

import http from 'node:http';
import crypto from 'node:crypto';

const TOOLS = [
  {
    name: 'add',
    description: 'Additionne a et b.',
    inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
  },
  {
    name: 'echo',
    description: 'Renvoie le texte reçu.',
    inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
  },
];

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n = 16) => b64url(crypto.randomBytes(n));

export function startFakeMcp({ oauth = false, legacySse = false, bearerToken = null, tokenTtl = 3600 } = {}) {
  const stats = {
    initialize: 0, toolsList: 0, toolsCall: 0, jsonResponses: 0, sseResponses: 0, missingVersion: 0,
    unauthorized: 0, pingAnswers: 0, registrations: 0, authorizations: 0, tokens: 0, refreshes: 0, legacyStreams: 0, deletes: 0,
  };
  const sessions = new Set();
  const clients = new Map(); // client_id -> { redirect_uris }
  const codes = new Map(); // code -> { client_id, challenge, redirect_uri, resource }
  const access = new Map(); // access token -> expiry (ms)
  const refresh = new Map(); // refresh token -> client_id
  const legacy = new Map(); // legacy session id -> SSE response
  let base = '';

  const mcpPath = legacySse ? '/sse' : '/mcp';

  function cors(req, res) {
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
  }

  function json(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let data = '';
      req.on('data', (d) => (data += d));
      req.on('end', () => resolve(data));
    });
  }

  // Is the request allowed? Answers 401 itself when not.
  function authorized(req, res) {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (oauth) {
      const exp = token && access.get(token);
      if (exp && exp > Date.now()) return true;
      stats.unauthorized++;
      res.writeHead(401, {
        'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource${mcpPath}", scope="mcp:tools"`,
        'Content-Type': 'application/json',
      });
      res.end(JSON.stringify({ error: 'invalid_token' }));
      return false;
    }
    if (bearerToken) {
      if (token === bearerToken) return true;
      stats.unauthorized++;
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_token' }));
      return false;
    }
    return true;
  }

  // JSON-RPC request -> { result } or { error }
  function handle(msg) {
    const p = msg.params || {};
    switch (msg.method) {
      case 'initialize':
        stats.initialize++;
        return { result: { protocolVersion: p.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake-mcp', version: '1.0.0' } } };
      case 'ping':
        return { result: {} };
      case 'tools/list':
        stats.toolsList++;
        return { result: p.cursor === 'p2' ? { tools: [TOOLS[1]] } : { tools: [TOOLS[0]], nextCursor: 'p2' } };
      case 'tools/call': {
        stats.toolsCall++;
        const a = p.arguments || {};
        if (p.name === 'add') return { result: { content: [{ type: 'text', text: String(Number(a.a) + Number(a.b)) }] } };
        if (p.name === 'echo') return { result: { content: [{ type: 'text', text: String(a.text) }], structuredContent: { echo: a.text } } };
        return { result: { content: [{ type: 'text', text: `Outil inconnu : ${p.name}` }], isError: true } };
      }
      default:
        return { error: { code: -32601, message: `Method not found: ${msg.method}` } };
    }
  }

  async function streamable(req, res) {
    if (req.method === 'GET') {
      res.writeHead(405, { Allow: 'POST, DELETE' });
      return res.end();
    }
    if (req.method === 'DELETE') {
      stats.deletes++;
      sessions.delete(req.headers['mcp-session-id']);
      res.writeHead(200);
      return res.end();
    }
    if (req.method !== 'POST') {
      res.writeHead(405);
      return res.end();
    }
    if (!authorized(req, res)) return;
    let msg;
    try {
      msg = JSON.parse(await readBody(req));
    } catch {
      return json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    // Notifications and responses (to our ping): accepted, no body.
    if (msg.id === undefined || !msg.method) {
      if (msg.id === 'srv-1' && msg.result) stats.pingAnswers++;
      res.writeHead(202);
      return res.end();
    }
    if (msg.method === 'initialize') {
      const sid = rand();
      sessions.add(sid);
      stats.jsonResponses++;
      return json(res, 200, { jsonrpc: '2.0', id: msg.id, ...handle(msg) }, { 'Mcp-Session-Id': sid });
    }
    if (!sessions.has(req.headers['mcp-session-id'])) {
      return json(res, 404, { jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Session not found' } });
    }
    if (!req.headers['mcp-protocol-version']) stats.missingVersion++;
    const reply = { jsonrpc: '2.0', id: msg.id, ...handle(msg) };
    if (msg.method === 'tools/call') {
      // As SSE, after a ping request and a notification, split in chunks.
      stats.sseResponses++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(': bonjour\n\n');
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', method: 'ping' })}\n\n`);
      res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\r\n\r\n`);
      const text = `event: message\ndata: ${JSON.stringify(reply)}\n\n`;
      res.write(text.slice(0, 7));
      setTimeout(() => {
        res.write(text.slice(7));
        res.end();
      }, 20);
      return;
    }
    stats.jsonResponses++;
    return json(res, 200, reply);
  }

  async function legacyTransport(req, res, url) {
    if (url.pathname === '/sse' && req.method === 'GET') {
      if (!authorized(req, res)) return;
      stats.legacyStreams++;
      const sid = rand();
      legacy.set(sid, res);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`event: endpoint\ndata: /messages?sessionId=${sid}\n\n`);
      req.on('close', () => legacy.delete(sid));
      return;
    }
    if (url.pathname === '/sse') {
      // Not a Streamable HTTP server.
      res.writeHead(405, { Allow: 'GET' });
      return res.end();
    }
    if (url.pathname === '/messages' && req.method === 'POST') {
      if (!authorized(req, res)) return;
      const stream = legacy.get(url.searchParams.get('sessionId'));
      if (!stream) {
        res.writeHead(404);
        return res.end('unknown session');
      }
      let msg;
      try {
        msg = JSON.parse(await readBody(req));
      } catch {
        res.writeHead(400);
        return res.end();
      }
      res.writeHead(202);
      res.end('Accepted');
      if (msg.id !== undefined && msg.method) {
        stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...handle(msg) })}\n\n`);
      }
      return;
    }
    res.writeHead(404);
    res.end();
  }

  async function oauthServer(req, res, url) {
    const p = url.pathname;
    if (p === `/.well-known/oauth-protected-resource${mcpPath}` || p === '/.well-known/oauth-protected-resource') {
      return json(res, 200, { resource: `${base}${mcpPath}`, authorization_servers: [base], scopes_supported: ['mcp:tools'] });
    }
    if (p === '/.well-known/oauth-authorization-server') {
      return json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (p === '/register' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return json(res, 400, { error: 'invalid_client_metadata' });
      }
      if (!Array.isArray(body.redirect_uris) || !body.redirect_uris.length) return json(res, 400, { error: 'invalid_redirect_uri' });
      stats.registrations++;
      const client_id = 'client-' + rand(8);
      clients.set(client_id, { redirect_uris: body.redirect_uris });
      return json(res, 201, { client_id, redirect_uris: body.redirect_uris, token_endpoint_auth_method: 'none', grant_types: body.grant_types });
    }
    if (p === '/authorize' && req.method === 'GET') {
      const q = url.searchParams;
      const client = clients.get(q.get('client_id'));
      const bad = !client ? 'unknown client'
        : !client.redirect_uris.includes(q.get('redirect_uri')) ? 'bad redirect_uri'
        : q.get('response_type') !== 'code' ? 'bad response_type'
        : q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge') ? 'PKCE required'
        : q.get('resource') !== `${base}${mcpPath}` ? 'bad resource'
        : null;
      if (bad) {
        res.writeHead(400);
        return res.end(bad);
      }
      stats.authorizations++;
      const code = rand();
      codes.set(code, { client_id: q.get('client_id'), challenge: q.get('code_challenge'), redirect_uri: q.get('redirect_uri') });
      const to = new URL(q.get('redirect_uri'));
      to.searchParams.set('code', code);
      if (q.get('state')) to.searchParams.set('state', q.get('state'));
      res.writeHead(302, { Location: to.href });
      return res.end();
    }
    if (p === '/token' && req.method === 'POST') {
      const f = new URLSearchParams(await readBody(req));
      const issue = (client_id) => {
        const at = 'at-' + rand();
        const rt = 'rt-' + rand();
        access.set(at, Date.now() + tokenTtl * 1000);
        refresh.set(rt, client_id);
        return { access_token: at, token_type: 'Bearer', expires_in: tokenTtl, refresh_token: rt, scope: 'mcp:tools' };
      };
      if (f.get('grant_type') === 'authorization_code') {
        const c = codes.get(f.get('code'));
        codes.delete(f.get('code'));
        if (!c || c.client_id !== f.get('client_id') || c.redirect_uri !== f.get('redirect_uri')) return json(res, 400, { error: 'invalid_grant' });
        const challenge = b64url(crypto.createHash('sha256').update(f.get('code_verifier') || '').digest());
        if (challenge !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        stats.tokens++;
        return json(res, 200, issue(c.client_id));
      }
      if (f.get('grant_type') === 'refresh_token') {
        const owner = refresh.get(f.get('refresh_token'));
        if (!owner || owner !== f.get('client_id')) return json(res, 400, { error: 'invalid_grant' });
        refresh.delete(f.get('refresh_token')); // rotation
        stats.refreshes++;
        return json(res, 200, issue(owner));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    return null;
  }

  const server = http.createServer(async (req, res) => {
    cors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    const url = new URL(req.url, base);
    if (oauth && (url.pathname.startsWith('/.well-known/') || ['/register', '/authorize', '/token'].includes(url.pathname))) {
      if ((await oauthServer(req, res, url)) !== null || res.writableEnded) return;
    }
    if (legacySse) return legacyTransport(req, res, url);
    if (url.pathname === '/mcp') return streamable(req, res);
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        url: `${base}${mcpPath}`,
        base,
        stats,
        // The server forgets every MCP session (the client must initialize again).
        forgetSessions: () => sessions.clear(),
        // Access tokens stop working (the client must refresh).
        expireAccessTokens: () => access.clear(),
        // Refresh tokens stop working (the user must sign in again).
        revokeRefreshTokens: () => refresh.clear(),
        close() {
          for (const r of legacy.values()) r.end();
          legacy.clear();
          server.closeAllConnections();
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}
