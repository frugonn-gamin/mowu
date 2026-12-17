import { executeTool, shareTab, detachAll, setSession, forgetSession, userStop, describeRef, fillSecret, saveDownload } from './lib/executor.js';
import { connectBridge, closeBridge, setActivityHandler } from './lib/bridge.js';

// The toolbar button opens the side panel.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Tell an open side panel what OpenCode (via MCP) is doing.
setActivityHandler((event) => {
  chrome.runtime.sendMessage({ type: 'pilote:activity', ...event }).catch(() => {});
});

// The extension's own pages (the side panel) may run tools. Pages only reach
// us through the frame's Stop button, drawn by Mowu in the page.
const fromExtensionPage = (sender) =>
  sender.id === chrome.runtime.id && (sender.url || '').startsWith(chrome.runtime.getURL(''));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === 'pilote:stop-request') {
    // The Stop button of the frame drawn in this tab.
    userStop(sender.tab ? sender.tab.id : null).then((sessions) => chrome.runtime.sendMessage({ type: 'pilote:stop', sessions }).catch(() => {}));
    return false;
  }
  if (!fromExtensionPage(sender)) return false;
  switch (msg && msg.type) {
    case 'pilote:session':
      setSession(msg.session, { state: msg.state, title: msg.title }).then(sendResponse, (e) => sendResponse({ error: e.message }));
      return true;
    case 'pilote:forget-session':
      forgetSession(msg.session).then(() => sendResponse({ ok: true }));
      return true;
    case 'pilote:save-download':
      saveDownload(msg.url, msg.filename).then(
        (item) => sendResponse({ ok: true, path: item.filename }),
        (e) => sendResponse({ ok: false, error: e.message }),
      );
      return true;
    case 'pilote:describe':
      describeRef(msg.tabId, msg.ref).then(sendResponse);
      return true;
    case 'pilote:fill-secret':
      fillSecret(msg.tabId, msg.ref, msg.value, { passwordOnly: !!msg.passwordOnly }).then(
        (label) => sendResponse({ ok: true, label }),
        (e) => sendResponse({ ok: false, error: e.message }),
      );
      return true;
    case 'pilote:tool':
      executeTool(msg.name, msg.args, msg.session).then(sendResponse);
      return true;
    case 'pilote:share-tab':
      shareTab(msg.tabId, msg.session, msg.title).then(
        (r) => sendResponse({ ok: true, ...r }),
        (e) => sendResponse({ ok: false, error: e.message }),
      );
      return true;
    case 'pilote:detach':
      detachAll().then(() => sendResponse({ ok: true }));
      return true;
    case 'pilote:reconnect':
      closeBridge();
      connectBridge().then(() => sendResponse({ ok: true }));
      return true;
    default:
      return false;
  }
});

// Keyboard shortcut (set it in chrome://extensions/shortcuts): stop Mowu.
chrome.commands.onCommand.addListener((command) => {
  if (command !== 'stop-pilote') return;
  userStop(null).then((sessions) => chrome.runtime.sendMessage({ type: 'pilote:stop', sessions }).catch(() => {}));
});

// Reconnect when the bridge settings change.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = changes.settings.oldValue || {};
  const after = changes.settings.newValue || {};
  if (before.bridgeEnabled !== after.bridgeEnabled || before.bridgePort !== after.bridgePort) {
    closeBridge();
    connectBridge();
  }
});

chrome.alarms.create('pilote-bridge', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'pilote-bridge') connectBridge();
});
chrome.runtime.onStartup.addListener(() => connectBridge());

connectBridge();
