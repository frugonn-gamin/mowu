// Fewer tokens per request. Two levels:
// - light, at the start of each turn, free: the earlier turns lose their old
//   screenshots and documents, and long tool results are cut. Their replayed
//   model blocks are dropped too, since what came before them changed.
//   The result is the same at every turn, so the start of the conversation
//   stays identical from one request to the next and the provider's prompt
//   cache keeps serving it.
// - summary, when the conversation grows past a budget (or on request): the
//   model summarizes the older turns, which are replaced by that summary.

import { chat } from './providers.js';

const KEEP_CHARS = 2000; // longer tool results of earlier turns are cut
const HEAD_CHARS = 1200;
export const SUMMARY_BUDGET = 30000; // tokens of context before summarizing

// A rough token count (4 characters ≈ 1 token; an image ≈ 1 500).
export function estimateTokens(convo) {
  let chars = 0;
  let images = 0;
  for (const m of convo) {
    chars += (m.text || '').length + (m.note || '').length;
    for (const c of m.toolCalls || []) chars += JSON.stringify(c.args || {}).length + 40;
    for (const r of m.results || []) {
      for (const c of r.content || []) {
        if (c.type === 'image' || c.type === 'document') images++;
        else chars += (c.text || '').length;
      }
    }
  }
  return Math.round(chars / 4) + images * 1500;
}

const lastUserIndex = (convo) => {
  for (let i = convo.length - 1; i >= 0; i--) if (convo[i].role === 'user') return i;
  return -1;
};

// Light compaction of everything before the current turn. Returns the
// number of tokens saved (estimated).
export function lightCompact(convo) {
  const cut = lastUserIndex(convo);
  if (cut <= 0) return 0;
  const before = estimateTokens(convo);
  for (let i = 0; i < cut; i++) {
    const m = convo[i];
    if (m.role === 'assistant' && m.raw) {
      delete m.raw;
      delete m.rawKind;
      delete m.rawModel;
    }
    if (m.role !== 'tool') continue;
    for (const r of m.results) {
      r.content = (r.content || []).map((c) => {
        if (c.type === 'image') return { type: 'text', text: "[ancienne capture d'écran retirée pour économiser des jetons]" };
        if (c.type === 'document') return { type: 'text', text: `[ancien document retiré : ${c.name || 'document'} ; relisez-le avec read_file si besoin]` };
        if (c.type === 'text' && (c.text || '').length > KEEP_CHARS) {
          return { type: 'text', text: `${c.text.slice(0, HEAD_CHARS)}\n…[résultat compacté : ${c.text.length} caractères au total]` };
        }
        return c;
      });
    }
  }
  return Math.max(0, before - estimateTokens(convo));
}

// The older part of the conversation, as text for the summary.
function transcript(messages) {
  const cut = (t, n) => (t.length > n ? `${t.slice(0, n)}…` : t);
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') out.push(`UTILISATEUR : ${m.text}`);
    else if (m.role === 'assistant') {
      if (m.text) out.push(`MOWU : ${m.text}`);
      for (const c of m.toolCalls || []) out.push(`  → ${c.name} ${cut(JSON.stringify(c.args || {}), 200)}`);
    } else if (m.role === 'tool') {
      for (const r of m.results) {
        const text = (r.content || []).map((c) => c.text || `[${c.type}]`).join(' ');
        out.push(`  ← ${r.name}${r.isError ? ' (erreur)' : ''} : ${cut(text.replace(/\s+/g, ' '), 400)}`);
      }
      if (m.note) out.push(`UTILISATEUR (pendant le travail) : ${m.note}`);
    }
  }
  return out.join('\n');
}

const SUMMARY_SYSTEM = `You compress a conversation between a user and Mowu, an assistant that operates the user's Chrome browser, so it can go on with fewer tokens.
Write a faithful summary in the user's language, as short notes:
- what the user wants (their requests, in order) and their preferences;
- what was done: sites and pages visited, actions, results, values found, files (with their ids), tabs (with their ids);
- decisions, answers the user gave, permissions given or refused;
- what is still to do or pending.
Keep exact values needed later (URLs, names, numbers, dates, ids). No comments, no greeting. At most 350 words.`;

// Replaces the older turns by a summary. keepTurns: how many of the last
// user turns stay as they are (0: summarize everything, when idle).
export async function summarize(cfg, convo, { keepTurns = 1, signal } = {}) {
  const users = convo.map((m, i) => (m.role === 'user' && !m.summary ? i : -1)).filter((i) => i >= 0);
  const cutAt = keepTurns > 0 ? users[users.length - keepTurns] : convo.length;
  if (cutAt == null || cutAt <= 1) return null;
  const old = convo.slice(0, cutAt);
  const before = estimateTokens(convo);
  const reply = await chat(cfg, {
    system: SUMMARY_SYSTEM,
    tools: [],
    messages: [{ role: 'user', text: `Conversation à résumer :\n\n${transcript(old)}` }],
    signal,
  });
  const text = (reply.text || '').trim();
  if (!text) return null;
  convo.splice(0, cutAt,
    { role: 'user', text: `[Résumé des échanges précédents, fait pour économiser des jetons]\n${text}`, summary: true },
    { role: 'assistant', text: 'Compris : je reprends à partir de ce résumé.', toolCalls: [] });
  return { before, after: estimateTokens(convo), summary: text, usage: reply.usage };
}
