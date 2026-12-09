// /api/gemini/generate.js
//
// Vercel Serverless Function (Node.js runtime).
//
// Responsabilidade única: repassar uma chamada de geração de texto ao Gemini
// usando a GEMINI_API_KEY do servidor — a chave NUNCA chega ao navegador.
// Mesmo padrão do /api/strava/token.js.
//
// Por que existe: hoje o frontend chama o Gemini direto do navegador com a
// chave do admin distribuída via Remote Config. Qualquer usuário autenticado
// recebe a chave e pode extraí-la do tráfego e usá-la fora do app, com o
// custo caindo todo na conta do admin. Com este endpoint, o navegador só
// precisa do Firebase ID Token do usuário logado.
//
// Fluxo:
//   navegador (Firebase Auth) --POST /api/gemini/generate--> Vercel
//   Vercel valida o ID Token no Google, aplica limite por usuário e chama
//   o Gemini com a chave de process.env.
//
// Auth: header `Authorization: Bearer <Firebase ID Token>` (obrigatório).
// O token é validado localmente como JWT RS256 com os certificados públicos
// do Secure Token (https://www.googleapis.com/robot/v1/metadata/x509/
// securetoken@system.gserviceaccount.com) — sem firebase-admin, que não
// existe no zero-config da Vercel. NÃO usar oauth2.googleapis.com/tokeninfo:
// ele valida tokens OAuth2 do Google e rejeita tokens do Firebase com
// HTTP 400 mesmo quando válidos (observado com sessões anônimas novas).
// Validações:
//   - assinatura RS256 com o certificado do `kid` do header
//   - aud === FIREBASE_PROJECT_ID (o projeto do app)
//   - iss === https://securetoken.google.com/<projectId>
//   - exp no futuro
//   - sub presente (vira o uid)
//
// Request esperado (POST, JSON):
//   {
//     "systemPrompt": "<instrução de sistema do coach>",       // opcional, max 8000 chars
//     "history": [{ "role": "user"|"coach", "text": "..." }],  // opcional, max 30 msgs
//     "userText": "<mensagem atual do usuário>",               // obrigatório, max 4000 chars
//     "model": "gemini-2.5-flash",                             // opcional, allowlist abaixo
//     "temperature": 0.7,                                      // opcional, 0–1
//     "maxOutputTokens": 8192                                  // opcional, max 8192
//   }
//
// Response (200):
//   { "reply": "<texto gerado>", "model": "<modelo usado>", "usage": {...} }
//
// Limites (env, com defaults):
//   GEMINI_USER_DAILY_LIMIT   — chamadas por usuário por dia (default 50)
//   GEMINI_GLOBAL_DAILY_LIMIT — chamadas totais por dia (default 1000)
// O contador é em memória por instância serverless: é best-effort, não um
// limite rígido distribuído. Para um limite rígido, persistir o contador no
// Firestore (evolução futura — ver PR).
//
// Env vars obrigatórias na Vercel:
//   GEMINI_API_KEY        — chave do Gemini (nunca commitar, nunca expor)
//   FIREBASE_PROJECT_ID   — default "pacemaker-85909"

const crypto = require('crypto');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// Modelos permitidos. Nada fora desta lista chega ao Google — impede que um
// cliente peça um modelo caro ou inexistente.
const ALLOWED_MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
const DEFAULT_MODEL = 'gemini-2.5-flash';
const DEFAULT_TEMPERATURE = 0.7;
const DEFAULT_MAX_TOKENS = 8192;

const MAX_SYSTEM_PROMPT = 8000;
const MAX_HISTORY_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 4000;
const MAX_USER_TEXT = 4000;

function setCorsHeaders(req, res) {
  // Mesmo padrão do /api/strava/token.js: reflete a Origin da requisição
  // para cobrir previews da Vercel (*.vercel.app) e ambiente local, sem
  // usar '*' — assim não abrimos o endpoint para qualquer site de terceiros.
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

// ── Limite de uso (em memória, best-effort) ─────────────────────────────
// Chave: `${uid}:${yyyy-mm-dd}` e `global:${yyyy-mm-dd}`. Instâncias
// serverless novas começam zeradas — o limite é uma proteção contra abuso
// casual, não contabilidade exata.
const _usage = new Map();

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function usageCount(key) {
  const entry = _usage.get(key);
  if (!entry || entry.day !== todayKey()) return 0;
  return entry.count;
}

function usageBump(key) {
  const entry = _usage.get(key);
  if (!entry || entry.day !== todayKey()) {
    _usage.set(key, { day: todayKey(), count: 1 });
  } else {
    entry.count += 1;
  }
}

// ── Validação do Firebase ID Token ───────────────────────────────────────
// Retorna { ok: true, uid } ou { ok: false, code }, para que o handler
// distinga as causas do erro (diagnóstico do 401 — Fase 1 do Security Sprint):
//   - 'AUTH_PROVIDER_UNAVAILABLE': não foi possível buscar os certificados
//     de validação (falha de rede). NÃO é token inválido: o usuário não deve
//     receber "faça login novamente" por uma falha externa (503).
//   - 'INVALID_TOKEN': assinatura inválida ou aud/iss/exp/sub incompatíveis
//     com o projeto (401).
//
// Como funciona: o Firebase ID Token é um JWT RS256 assinado pelo Google.
// A assinatura é verificada com os certificados públicos do Secure Token,
// buscados em https://www.googleapis.com/robot/v1/metadata/x509/
// securetoken@system.gserviceaccount.com e cacheados conforme o
// Cache-Control da resposta. É o mesmo fluxo que o Firebase Admin SDK faz
// internamente (verifyIdToken), sem depender do SDK.
const SECURETOKEN_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
let _certsCache = null; // { certs, expiresAt }

async function fetchSecureTokenCerts(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && _certsCache && _certsCache.expiresAt > now) return _certsCache.certs;
  const r = await fetch(SECURETOKEN_CERTS_URL);
  if (!r.ok) throw new Error(`certs HTTP ${r.status}`);
  const certs = await r.json();
  const cacheControl = r.headers.get('cache-control') || '';
  const m = /max-age=(\d+)/.exec(cacheControl);
  const maxAgeMs = m ? Math.min(Math.max(Number(m[1]), 300), 3600) * 1000 : 3600 * 1000;
  _certsCache = { certs, expiresAt: now + maxAgeMs };
  return certs;
}

function b64urlDecode(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

async function verifyIdToken(idToken) {
  const projectId = process.env.FIREBASE_PROJECT_ID || 'pacemaker-85909';
  const parts = typeof idToken === 'string' ? idToken.split('.') : [];
  if (parts.length !== 3) {
    console.error('[gemini/generate] INVALID_TOKEN: token não é um JWT com 3 partes.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch (e) {
    console.error('[gemini/generate] INVALID_TOKEN: token com header/payload inválidos.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (header.alg !== 'RS256' || !header.kid) {
    console.error('[gemini/generate] INVALID_TOKEN: alg/kid incompatíveis (esperado RS256).');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  let certs;
  try {
    certs = await fetchSecureTokenCerts(false);
  } catch (e) {
    console.error('[gemini/generate] AUTH_PROVIDER_UNAVAILABLE: falha de rede ao buscar certificados:', e.message);
    return { ok: false, code: 'AUTH_PROVIDER_UNAVAILABLE' };
  }
  let cert = certs[header.kid];
  if (!cert) {
    // Rotação de chaves: o kid pode ser novo — busca os certificados de
    // novo uma única vez antes de rejeitar.
    try {
      certs = await fetchSecureTokenCerts(true);
      cert = certs[header.kid];
    } catch (e) {
      console.error('[gemini/generate] AUTH_PROVIDER_UNAVAILABLE: falha de rede ao buscar certificados:', e.message);
      return { ok: false, code: 'AUTH_PROVIDER_UNAVAILABLE' };
    }
  }
  if (!cert) {
    console.error('[gemini/generate] INVALID_TOKEN: certificado (kid) não encontrado.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  let signatureValid = false;
  try {
    signatureValid = verifier.verify(cert, b64urlDecode(parts[2]));
  } catch (e) {
    signatureValid = false;
  }
  if (!signatureValid) {
    console.error('[gemini/generate] INVALID_TOKEN: assinatura inválida.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (!payload || payload.aud !== projectId) {
    console.error('[gemini/generate] INVALID_TOKEN: aud incompatível com o projeto.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    console.error('[gemini/generate] INVALID_TOKEN: iss incompatível com o projeto.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (!payload.exp || Number(payload.exp) * 1000 <= Date.now()) {
    console.error('[gemini/generate] INVALID_TOKEN: token expirado.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (!payload.sub) {
    console.error('[gemini/generate] INVALID_TOKEN: token sem sub.');
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  return { ok: true, uid: payload.sub };
}

// ── Validação do corpo ───────────────────────────────────────────────────
function validBody(body) {
  if (!body || typeof body !== 'object') return 'Corpo da requisição inválido. Envie JSON.';
  if (typeof body.userText !== 'string' || !body.userText.trim()) {
    return 'Envie "userText" com a mensagem do usuário.';
  }
  if (body.userText.length > MAX_USER_TEXT) {
    return `"userText" excede ${MAX_USER_TEXT} caracteres.`;
  }
  if (body.systemPrompt !== undefined &&
      (typeof body.systemPrompt !== 'string' || body.systemPrompt.length > MAX_SYSTEM_PROMPT)) {
    return `"systemPrompt" excede ${MAX_SYSTEM_PROMPT} caracteres.`;
  }
  if (body.history !== undefined) {
    if (!Array.isArray(body.history) || body.history.length > MAX_HISTORY_MESSAGES) {
      return `"history" deve ser uma lista de até ${MAX_HISTORY_MESSAGES} mensagens.`;
    }
    for (const m of body.history) {
      if (!m || typeof m.text !== 'string' || m.text.length > MAX_MESSAGE_CHARS ||
          (m.role !== 'user' && m.role !== 'coach')) {
        return 'Cada mensagem de "history" precisa de role ("user" ou "coach") e texto válido.';
      }
    }
  }
  if (body.model !== undefined && !ALLOWED_MODELS.includes(body.model)) {
    return `Modelo não permitido. Use: ${ALLOWED_MODELS.join(', ')}.`;
  }
  if (body.temperature !== undefined &&
      (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 1)) {
    return '"temperature" deve ser um número entre 0 e 1.';
  }
  if (body.maxOutputTokens !== undefined &&
      (!Number.isInteger(body.maxOutputTokens) || body.maxOutputTokens < 1 ||
       body.maxOutputTokens > DEFAULT_MAX_TOKENS)) {
    return `"maxOutputTokens" deve ser um inteiro entre 1 e ${DEFAULT_MAX_TOKENS}.`;
  }
  return null;
}

module.exports = async function handler(req, res) {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ message: 'Método não permitido. Use POST.' });
    return;
  }

  // Chave exclusivamente do servidor. Sem fallback para nada vindo do
  // frontend — se a env var não estiver configurada na Vercel, o endpoint
  // falha de forma explícita (500), nunca tenta usar outra fonte.
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error('[gemini/generate] SERVER_CONFIG: GEMINI_API_KEY ausente em process.env.');
    res.status(500).json({ code: 'SERVER_CONFIG', message: 'Configuração do servidor incompleta.' });
    return;
  }

  // Auth: só usuário logado no Firebase do projeto.
  const auth = req.headers.authorization || '';
  const idToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!idToken) {
    console.error('[gemini/generate] NO_TOKEN: requisição sem Authorization Bearer.');
    res.status(401).json({ code: 'NO_TOKEN', message: 'Autenticação necessária. Envie o Firebase ID Token.' });
    return;
  }
  const authResult = await verifyIdToken(idToken);
  if (!authResult.ok) {
    if (authResult.code === 'AUTH_PROVIDER_UNAVAILABLE') {
      res.status(503).json({ code: 'AUTH_PROVIDER_UNAVAILABLE', message: 'Serviço de autenticação indisponível no momento. Tente novamente.' });
      return;
    }
    res.status(401).json({ code: 'INVALID_TOKEN', message: 'Token inválido ou expirado. Faça login novamente.' });
    return;
  }
  const user = { uid: authResult.uid };

  // Corpo: a Vercel normalmente já entrega req.body parseado quando
  // Content-Type é application/json, mas tratamos string por segurança.
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = null;
    }
  }
  const bodyError = validBody(body);
  if (bodyError) {
    res.status(400).json({ message: bodyError });
    return;
  }

  // Limites diários (best-effort, ver comentário no topo).
  const userLimit = Number(process.env.GEMINI_USER_DAILY_LIMIT || 50);
  const globalLimit = Number(process.env.GEMINI_GLOBAL_DAILY_LIMIT || 1000);
  const userKey = `${user.uid}:${todayKey()}`;
  const globalKey = `global:${todayKey()}`;
  if (usageCount(userKey) >= userLimit) {
    res.status(429).json({ message: 'Limite diário de mensagens do Coach atingido. Tente amanhã.' });
    return;
  }
  if (usageCount(globalKey) >= globalLimit) {
    res.status(429).json({ message: 'Limite diário do Coach atingido. Tente amanhã.' });
    return;
  }

  // Monta o mesmo corpo que o frontend já montava em callGeminiDirect —
  // nada muda no prompt, só o lugar de onde a chave vem.
  const model = body.model || DEFAULT_MODEL;
  const temperature = body.temperature !== undefined ? body.temperature : DEFAULT_TEMPERATURE;
  const maxOutputTokens = body.maxOutputTokens || DEFAULT_MAX_TOKENS;
  const geminiHistory = (body.history || []).map((m) => ({
    role: m.role === 'coach' ? 'model' : 'user',
    parts: [{ text: m.text }],
  }));

  const geminiBody = {
    ...(body.systemPrompt
      ? { system_instruction: { parts: [{ text: body.systemPrompt }] } }
      : {}),
    contents: [
      ...geminiHistory,
      { role: 'user', parts: [{ text: body.userText }] },
    ],
    generationConfig: {
      maxOutputTokens,
      temperature,
      topP: 0.9,
      thinkingConfig: { thinkingBudget: 0 },
    },
    safetySettings: [
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
    ],
  };

  let geminiRes;
  try {
    geminiRes = await fetch(
      `${GEMINI_API_BASE}/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(geminiBody),
      }
    );
  } catch (e) {
    console.error('[gemini/generate] Falha de rede ao chamar o Gemini:', e.message);
    res.status(502).json({ message: 'Não foi possível contatar o Coach. Tente novamente.' });
    return;
  }

  let data;
  try {
    data = await geminiRes.json();
  } catch (e) {
    console.error('[gemini/generate] Resposta do Gemini não é JSON válido.');
    res.status(502).json({ message: 'Resposta inválida do Coach.' });
    return;
  }

  if (!geminiRes.ok) {
    // Repassa o status do Google (ex: 429 quota, 400 prompt inválido) sem
    // expor detalhes internos. A chave nunca aparece na resposta.
    const status = geminiRes.status === 429 ? 429 : geminiRes.status === 400 ? 400 : 502;
    res.status(status).json({
      message:
        status === 429
          ? 'O Coach está sobrecarregado no momento. Tente de novo em instantes.'
          : data?.error?.message || 'Falha ao gerar resposta do Coach.',
    });
    return;
  }

  // Filtro explícito de saída: só o texto gerado e o uso — a mesma extração
  // que o frontend já fazia em callGeminiDirect.
  const reply = (data.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('');

  if (!reply) {
    res.status(502).json({ message: 'O Coach não retornou uma resposta. Tente novamente.' });
    return;
  }

  // Conta o uso só depois de uma resposta válida.
  usageBump(userKey);
  usageBump(globalKey);

  res.status(200).json({
    reply,
    model,
    usage: data.usageMetadata || undefined,
  });
};
