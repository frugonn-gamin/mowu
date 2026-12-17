// The login vault: accounts (name, site, username, password) encrypted with
// a key derived from a master password that is never stored.
//   key  = PBKDF2-SHA256(master, random salt, 600 000 iterations) → AES-256-GCM
//   data = AES-GCM(key, random IV, JSON of the accounts)
// The key only lives in this page's memory: the vault locks after 15 minutes
// without use, and when the side panel closes. The model never sees
// usernames or passwords: Mowu types them straight into the page, and only
// on the account's own site.

const ITERATIONS = 600000;
const LOCK_AFTER = 15 * 60 * 1000;
const enc = new TextEncoder();
const dec = new TextDecoder();

let key = null;
let items = null;
let lockTimer = null;
const listeners = new Set();

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function stored() {
  const { vault } = await chrome.storage.local.get('vault');
  return vault || null;
}

async function derive(master, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', enc.encode(master), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

function changed() {
  for (const fn of listeners) fn();
}

function touch() {
  clearTimeout(lockTimer);
  lockTimer = setTimeout(vaultLock, LOCK_AFTER);
}

async function write() {
  const v = await stored();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ items })));
  await chrome.storage.local.set({ vault: { ...v, iv: b64(iv), data: b64(data) } });
}

export function onVaultChange(fn) {
  listeners.add(fn);
}

// 'none' (no vault yet), 'locked' or 'open'.
export async function vaultState() {
  if (key) return 'open';
  return (await stored()) ? 'locked' : 'none';
}

export async function vaultCreate(master) {
  if (String(master).length < 8) throw new Error('Le mot de passe maître doit faire au moins 8 caractères.');
  if (await stored()) throw new Error('Un coffre existe déjà.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  key = await derive(master, salt, ITERATIONS);
  items = [];
  await chrome.storage.local.set({ vault: { v: 1, salt: b64(salt), iter: ITERATIONS } });
  await write();
  touch();
  changed();
}

export async function vaultUnlock(master) {
  const v = await stored();
  if (!v) throw new Error("Aucun coffre : créez-le d'abord.");
  const k = await derive(master, unb64(v.salt), v.iter || ITERATIONS);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(v.iv) }, k, unb64(v.data));
  } catch {
    throw new Error('Mot de passe maître incorrect.');
  }
  key = k;
  items = JSON.parse(dec.decode(plain)).items || [];
  touch();
  changed();
}

export function vaultLock() {
  clearTimeout(lockTimer);
  key = null;
  items = null;
  changed();
}

// Forget everything (forgotten master password).
export async function vaultReset() {
  vaultLock();
  await chrome.storage.local.remove('vault');
  changed();
}

function requireOpen() {
  if (!key) throw new Error('Le coffre est verrouillé.');
  touch();
}

// Accounts without their secrets, for lists.
export function vaultAccounts() {
  requireOpen();
  return items.map(({ id, label, site, username }) => ({ id, label, site, username }));
}

// One account with its secrets: for typing them into a page, never for the model.
export function vaultAccount(id) {
  requireOpen();
  return items.find((x) => x.id === id) || null;
}

export async function vaultSave(account) {
  requireOpen();
  const entry = {
    id: account.id || 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    label: String(account.label || '').trim() || siteOf(account.site),
    site: siteOf(account.site),
    username: String(account.username || ''),
    password: String(account.password || ''),
  };
  if (!entry.site) throw new Error('Indiquez le site du compte (ex. accounts.google.com).');
  const i = items.findIndex((x) => x.id === entry.id);
  if (i >= 0) items[i] = entry;
  else items.push(entry);
  await write();
  changed();
  return entry;
}

export async function vaultDelete(id) {
  requireOpen();
  items = items.filter((x) => x.id !== id);
  await write();
  changed();
}

// "https://www.example.com/login" → "example.com"
export function siteOf(input) {
  let s = String(input || '').trim().toLowerCase();
  if (!s) return '';
  try {
    s = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(s) ? s : 'https://' + s).host;
  } catch {
    return '';
  }
  return s.replace(/^www\./, '');
}

// May this account be typed into a page at this address? Same site (or a
// subdomain of it), over https (http only on this computer).
export function siteMatches(site, pageUrl) {
  let u;
  try {
    u = new URL(pageUrl);
  } catch {
    return false;
  }
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return false;
  const host = u.host.toLowerCase().replace(/^www\./, '');
  const want = String(site || '').toLowerCase();
  return !!want && (host === want || host.endsWith('.' + want));
}
