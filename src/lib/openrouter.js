// OpenRouter chat call. The key stays on this server; models are a setting, tried in order by OpenRouter itself.
const URL_CHAT = 'https://openrouter.ai/api/v1/chat/completions';
// First: right on prices, stock and trick questions in our Tunisian tests, and fast without "thinking".
const DEFAULT_MODELS = 'nvidia/nemotron-3.5-super-vl:free,google/gemma-4-31b-it:free,z-ai/glm-5.3:free';
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };

export function aiConfig(env = process.env) {
  const key = String(env.OPENROUTER_API_KEY || '').trim();
  return {
    available: !!key, key,
    models: String(env.OPENROUTER_MODELS || DEFAULT_MODELS).split(',').map((m) => m.trim()).filter(Boolean).slice(0, 3),
    // A free account allows 50 requests a day and 20 a minute for the whole platform; stay just under both.
    daily: num(env.AI_DAILY_LIMIT, 45), shopDaily: num(env.AI_SHOP_DAILY_LIMIT, 25), perMinute: num(env.AI_MINUTE_LIMIT, 18),
    timeoutMs: num(env.AI_TIMEOUT_MS, 15000),
  };
}

export class AiError extends Error { constructor(code) { super(code); this.code = code; } }

/** One request, no automatic repeat (each one counts against the daily limit). Errors never carry provider text. */
export async function complete(messages, cfg = aiConfig()) {
  if (!cfg.available) throw new AiError('AI_UNAVAILABLE');
  let res, body;
  try {
    res = await fetch(URL_CHAT, {
      method: 'POST', signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: { authorization: `Bearer ${cfg.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ models: cfg.models, messages, max_tokens: cfg.maxTokens || 500, temperature: 0.2, reasoning: { enabled: false } }),
    });
    body = await res.json();
  } catch (e) { throw new AiError(e?.name === 'TimeoutError' ? 'AI_TIMEOUT' : 'AI_FAILED'); }
  if (!res.ok || body?.error) throw new AiError(res.status === 429 || body?.error?.code === 429 ? 'AI_BUSY' : 'AI_FAILED');
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== 'string' || !content.trim()) throw new AiError('AI_EMPTY');
  return { content, model: String(body.model || cfg.models[0]).slice(0, 120), tokensIn: Number(body.usage?.prompt_tokens) || 0, tokensOut: Number(body.usage?.completion_tokens) || 0 };
}
