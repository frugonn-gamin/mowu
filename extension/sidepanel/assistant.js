// Mowu as an assistant: it speaks (speech synthesis), learns the user's
// habits (what they ask, on which sites, when) and suggests tasks from them.
// Everything stays in this browser (chrome.storage.local, key "habits").

const HABITS_KEY = 'habits';
const MAX_HABITS = 400;

// ---------------------------------------------------------------- habits

const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

export function hostOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.host.replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

export async function habitsList() {
  const { [HABITS_KEY]: list } = await chrome.storage.local.get(HABITS_KEY);
  return Array.isArray(list) ? list : [];
}

// One request the user made: { at, text, host, task? (saved task name) }.
export async function recordHabit({ text, url, task }) {
  const t = String(text || '').trim();
  if (!t) return;
  const list = await habitsList();
  list.push({ at: Date.now(), text: t.slice(0, 200), host: hostOf(url), ...(task ? { task } : {}) });
  await chrome.storage.local.set({ [HABITS_KEY]: list.slice(-MAX_HABITS) });
}

export const habitsClear = () => chrome.storage.local.remove(HABITS_KEY);

const MOMENTS = ['la nuit', 'le matin', "l'après-midi", 'le soir'];
const momentOf = (d) => MOMENTS[Math.floor(d.getHours() / 6)]; // 0-5 h la nuit, 6-11 h le matin…
const DAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

// What the user does often, for the suggestions, the model and the export.
export function summarizeHabits(list) {
  const sites = new Map();
  const requests = new Map();
  for (const h of list) {
    if (h.host) {
      const s = sites.get(h.host) || { host: h.host, count: 0, last: 0 };
      s.count++;
      s.last = Math.max(s.last, h.at);
      sites.set(h.host, s);
    }
    const key = h.task ? `tâche:${h.task}` : norm(h.text);
    if (!key) continue;
    const r = requests.get(key) || { text: h.task ? h.task : h.text, task: h.task || null, count: 0, hosts: new Set(), days: new Map(), moments: new Map(), last: 0 };
    r.count++;
    r.last = Math.max(r.last, h.at);
    if (h.host) r.hosts.add(h.host);
    const d = new Date(h.at);
    r.days.set(d.getDay(), (r.days.get(d.getDay()) || 0) + 1);
    r.moments.set(momentOf(d), (r.moments.get(momentOf(d)) || 0) + 1);
    requests.set(key, r);
  }
  const top = (m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0];
  const frequent = [...requests.values()].filter((r) => r.count >= 2).sort((a, b) => b.count - a.count || b.last - a.last).slice(0, 12)
    .map((r) => {
      const [day, dayCount] = top(r.days) || [];
      const [moment, momentCount] = top(r.moments) || [];
      return {
        text: r.text, task: r.task, count: r.count, last: new Date(r.last).toISOString(), sites: [...r.hosts].slice(0, 5),
        // A routine: mostly on the same day of the week, or at the same moment of the day.
        usual_day: dayCount >= 2 && dayCount / r.count >= 0.6 ? DAYS[day] : null,
        usual_moment: momentCount >= 2 && momentCount / r.count >= 0.6 ? moment : null,
      };
    });
  return {
    requests_recorded: list.length,
    frequent_sites: [...sites.values()].sort((a, b) => b.count - a.count).slice(0, 10)
      .map((s) => ({ host: s.host, count: s.count, last: new Date(s.last).toISOString() })),
    frequent_requests: frequent,
  };
}

// Short text for the model: what the user often does.
export function habitsForPrompt(summary) {
  const lines = [];
  if (summary.frequent_sites.length) lines.push(`- Sites the user often works on: ${summary.frequent_sites.slice(0, 6).map((s) => s.host).join(', ')}.`);
  for (const r of summary.frequent_requests.slice(0, 5)) {
    const when = [r.usual_day && `usually on ${r.usual_day}`, r.usual_moment && `usually ${r.usual_moment}`].filter(Boolean).join(', ');
    lines.push(`- Often asks${r.task ? ' (saved task)' : ''}: "${r.text}" (${r.count} times${r.sites.length ? `, on ${r.sites.join(', ')}` : ''}${when ? `, ${when}` : ''}).`);
  }
  return lines.join('\n');
}

// Up to 3 suggestions for the "new task" view, for this tab, now.
// Each: { text, why, task? } — task: a saved task to run.
export function suggestTasks(list, { url, tasks = [] } = {}) {
  const summary = summarizeHabits(list);
  const host = hostOf(url);
  const now = new Date();
  const out = [];
  const seen = new Set();
  const add = (s) => {
    const k = norm(s.task ? s.task.name : s.text);
    if (!k || seen.has(k) || out.length >= 3) return;
    seen.add(k);
    out.push(s);
  };
  for (const r of summary.frequent_requests) {
    const task = r.task ? tasks.find((t) => t.name === r.task) : null;
    if (r.task && !task) continue;
    const onSite = host && r.sites.includes(host);
    const today = r.usual_day === DAYS[now.getDay()];
    const moment = r.usual_moment === momentOf(now);
    if (onSite || today || moment) {
      add({
        text: task ? task.name : r.text, task,
        why: onSite ? `Vous le faites souvent sur ${host}` : today ? `Vous le faites souvent le ${DAYS[now.getDay()]}` : `Vous le faites souvent ${r.usual_moment}`,
      });
    }
  }
  // A request made 3 times or more that is not a saved task yet.
  for (const r of summary.frequent_requests) {
    if (!r.task && r.count >= 3 && !tasks.some((t) => norm(t.name) === norm(r.text))) {
      add({ text: r.text, why: `Demandé ${r.count} fois : touchez « Mémoriser » après, pour le relancer en un clic` });
    }
  }
  // The last thing asked on this site.
  const last = [...list].reverse().find((x) => host && x.host === host);
  if (last) add({ text: last.task || last.text, task: last.task ? tasks.find((t) => t.name === last.task) : null, why: `Votre dernière demande sur ${host}` });
  return out;
}

// ---------------------------------------------------------------- voice

const synth = globalThis.speechSynthesis;
export const voiceSupported = () => !!synth;

// Markdown → plain sentences to read aloud.
export function speakable(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'un lien')
    .replace(/[*_`#>|]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
}

function pickVoice(lang) {
  const voices = synth.getVoices();
  const base = lang.split('-')[0];
  return voices.find((v) => v.lang === lang && v.localService)
    || voices.find((v) => v.lang === lang)
    || voices.find((v) => v.lang && v.lang.startsWith(base));
}

// Reads a text aloud; returns a promise that ends with the reading.
export function speak(text, lang) {
  if (!synth) return Promise.resolve();
  const t = speakable(text);
  if (!t) return Promise.resolve();
  synth.cancel();
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(t);
    u.lang = lang;
    const v = pickVoice(lang);
    if (v) u.voice = v;
    u.rate = 1.04;
    u.pitch = 1.1; // a little higher: Mowu is small
    u.onend = u.onerror = () => resolve();
    synth.speak(u);
  });
}

export const stopSpeaking = () => synth && synth.cancel();
export const speaking = () => !!(synth && synth.speaking);

// ---------------------------------------------------------------- feedback
// Thumbs up / down on Mowu's answers. Each one is kept (key "feedback") and
// the lessons are added to the agent's instructions, so it adapts.

const FEEDBACK_KEY = 'feedback';
export const FEEDBACK_REASONS = {
  long: { label: 'Trop long', rule: 'Answer more briefly: the result first, few details.' },
  wrong: { label: 'Pas ce que je voulais', rule: 'Make sure you understood the request; when unsure, ask with ask_user before acting.' },
  error: { label: 'Résultat faux', rule: 'Double-check results (values, pages, what was done) before answering.' },
  slow: { label: "Trop d'étapes", rule: 'Be more direct: fewer steps and checks when the task is simple.' },
  style: { label: 'Ton ou forme', rule: 'Adapt tone and format to what the user asked (lists, tables, language).' },
};

export async function feedbackList() {
  const { [FEEDBACK_KEY]: list } = await chrome.storage.local.get(FEEDBACK_KEY);
  return Array.isArray(list) ? list : [];
}

// { rating: 'up'|'down', request, answer, reasons: [], comment, session }
export async function feedbackSave(f) {
  const list = (await feedbackList()).filter((x) => !(x.session === f.session && x.answer === f.answer));
  list.push({ at: Date.now(), rating: f.rating, request: String(f.request || '').slice(0, 300), answer: String(f.answer || '').slice(0, 600),
    reasons: f.reasons || [], comment: String(f.comment || '').slice(0, 500), session: f.session || null });
  await chrome.storage.local.set({ [FEEDBACK_KEY]: list.slice(-200) });
}

export async function feedbackRemove(session, answer) {
  const list = (await feedbackList()).filter((x) => !(x.session === session && x.answer === String(answer || '').slice(0, 600)));
  await chrome.storage.local.set({ [FEEDBACK_KEY]: list });
}

// The lessons for the model: rules from repeated reasons, the user's own
// words, and the style of answers they liked.
export function feedbackForPrompt(list) {
  if (!list.length) return '';
  const recent = list.slice(-60);
  const counts = new Map();
  for (const f of recent) if (f.rating === 'down') for (const r of f.reasons || []) counts.set(r, (counts.get(r) || 0) + 1);
  const lines = [...counts.entries()].sort((a, b) => b[1] - a[1])
    .filter(([r]) => FEEDBACK_REASONS[r]).map(([r, n]) => `- ${FEEDBACK_REASONS[r].rule} (said ${n} time${n > 1 ? 's' : ''})`);
  for (const f of recent.filter((x) => x.rating === 'down' && x.comment).slice(-6)) {
    lines.push(`- About "${f.request.slice(0, 80)}": the user said "${f.comment}".`);
  }
  const liked = recent.filter((x) => x.rating === 'up').slice(-2);
  if (liked.length) lines.push(`- The user liked answers like: ${liked.map((f) => `"${f.answer.replace(/\s+/g, ' ').slice(0, 160)}"`).join(' / ')}`);
  return lines.join('\n');
}
