// /api/_log.js
//
// Log estruturado (JSON de uma linha) compartilhado pelos proxies
// serverless (/api/gemini/generate e /api/strava/token). Sem dependência
// externa e sem serviço de observabilidade: a Vercel coleta stdout/stderr
// e o JSON permite filtrar por nível/código nos logs da função.
//
// Formato: { ts, level, service, code, ...camposSeguros }
//   ts      — ISO 8601 (UTC)
//   level   — 'info' | 'warn' | 'error'
//   service — 'gemini/generate' | 'strava/token'
//   code    — código estável do evento (ex.: UPSTREAM_UNAVAILABLE)
//
// Privacidade (regra dura): NUNCA logar PII, segredo ou conteúdo do
// usuário — nada de uid, e-mail, nome, texto da mensagem, prompt,
// Authorization, tokens (ID Token, App Check, Strava) ou chaves de API.
// A defesa é por allowlist: só os campos abaixo passam, e só como
// primitivos (string curta / número finito / boolean). Qualquer outro
// campo é descartado silenciosamente, mesmo que um chamador futuro
// passe algo sensível por engano. Mensagens de erro cruas (e.message)
// também NÃO entram: podem ecoar URL com chave, corpo de resposta ou
// dado do usuário — o `code` + status/latência bastam para diagnosticar.

const ALLOWED_FIELDS = new Set([
  'status',         // HTTP status devolvido ao cliente
  'upstreamStatus', // HTTP status do provedor (Gemini/Strava/Firestore)
  'latencyMs',      // duração da chamada upstream
  'model',          // modelo Gemini (allowlist do proxy, não é PII)
  'grantType',      // 'authorization_code' | 'refresh_token'
  'reason',         // motivo categórico curto (ex.: blockReason do Gemini)
  'stage',          // etapa categórica (ex.: 'usage-read', 'usage-write')
  'limitedBy',      // 'persistent' | 'memory-user' | 'memory-global'
]);

const MAX_STRING = 64;

function sanitizeFields(fields) {
  const out = {};
  if (!fields || typeof fields !== 'object') return out;
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, MAX_STRING);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = Math.round(value);
    else if (typeof value === 'boolean') out[key] = value;
    // objetos/arrays/null/undefined: descartados (nunca serializar estrutura)
  }
  return out;
}

function logEvent(level, service, code, fields) {
  const safeLevel = ['info', 'warn', 'error'].includes(level) ? level : 'info';
  const entry = {
    ts: new Date().toISOString(),
    level: safeLevel,
    service: String(service || 'unknown').slice(0, MAX_STRING),
    code: String(code || 'UNKNOWN').slice(0, MAX_STRING),
    ...sanitizeFields(fields),
  };
  // console.error/warn vão para stderr, info para stdout — a Vercel
  // separa por nível a partir daí; o campo `level` mantém o JSON
  // autossuficiente se os streams forem mesclados.
  console[safeLevel](JSON.stringify(entry));
  return entry;
}

module.exports = { logEvent, sanitizeFields };
