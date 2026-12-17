// What the user sees on a page while Mowu acts on it: a blue-violet (Mowu's colour)
// frame around the page, a banner saying not to use the window (with a Stop
// button), and Mowu's own cursor moving to what it clicks or types into.
//
// Injected with chrome.scripting.executeScript({ func: pageOverlay }): it must
// stay self-contained. It runs in the extension's isolated world, whose
// globals persist for the document's lifetime: the closed shadow root is kept
// there. Nothing here takes pointer events except the banner, so the agent's
// clicks (real input events) reach the page under the frame and the cursor.

export function pageOverlay(cmd, args) {
  args = args || {};
  const ST = (window.__piloteOverlay ||= {});

  function build() {
    const host = document.createElement('pilote-overlay');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none; display: block;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
<style>
  :host { all: initial; }
  * { box-sizing: border-box; }
  .frame {
    position: fixed; inset: 0; pointer-events: none;
    box-shadow: inset 0 0 0 4px #3b54ff, inset 0 0 28px 8px rgba(59, 84, 255, .5);
    animation: glow 1.6s ease-in-out infinite alternate;
  }
  @keyframes glow { from { opacity: .7; } to { opacity: 1; } }
  .banner {
    position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%);
    display: flex; align-items: center; gap: 10px; max-width: calc(100vw - 32px);
    padding: 8px 8px 8px 14px; border-radius: 999px; pointer-events: auto;
    background: #141a4a; color: #eef1ff; border: 1.5px solid #5b6cff;
    box-shadow: 0 0 16px rgba(59, 84, 255, .55);
    font: 500 13px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
    transition: bottom .2s, top .2s;
  }
  .banner.top { bottom: auto; top: 16px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: #8fa3ff; flex: none; animation: glow .8s infinite alternate; }
  .banner span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .banner button {
    all: unset; cursor: pointer; flex: none; padding: 5px 12px; border-radius: 999px;
    background: #2340e6; color: #fff; font: 600 12px/1.2 system-ui, -apple-system, sans-serif;
  }
  .banner button:hover { background: #3b54ff; }
  .cursor {
    position: fixed; left: 0; top: 0; width: 26px; height: 30px; pointer-events: none; display: none;
    transition: left .22s ease-out, top .22s ease-out; filter: drop-shadow(0 0 6px rgba(59, 84, 255, .85));
  }
  .ripple {
    position: fixed; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
    border: 3px solid #3b54ff; pointer-events: none; animation: ripple .45s ease-out forwards;
  }
  @keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.4); opacity: 0; } }
</style>
<div class="frame"></div>
<svg class="cursor" viewBox="0 0 26 30" aria-hidden="true">
  <path d="M2 2 L2 24 L8 18.5 L12 27.5 L16 25.8 L12 17 L20 17 Z" fill="#2340e6" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
</svg>
<div class="banner" role="status">
  <i class="dot"></i>
  <span>Mowu travaille dans cet onglet — n'utilisez pas la fenêtre</span>
  <button type="button">Arrêter</button>
</div>`;
    root.querySelector('button').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'pilote:stop-request' }).catch(() => {});
      remove();
    });
    ST.host = host;
    ST.root = root;
  }

  function attach() {
    if (!ST.host) build();
    if (!ST.host.isConnected) (document.documentElement || document.body).append(ST.host);
    // If the extension stops refreshing it (crash, closed panel), go away.
    clearTimeout(ST.expire);
    ST.expire = setTimeout(remove, 120000);
  }

  function remove() {
    clearTimeout(ST.expire);
    if (ST.host) ST.host.remove();
  }

  switch (cmd) {
    case 'on':
      attach();
      ST.host.style.display = 'block';
      return true;
    case 'off':
      remove();
      return true;
    case 'hide': // for screenshots
      if (ST.host) ST.host.style.display = 'none';
      return true;
    case 'show':
      if (ST.host && ST.host.isConnected) ST.host.style.display = 'block';
      return true;
    case 'cursor':
    case 'click': {
      attach();
      ST.host.style.display = 'block';
      const x = Math.round(args.x);
      const y = Math.round(args.y);
      const cur = ST.root.querySelector('.cursor');
      cur.style.display = 'block';
      cur.style.left = x - 2 + 'px';
      cur.style.top = y - 2 + 'px';
      // Keep the banner (the only thing that takes clicks) away from the target.
      const banner = ST.root.querySelector('.banner');
      const b = banner.getBoundingClientRect();
      if (x >= b.left - 30 && x <= b.right + 30 && y >= b.top - 30 && y <= b.bottom + 30) banner.classList.toggle('top');
      if (cmd === 'click') {
        const r = document.createElement('div');
        r.className = 'ripple';
        r.style.left = x + 'px';
        r.style.top = y + 'px';
        ST.root.append(r);
        setTimeout(() => r.remove(), 500);
      }
      return true;
    }
    default:
      return false;
  }
}
