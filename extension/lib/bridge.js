// WebSocket client to the local MCP bridge (bridge/server.js), which OpenCode
// or any MCP client starts. The bridge sends {type:'call', id, tool, args};
// we answer {type:'result', id, result}.
//
// A service worker sleeps after ~30 s without events: the 20 s ping keeps it
// awake while connected (Chrome 116+), and an alarm retries every 30 s.

import { executeTool, getSettings } from './executor.js';

let ws = null;
let keepAlive = null;
let retryTimer = null;
let retryDelay = 2000;
let onActivity = () => {};

export function setActivityHandler(fn) {
  onActivity = fn;
}

async function setStatus(status, detail = '') {
  await chrome.storage.session.set({ bridgeStatus: { status, detail, at: Date.now() } });
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connectBridge, retryDelay);
  retryDelay = Math.min(retryDelay * 1.5, 30000);
}

export function closeBridge() {
  clearTimeout(retryTimer);
  clearInterval(keepAlive);
  if (ws) {
    const s = ws;
    ws = null;
    try { s.close(); } catch {}
  }
}

// A refused WebSocket is reported by Chrome as an extension error (the red
// "Errors" button), every few seconds while OpenCode isn't running. A failed
// fetch is not: so check that the bridge answers before opening the socket.
async function bridgeIsUp(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { cache: 'no-store', signal: AbortSignal.timeout(2000) });
    return true; // any HTTP answer (the bridge replies 426)
  } catch {
    return false;
  }
}

let probing = false;

export async function connectBridge() {
  const { bridgeEnabled, bridgePort } = await getSettings();
  if (!bridgeEnabled) {
    closeBridge();
    await setStatus('off');
    return;
  }
  if (probing || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) return;
  clearTimeout(retryTimer);

  probing = true;
  const up = await bridgeIsUp(bridgePort).finally(() => { probing = false; });
  if (!up) {
    await setStatus('waiting', `port ${bridgePort}`);
    scheduleRetry();
    return;
  }
  if (ws) return; // connected meanwhile

  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${bridgePort}`);
  } catch {
    scheduleRetry();
    return;
  }
  ws = sock;
  await setStatus('waiting', `port ${bridgePort}`);

  sock.onopen = () => {
    retryDelay = 2000;
    sock.send(JSON.stringify({ type: 'hello', client: 'pilote-extension', version: chrome.runtime.getManifest().version }));
    clearInterval(keepAlive);
    keepAlive = setInterval(() => {
      if (sock.readyState === WebSocket.OPEN) sock.send('{"type":"ping"}');
    }, 20000);
    setStatus('connected', `port ${bridgePort}`);
  };

  sock.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.type !== 'call') return;
    onActivity({ source: 'mcp', phase: 'start', id: msg.id, tool: msg.tool, args: msg.args });
    // Downloaded files' bytes stay here: MCP clients get their paths in the text.
    const { files, ...result } = await executeTool(msg.tool, msg.args);
    onActivity({ source: 'mcp', phase: 'end', id: msg.id, tool: msg.tool, isError: !!result.isError });
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ type: 'result', id: msg.id, result }));
  };

  sock.onerror = () => {}; // onclose follows
  sock.onclose = () => {
    clearInterval(keepAlive);
    if (ws !== sock) return; // replaced or closed on purpose
    ws = null;
    setStatus('waiting', `port ${bridgePort}`);
    scheduleRetry();
  };
}
