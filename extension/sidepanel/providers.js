// Model providers. Two wire formats cover almost everything:
//  - "anthropic": the Claude Messages API;
//  - "openai": the Chat Completions format, spoken by OpenAI, OpenRouter,
//    Gemini, Mistral, Groq, DeepSeek, xAI, Ollama, LM Studio, vLLM…
//
// The conversation is kept in a neutral format:
//   { role: 'user', text }
//   { role: 'assistant', text, toolCalls: [{ id, name, args }], raw?, rawKind? }
//   { role: 'tool', results: [{ id, name, content: [...mcp content], isError }] }

export const PRESETS = {
  anthropic: { label: 'Anthropic (Claude)', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-opus-5-5', key: true, vision: true },
  openai: { label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', placeholder: 'ex. gpt-5', key: true, vision: true },
  openrouter: { label: 'OpenRouter (tous les modèles)', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: '', placeholder: 'ex. anthropic/claude-opus-5-5', key: true, vision: true },
  gemini: { label: 'Google Gemini', kind: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: '', placeholder: 'ex. gemini-2.5-pro', key: true, vision: true },
  mistral: { label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', model: '', placeholder: 'ex. mistral-large-latest', key: true, vision: false },
  groq: { label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: '', key: true, vision: false },
  deepseek: { label: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: '', placeholder: 'ex. deepseek-chat', key: true, vision: false },
  xai: { label: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', model: '', key: true, vision: true },
  ollama: { label: 'Ollama (local)', kind: 'openai', baseUrl: 'http://localhost:11434/v1', model: '', placeholder: 'ex. qwen3', key: false, vision: false },
  lmstudio: { label: 'LM Studio (local)', kind: 'openai', baseUrl: 'http://localhost:1234/v1', model: '', key: false, vision: false },
  custom: { label: 'Autre (compatible OpenAI)', kind: 'openai', baseUrl: '', model: '', placeholder: 'nom du modèle', key: false, vision: false },
};

// Effective configuration of the selected provider.
export function activeConfig(settings) {
  const id = settings.provider in PRESETS ? settings.provider : 'anthropic';
  const preset = PRESETS[id];
  const p = (settings.profiles && settings.profiles[id]) || {};
  return {
    id,
    kind: preset.kind,
    baseUrl: String(p.baseUrl || preset.baseUrl).replace(/\/+$/, ''),
    model: p.model || preset.model,
    key: p.key || '',
    vision: p.vision ?? preset.vision,
  };
}

// ---------------------------------------------------------------- adaptive model
// Three tiers on the selected provider: fast (simple requests, sub-agents),
// balanced (the main model), strong (long or delicate tasks).
export const TIERS = { fast: 'Rapide', balanced: 'Équilibré', strong: 'Puissant' };
export const TIER_HINTS = {
  anthropic: { fast: 'claude-haiku-5-5', strong: 'claude-opus-5-5' },
  openrouter: { fast: 'anthropic/claude-haiku-5-5', strong: 'anthropic/claude-opus-5-5' },
};

export function tierConfig(settings, tier = 'balanced') {
  const cfg = activeConfig(settings);
  if (tier === 'balanced') return { ...cfg, tier };
  const p = (settings.profiles && settings.profiles[cfg.id]) || {};
  const model = (p.tiers && p.tiers[tier]) || (TIER_HINTS[cfg.id] && TIER_HINTS[cfg.id][tier]) || cfg.model;
  return { ...cfg, model, tier };
}

// Which tier fits a request (instant, no model call). Returns { tier, why }.
const STRONG = /\b(puis|ensuite|apr[eè]s (?:ça|cela)|et enfin|chaque|tous les|toutes les|compare[rz]?|analyse[rz]?|r[ée]dige[rz]?|strat[ée]gie|plusieurs|formulaire|commande[rz]?|r[ée]serve[rz]?|ach[eè]te[rz]?|inscri[st]|candidature|devis|facture|tableau|rapport|v[ée]rifie (?:tous|chaque))\b/i;
const FAST = /^(r[ée]sume|r[ée]sum[ée]|traduis|traduire|qu[e']|quel(?:le)?s? |c'est quoi|explique|d[ée]finis|lis |ouvre|va sur|cherche|trouve|donne|montre|combien|o[uù] )/i;
export function routeRequest(text, { files = 0, plan = false } = {}) {
  const t = String(text || '').trim();
  if (plan || files > 0 || t.length > 400 || STRONG.test(t)) {
    return { tier: 'strong', why: files ? 'avec des fichiers' : plan ? 'mode Planifier' : t.length > 400 ? 'demande longue' : 'tâche en plusieurs étapes' };
  }
  if (t.length <= 140 && FAST.test(t)) return { tier: 'fast', why: 'demande simple' };
  return { tier: 'balanced', why: 'demande courante' };
}

async function httpError(res) {
  let detail = '';
  try {
    const body = await res.text();
    try {
      const j = JSON.parse(body);
      detail = j.error?.message || j.message || j.error || body;
    } catch {
      detail = body;
    }
  } catch {}
  let hint = '';
  if (res.status === 401 || res.status === 403) hint = ' — vérifiez la clé API (ou, pour Ollama, OLLAMA_ORIGINS).';
  return new Error(`HTTP ${res.status}${detail ? ' : ' + String(detail).slice(0, 400) : ''}${hint}`);
}

export async function listModels(cfg) {
  const headers = {};
  if (cfg.kind === 'anthropic') {
    Object.assign(headers, {
      'x-api-key': cfg.key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true',
    });
  } else if (cfg.key) {
    headers.authorization = 'Bearer ' + cfg.key;
  }
  const res = await fetch(`${cfg.baseUrl}/models${cfg.kind === 'anthropic' ? '?limit=100' : ''}`, { headers });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  return (j.data || j.models || []).map((m) => m.id || m.name).filter(Boolean).sort();
}

export async function chat(cfg, { system, tools, messages, signal }) {
  if (!cfg.model) throw new Error('Choisissez un modèle dans les réglages.');
  if (!cfg.baseUrl) throw new Error("Indiquez l'URL de l'API dans les réglages.");
  return cfg.kind === 'anthropic'
    ? chatAnthropic(cfg, { system, tools, messages, signal })
    : chatOpenAI(cfg, { system, tools, messages, signal });
}

// ---------------------------------------------------------------- Anthropic

// Models that accept server-side refusal fallbacks.
const FALLBACK_MODELS = /^claude-(opus-5|fable-5|sonnet-5-5|mythos-5)/;

function toAnthropic(messages, model) {
  const out = [];
  for (const m of messages) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      // Replay Claude's own blocks unchanged (thinking blocks included).
      if (m.rawKind === 'anthropic' && m.rawModel === model && m.raw) {
        out.push({ role: 'assistant', content: m.raw });
      } else {
        const content = [];
        if (m.text) content.push({ type: 'text', text: m.text });
        for (const c of m.toolCalls || []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args || {} });
        if (!content.length) content.push({ type: 'text', text: '(vide)' });
        out.push({ role: 'assistant', content });
      }
    } else if (m.role === 'tool') {
      const content = m.results.map((r) => ({
        type: 'tool_result',
        tool_use_id: r.id,
        is_error: !!r.isError,
        content: r.content.map((c) =>
          c.type === 'image'
            ? { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } }
            : c.type === 'document'
              ? { type: 'document', source: { type: 'base64', media_type: c.mimeType, data: c.data }, title: c.name }
              : { type: 'text', text: c.text || '(vide)' }),
      }));
      // What the user typed while the agent was working.
      if (m.note) content.push({ type: 'text', text: m.note });
      out.push({ role: 'user', content });
    }
  }
  return out;
}

async function chatAnthropic(cfg, { system, tools, messages, signal }) {
  const headers = {
    'content-type': 'application/json',
    'x-api-key': cfg.key,
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  const body = {
    model: cfg.model,
    max_tokens: 16000,
    system,
    ...(tools.length ? { tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}),
    messages: toAnthropic(messages, cfg.model),
    cache_control: { type: 'ephemeral' },
  };
  if (FALLBACK_MODELS.test(cfg.model)) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }
  const res = await fetch(`${cfg.baseUrl}/messages`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok) throw await httpError(res);
  const data = await res.json();
  const blocks = data.content || [];
  let text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
  if (data.stop_reason === 'refusal') {
    text = (text ? text + '\n\n' : '') + '⚠️ Le modèle a refusé de poursuivre cette demande.';
  } else if (data.stop_reason === 'max_tokens') {
    text = (text ? text + '\n\n' : '') + '⚠️ Réponse coupée (limite de longueur atteinte).';
  }
  return {
    text,
    toolCalls: data.stop_reason === 'refusal' ? [] : blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id, name: b.name, args: b.input || {} })),
    raw: blocks,
    rawKind: 'anthropic',
    rawModel: cfg.model,
    usage: data.usage ? {
      input: (data.usage.input_tokens || 0) + (data.usage.cache_read_input_tokens || 0) + (data.usage.cache_creation_input_tokens || 0),
      cached: data.usage.cache_read_input_tokens || 0,
      output: data.usage.output_tokens || 0,
    } : null,
  };
}

// ---------------------------------------------------------------- OpenAI-compatible

// Some providers (Gemini notably) reject JSON-schema keywords they don't know.
function looseSchema(schema) {
  if (Array.isArray(schema)) return schema.map(looseSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [k, v] of Object.entries(schema)) if (k !== 'additionalProperties') out[k] = looseSchema(v);
  return out;
}

function toOpenAI(system, messages, vision) {
  const out = [{ role: 'system', content: system }];
  // Screenshots weigh a lot: only the two most recent are kept.
  const toolIdx = messages.map((m, i) => (m.role === 'tool' && m.results.some((r) => r.content.some((c) => c.type === 'image')) ? i : -1)).filter((i) => i >= 0);
  const keepImages = new Set(toolIdx.slice(-2));

  messages.forEach((m, i) => {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.text || '' };
      if (m.toolCalls && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((c) => ({
          id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
        }));
        if (!m.text) msg.content = null;
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      const images = [];
      for (const r of m.results) {
        const texts = [];
        for (const c of r.content) {
          if (c.type === 'image') {
            if (vision && keepImages.has(i)) {
              images.push(c);
              texts.push('[capture jointe dans le message suivant]');
            } else {
              texts.push(vision ? '[ancienne capture retirée]' : '[capture non envoyée : la vision est désactivée pour ce modèle]');
            }
          } else if (c.type === 'document') {
            texts.push(c.fallbackText ? `Texte extrait de « ${c.name} » :\n${c.fallbackText.slice(0, 60000)}` : `[document « ${c.name} » : texte non extractible]`);
          } else {
            texts.push(c.text);
          }
        }
        out.push({ role: 'tool', tool_call_id: r.id, content: (r.isError ? 'ERREUR : ' : '') + texts.join('\n') });
      }
      if (images.length) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Capture(s) renvoyée(s) par l’outil screenshot :' },
            ...images.map((c) => ({ type: 'image_url', image_url: { url: `data:${c.mimeType};base64,${c.data}` } })),
            ...(m.note ? [{ type: 'text', text: m.note }] : []),
          ],
        });
      } else if (m.note) {
        out.push({ role: 'user', content: m.note });
      }
    }
  });
  return out;
}

async function chatOpenAI(cfg, { system, tools, messages, signal }) {
  const headers = { 'content-type': 'application/json' };
  if (cfg.key) headers.authorization = 'Bearer ' + cfg.key;
  if (cfg.id === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/pilote-browser-agent';
    headers['X-Title'] = 'Mowu';
  }
  const body = {
    model: cfg.model,
    messages: toOpenAI(system, messages, cfg.vision),
    ...(tools.length ? {
      tools: tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: looseSchema(t.inputSchema) },
      })),
    } : {}),
  };
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok) throw await httpError(res);
  const data = await res.json();
  const choice = data.choices && data.choices[0];
  if (!choice) throw new Error('Réponse vide du fournisseur.');
  const msg = choice.message || {};
  let text = typeof msg.content === 'string'
    ? msg.content
    : Array.isArray(msg.content) ? msg.content.map((p) => p.text || '').join('') : '';
  if (choice.finish_reason === 'length') text += '\n\n⚠️ Réponse coupée (limite de longueur atteinte).';
  const toolCalls = (msg.tool_calls || []).map((c, n) => {
    let args = {};
    let parseError = null;
    const raw = c.function && c.function.arguments;
    if (raw && typeof raw === 'object') args = raw;
    else if (raw) {
      try { args = JSON.parse(raw); } catch { parseError = `Arguments JSON invalides : ${String(raw).slice(0, 200)}`; }
    }
    return { id: c.id || `call_${Date.now()}_${n}`, name: c.function && c.function.name, args, parseError };
  });
  const u = data.usage;
  // Providers that cache prompt prefixes report it here (OpenAI and many compatible ones).
  const usage = u ? {
    input: u.prompt_tokens || 0,
    cached: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || u.cached_tokens || 0,
    output: u.completion_tokens || 0,
  } : null;
  return { text: text.trim(), toolCalls, rawKind: 'openai', usage };
}
