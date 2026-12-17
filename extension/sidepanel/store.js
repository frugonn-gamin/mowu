// What Mowu keeps between visits, in this browser:
//  - IndexedDB "pilote": conversations (store "sessions") and the file
//    library (store "files", with the files' bytes);
//  - chrome.storage.local: the memory shared by every task, saved tasks.

export const uid = (prefix) => prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

let dbp = null;
function db() {
  dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open('pilote', 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains('sessions')) d.createObjectStore('sessions', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => resolve(req && req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export const dbPut = (store, value) => tx(store, 'readwrite', (s) => s.put(value));
export const dbGet = (store, id) => tx(store, 'readonly', (s) => s.get(id));
export const dbAll = (store) => tx(store, 'readonly', (s) => s.getAll());
export const dbDelete = (store, id) => tx(store, 'readwrite', (s) => s.delete(id));

// ---------------------------------------------------------------- memory

// Facts kept across tasks: what the user asked Mowu to remember, or what
// the agent saved (shown in the chat when it does).
export async function memoryList() {
  const { memory } = await chrome.storage.local.get('memory');
  return memory || [];
}

export async function memoryAdd(text, source = '') {
  const list = await memoryList();
  const entry = { id: uid('m'), text: String(text).trim().slice(0, 1000), source, created: Date.now() };
  await chrome.storage.local.set({ memory: [...list, entry] });
  return entry;
}

export async function memoryDelete(id) {
  const list = await memoryList();
  await chrome.storage.local.set({ memory: list.filter((m) => m.id !== id) });
}

// ---------------------------------------------------------------- saved tasks

export async function tasksList() {
  const { tasks } = await chrome.storage.local.get('tasks');
  return tasks || [];
}

export async function taskSave(task) {
  const list = await tasksList();
  const entry = { id: task.id || uid('t'), name: String(task.name || 'Tâche').trim().slice(0, 80), prompt: String(task.prompt || '').trim(), updated: Date.now() };
  const i = list.findIndex((t) => t.id === entry.id);
  if (i >= 0) list[i] = entry;
  else list.push(entry);
  await chrome.storage.local.set({ tasks: list });
  return entry;
}

export async function taskDelete(id) {
  await chrome.storage.local.set({ tasks: (await tasksList()).filter((t) => t.id !== id) });
}

// ---------------------------------------------------------------- files

// A file: { id, name, mime, size, data (Blob, if Mowu has the bytes),
// path (on disk, if it was downloaded or saved), source, url, created }.
export async function fileAdd(f) {
  const entry = {
    id: uid('f'), name: f.name || 'fichier', mime: f.mime || (f.data && f.data.type) || '', size: f.size || (f.data ? f.data.size : 0),
    data: f.data || null, path: f.path || '', source: f.source || '', url: f.url || '', created: Date.now(),
  };
  await dbPut('files', entry);
  return entry;
}

export const fileGet = (id) => (id ? dbGet('files', String(id)) : Promise.resolve(null));
export const fileList = async () => (await dbAll('files')).sort((a, b) => b.created - a.created);
export const fileDelete = (id) => dbDelete('files', id);
export const fileUpdate = (entry) => dbPut('files', entry);

export function humanSize(n) {
  if (!n) return '0 o';
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} Ko`;
  return `${(n / 1024 / 1024).toFixed(1)} Mo`;
}

export function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(b64, mime) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime || 'application/octet-stream' });
}
