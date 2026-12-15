// /api/gemini/generate.js
//
// Vercel Serverless Function (Node.js runtime).
//
// Responsabilidade única: repassar uma chamada de geração de texto ao Gemini
// usando a GEMINI_API_KEY do servidor — a chave NUNCA chega ao navegador.
// Mesmo padrão do /api/strava/token.js.
//
// Por que existe: o frontend chamava o Gemini direto do navegador com a
// chave do admin distribuída via Remote Config. Qualquer usuário autenticado
// recebia a chave e podia extraí-la do tráfego e usá-la fora do app, com o
// custo caindo todo na conta do admin. Com este endpoint, o navegador só
// precisa do Firebase ID Token do usuário logado.
//
// Fluxo:
//   navegador (Firebase Auth) --POST /api/gemini/generate--> Vercel
//   Vercel valida o ID Token no Google, verifica o App Check, aplica
//   limite por usuário e chama o Gemini com a chave de process.env.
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
// App Check (launch hardening):
// O navegador envia o token do Firebase App Check (reCAPTCHA Enterprise) no header
// `X-Firebase-AppCheck`. O token é um JWT RS256 verificado aqui com o JWKS
// público do App Check (https://firebaseappcheck.googleapis.com/v1/jwks),
// sem firebase-admin: checa assinatura, alg RS256, typ JWT,
// iss === https://firebaseappcheck.googleapis.com/<projectNumber>,
// aud contém projects/<projectNumber>, exp no futuro e sub presente.
// Enforcement é gradual, controlado por env var:
//   APP_CHECK_ENFORCE=true  → sem token válido, a chamada é rejeitada
//                             (401 APP_CHECK_REQUIRED / APP_CHECK_INVALID).
//   APP_CHECK_ENFORCE!=true → token inválido/ausente só é registrado em
//                             log; a chamada segue (rollout seguro enquanto
//                             o App Check não está configurado no console).
// Passos de console: ver docs/app-check-setup.md.
// A validação (ID Token + App Check) vive em api/_auth.js, compartilhada
// com o /api/strava/token — authenticateRequest() concentra códigos e
// mensagens de erro dos dois endpoints.
//
// Limite por usuário (launch hardening): persistente no Firestore, via
// REST API com o próprio ID Token do usuário (sem segredo de servidor):
// documento `usage/{uid}` com { day: 'YYYY-MM-DD', count: N }. O proxy lê
// antes da chamada e grava depois de uma resposta válida. As regras em
// firestore.rules só permitem ao dono criar com count==1 e atualizar
// incrementando de 1 em 1 (ou resetando para 1 quando o dia muda), e
// rejeitam day no futuro — ninguém consegue zerar a própria cota por
// baixo nem matar o contador gravando um dia futuro (o proxy também
// trata doc com dia futuro como limite atingido). A janela diária é
// America/Sao_Paulo. Limitação conhecida: sem Admin SDK o contador não
// é à prova de adulteração total; o limite em memória (segunda camada)
// e o App Check mitigam. O contador global continua em memória (best-effort): um doc
// global editável por qualquer usuário autenticado seria um vetor de DoS
// (qualquer um poderia inflar o contador e derrubar o Coach para todos).
//
// CORS (launch hardening): allowlist explícita — domínio de produção,
// previews da Vercel do projeto (pacemaker-*.vercel.app) e localhost.
// Qualquer outra Origin não recebe Access-Control-Allow-Origin e o
// navegador bloqueia a leitura da resposta. Requisições sem Origin
// (curl, server-to-server) seguem sem headers CORS.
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
//   A reply sai aparada (trim) e com teto de tamanho (capReply abaixo):
//   maxOutputTokens limita tokens, não chars — 8.192 tokens podem virar
//   dezenas de milhares de chars no chat/Firestore. Teto normal de
//   8.000 chars; bloco <plano> completo fechando dentro do teto
//   estendido de 16.000 nunca é amputado (ver capReply).
//
// Limites (env, com defaults):
//   GEMINI_USER_DAILY_LIMIT   — chamadas por usuário por dia (default 50)
//   GEMINI_GLOBAL_DAILY_LIMIT — chamadas totais por dia (default 1000)
//   APP_CHECK_ENFORCE         — 'true' para exigir token App Check válido
//   FIREBASE_PROJECT_NUMBER   — número do projeto (default 724345484064,
//                               público — consta no appId do Firebase web)
//
// Env vars obrigatórias na Vercel:
//   GEMINI_API_KEY        — chave do Gemini (nunca commitar, nunca expor)
//   FIREBASE_PROJECT_ID   — default "pacemaker-85909"

const { authenticateRequest } = require('../_auth');
const { logEvent } = require('../_log');
const {
  setCorsHeaders,
  todayKey,
  usageCount,
  usageBump,
  checkUserUsagePersistent,
  bumpUserUsagePersistent,
} = require('../_proxy');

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

// ── Teto da reply (além de maxOutputTokens) ─────────────────────────────
// 8.000 chars é generoso para uma resposta de chat (~1.300 palavras) e
// também cobre as chamadas internas do Coach Memory (resumo/fatos, com
// maxOutputTokens bem menores) sem truncar o JSON delas. O teto
// estendido existe só para o bloco <plano>: um plano válido tem ~1–1,5k
// chars de JSON, mas pode vir depois de uma explicação longa — amputar
// o bloco no teto normal destruiria um plano bom (o front mostraria
// "não consegui montar o plano"). Regras de capReply():
//   1. trim sempre; até 8.000 chars, intacta.
//   2. Com <plano> (fechado, ou sem fechamento até o fim — o front lê os
//      dois) terminando dentro de 16.000: se a reply inteira cabe no
//      teto estendido, NÃO trunca; se passa dele, corta logo após o
//      bloco, preservando-o completo (o excedente é prosa pós-plano).
//   3. Bloco terminando além de 16.000 (gigante — plano de 7 dias não
//      chega perto disso, então não é um plano válido plausível): nunca
//      entrega bloco cortado no meio; mantém só o texto antes dele,
//      truncado no teto normal. Se não há texto antes, retorna '' e o
//      handler responde 502 UPSTREAM_INVALID (erro claro, sem cota).
//   4. Sem bloco: trunca em 8.000.
// Toda truncagem leva o marcador visível de corte — nunca fingir que a
// resposta terminou onde foi cortada.
const MAX_REPLY_CHARS = 8000;
const MAX_REPLY_CHARS_WITH_PLAN = 16000;
const REPLY_TRUNCATION_MARKER = '\n\n[…resposta truncada]';

function truncateWithMarker(text, maxChars) {
  const trimmed = text.trimEnd();
  if (trimmed.length + REPLY_TRUNCATION_MARKER.length <= maxChars) {
    return trimmed + REPLY_TRUNCATION_MARKER;
  }
  let cut = trimmed.slice(0, maxChars - REPLY_TRUNCATION_MARKER.length).trimEnd();
  // Não deixar metade de um par surrogate (emoji) no corte.
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return cut + REPLY_TRUNCATION_MARKER;
}

function capReply(raw) {
  const reply = String(raw || '').trim();
  if (reply.length <= MAX_REPLY_CHARS) return reply;

  const planStart = reply.search(/<plano>/i);
  if (planStart !== -1) {
    const closed = /<plano>[\s\S]*?<\/plano>/i.exec(reply);
    // Sem fechamento, o bloco vai até o fim (extractCoachPlan no front
    // lê assim também) — planEnd é o fim da reply.
    const planEnd = closed ? closed.index + closed[0].length : reply.length;
    if (planEnd <= MAX_REPLY_CHARS_WITH_PLAN) {
      if (reply.length <= MAX_REPLY_CHARS_WITH_PLAN) return reply;
      return reply.slice(0, planEnd) + REPLY_TRUNCATION_MARKER;
    }
    const preamble = reply.slice(0, planStart).trim();
    if (!preamble) return '';
    return truncateWithMarker(preamble, MAX_REPLY_CHARS);
  }

  return truncateWithMarker(reply, MAX_REPLY_CHARS);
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
    logEvent('error', 'gemini/generate', 'SERVER_CONFIG', { status: 500 });
    res.status(500).json({ code: 'SERVER_CONFIG', message: 'Configuração do servidor incompleta.' });
    return;
  }

  // Auth: só usuário logado no Firebase do projeto (Google ou anônimo) +
  // App Check com enforcement gradual — validação compartilhada em
  // api/_auth.js, mesmo padrão do /api/strava/token. Em falha, o helper
  // já escreveu a resposta (401/503 com code) e retorna { ok: false }.
  const authResult = await authenticateRequest(req, res, '[gemini/generate]');
  if (!authResult.ok) return;
  const user = { uid: authResult.uid };
  const idToken = authResult.idToken;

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

  // Limites diários.
  // 1) Por usuário: persistente no Firestore (via REST com o ID Token do
  //    usuário) + em memória como segunda camada. Se o Firestore falhar,
  //    checkUserUsagePersistent retorna null e só o limite em memória vale.
  // 2) Global: só em memória (best-effort — ver comentário no topo).
  const userLimit = Number(process.env.GEMINI_USER_DAILY_LIMIT || 50);
  const globalLimit = Number(process.env.GEMINI_GLOBAL_DAILY_LIMIT || 1000);
  const userKey = `${user.uid}:${todayKey()}`;
  const globalKey = `global:${todayKey()}`;
  let persistentUsage = null;
  try {
    persistentUsage = await checkUserUsagePersistent(idToken, user.uid, userLimit);
  } catch (e) {
    logEvent('warn', 'gemini/generate', 'USAGE_PERSISTENT_UNAVAILABLE', { stage: 'usage-check' });
    persistentUsage = null;
  }
  if (persistentUsage && persistentUsage.limited) {
    logEvent('warn', 'gemini/generate', 'RATE_LIMITED', { status: 429, limitedBy: 'persistent' });
    res.status(429).json({ message: 'Limite diário de mensagens do Coach atingido. Tente amanhã.' });
    return;
  }
  if (usageCount(userKey) >= userLimit) {
    logEvent('warn', 'gemini/generate', 'RATE_LIMITED', { status: 429, limitedBy: 'memory-user' });
    res.status(429).json({ message: 'Limite diário de mensagens do Coach atingido. Tente amanhã.' });
    return;
  }
  if (usageCount(globalKey) >= globalLimit) {
    logEvent('warn', 'gemini/generate', 'RATE_LIMITED', { status: 429, limitedBy: 'memory-global' });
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
    // Safety settings calibradas para um Coach de treino (antes era
    // BLOCK_NONE em tudo — qualquer sessão, inclusive anônima, podia gerar
    // conteúdo abusivo com a chave/cota do admin):
    // - HARASSMENT e DANGEROUS_CONTENT só em HIGH: linguagem motivacional
    //   dura ("sem desculpas") e coaching de esforço extremo, risco de
    //   lesão e suplementação não podem cair em falso positivo; HIGH ainda
    //   barra assédio grave e instruções de dano grave.
    // - HATE_SPEECH e SEXUALLY_EXPLICIT em MEDIUM: sem contexto legítimo
    //   de treino (anatomia/fisiologia não é conteúdo sexualmente
    //   explícito, então MEDIUM não deve barrar conversa de saúde/corpo).
    // Resposta bloqueada vira erro visível SAFETY_BLOCKED (ver abaixo),
    // nunca mock silencioso, e não consome cota do usuário.
    safetySettings: [
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' },
    ],
  };

  let geminiRes;
  const upstreamStart = Date.now();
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
    logEvent('error', 'gemini/generate', 'UPSTREAM_UNAVAILABLE', { status: 502, latencyMs: Date.now() - upstreamStart, model });
    res.status(502).json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Não foi possível contatar o Coach. Tente novamente.' });
    return;
  }

  let data;
  try {
    data = await geminiRes.json();
  } catch (e) {
    logEvent('error', 'gemini/generate', 'UPSTREAM_INVALID', { status: 502, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model });
    res.status(502).json({ code: 'UPSTREAM_INVALID', message: 'Resposta inválida do Coach.' });
    return;
  }

  if (!geminiRes.ok) {
    // Repassa o status do Google (ex: 429 quota, 400 prompt inválido) sem
    // expor detalhes internos. A chave nunca aparece na resposta.
    const status = geminiRes.status === 429 ? 429 : geminiRes.status === 400 ? 400 : 502;
    logEvent('warn', 'gemini/generate',
      status === 429 ? 'UPSTREAM_RATE_LIMITED' : status === 502 && geminiRes.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_ERROR',
      { status, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model });
    res.status(status).json({
      // 5xx do Google (ex.: 503 "high demand") é indisponibilidade
      // temporária do provedor; o front mostra a mensagem de alta demanda
      // só nesse caso, não para qualquer 502.
      ...(status === 502 ? { code: geminiRes.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_ERROR' } : {}),
      message:
        status === 429
          ? 'O Coach está sobrecarregado no momento. Tente de novo em instantes.'
          : data?.error?.message || 'Falha ao gerar resposta do Coach.',
    });
    return;
  }

  // Bloqueio de segurança do Gemini: prompt barrado (promptFeedback) ou
  // geração interrompida (finishReason SAFETY, mesmo com texto parcial —
  // parcial de conteúdo barrado não é entregue). Vira erro visível e
  // distinguível no frontend, sem consumir cota (o bump de uso só acontece
  // depois de uma resposta válida, mais abaixo — este retorno antecipado
  // não passa por ele).
  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') {
    logEvent('warn', 'gemini/generate', 'SAFETY_BLOCKED', {
      status: 422, latencyMs: Date.now() - upstreamStart, model,
      reason: data.promptFeedback?.blockReason || candidate.finishReason,
    });
    res.status(422).json({
      code: 'SAFETY_BLOCKED',
      message: 'O Coach não pôde responder a essa mensagem. Tente reformular.',
    });
    return;
  }

  // Filtro explícito de saída: só o texto gerado e o uso — a mesma extração
  // que o frontend já fazia em callGeminiDirect. capReply faz o trim e
  // aplica o teto de tamanho preservando bloco <plano> completo (ver as
  // regras junto às constantes MAX_REPLY_CHARS).
  const reply = capReply((data.candidates?.[0]?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join(''));

  if (!reply) {
    logEvent('warn', 'gemini/generate', 'UPSTREAM_INVALID', { status: 502, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model });
    res.status(502).json({ code: 'UPSTREAM_INVALID', message: 'O Coach não retornou uma resposta. Tente novamente.' });
    return;
  }

  // Conta o uso só depois de uma resposta válida.
  usageBump(userKey);
  usageBump(globalKey);
  if (persistentUsage) {
    await bumpUserUsagePersistent(idToken, user.uid, persistentUsage);
  }

  logEvent('info', 'gemini/generate', 'OK', { status: 200, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model });
  res.status(200).json({
    reply,
    model,
    usage: data.usageMetadata || undefined,
  });
};

// Exposto só para os testes (janela diária em America/Sao_Paulo e o
// teto/trim da reply).
module.exports.todayKey = todayKey;
module.exports.capReply = capReply;
module.exports.MAX_REPLY_CHARS = MAX_REPLY_CHARS;
module.exports.MAX_REPLY_CHARS_WITH_PLAN = MAX_REPLY_CHARS_WITH_PLAN;
