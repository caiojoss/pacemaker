// /api/food/analyze.js
//
// Vercel Serverless Function (Node.js runtime).
//
// Fase Food (backend): recebe a foto de uma refeição, pede ao Gemini
// Vision uma estimativa nutricional em JSON estruturado e devolve a
// análise VALIDADA para a tela de revisão editável (UI vem em PR
// seguinte). Mesmo padrão do /api/gemini/generate: chave só no servidor,
// Firebase ID Token + App Check via api/_auth.js, CORS e cota diária via
// api/_proxy.js.
//
// Privacidade (regra dura): a foto NÃO é persistida em lugar nenhum —
// não vai para Firestore, Storage, log nem resposta. Ela vive só na
// memória desta invocação e na chamada ao Gemini. O que o app guarda
// depois (PR de UI/dados) é só o número confirmado pelo usuário.
//
// Cota: a MESMA do Coach (usage/{uid}, GEMINI_USER_DAILY_LIMIT,
// default 50/dia, janela America/Sao_Paulo) — contador separado
// exigiria rules novas; o teto compartilhado protege custo/quota.
// Só consome cota em análise válida entregue (erro de validação,
// bloqueio de segurança e resposta fora de formato não consomem).
//
// Request esperado (POST, JSON) — exatamente UMA entrada:
//   { "image": { "mimeType": "image/jpeg", "data": "<base64>" },
//     "mealType": "almoco" }                       // foto
//   { "text": "2 ovos mexidos, 1 pão francês...", "mealType": "cafe-da-manha" }
//   { "item": { "name": "crepioca", "grams": 120 } }  // renomear item:
//        recalcula a estimativa daquele item (gramas mantidas se vierem)
//
// Limites da imagem (o cliente DEVE comprimir antes de enviar —
// referência para a UI: redimensionar para no máximo 1024px no maior
// lado e JPEG qualidade ~0,8, mirando < 1,5 MB):
//   - mimeType: image/jpeg | image/png | image/webp (HEIC não: o
//     cliente converte para JPEG via canvas, que todo navegador faz)
//   - tamanho decodificado: até 2.000.000 bytes (~2,7 MB em base64,
//     dentro do teto de body da Vercel)
//   - assinatura (magic bytes) conferida contra o mimeType declarado:
//     base64 de outra coisa com mimeType de imagem é rejeitado
//
// Response (200):
//   {
//     "analysis": {
//       "items": [{ "name", "grams", "kcal", "protein", "carbs", "fat" }],
//       "total": { "grams", "kcal", "protein", "carbs", "fat" },
//       "confidence": 0.9,              // 0–1, estimativa do modelo
//       "assumptions": ["..."]          // premissas explícitas da IA
//     },
//     "model": "gemini-2.5-flash",
//     "usage": {...}
//   }
// O total é SOMADO NO SERVIDOR a partir dos itens validados — nunca o
// total que o modelo declarar. Valores fora dos tetos abaixo rejeitam
// a análise inteira (502 UPSTREAM_INVALID): clampar silenciosamente
// um número nutricional absurdo fingiria precisão que não existe; a
// UI pede para tirar outra foto. Sem comida identificável:
// 422 FOOD_NOT_DETECTED, também sem consumir cota.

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

const SERVICE = 'food/analyze';
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const MODEL = 'gemini-2.5-flash'; // fixo: cliente não escolhe modelo

const MAX_IMAGE_BYTES = 2000000;
// base64 infla ~4/3; teto de chars derivado do teto de bytes + folga
// para padding. Rejeitar pelo comprimento antes de decodificar evita
// alocar buffer gigante de um body abusivo.
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4;
const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const ALLOWED_MEAL_TYPES = [
  'cafe-da-manha', 'lanche-da-manha', 'almoco',
  'lanche-da-tarde', 'jantar', 'outra',
];

// Tetos da análise (por item e total). Generosos para um prato real,
// duros contra alucinação: 2 kg de um item ou 3.000 kcal num item só
// não é estimativa, é erro do modelo.
const MAX_ITEMS = 20;
const MAX_ITEM_NAME_CHARS = 80;
const MAX_GRAMS_PER_ITEM = 2000;
const MAX_KCAL_PER_ITEM = 3000;
const MAX_MACRO_PER_ITEM = 300; // proteína/carbo/gordura, em gramas
const MAX_TOTAL_GRAMS = 4000;
const MAX_TOTAL_KCAL = 6000;
const MAX_ASSUMPTIONS = 6;
const MAX_ASSUMPTION_CHARS = 160;

const MAX_TEXT_CHARS = 500;
const FOOD_TEXT_PROMPT = [
  'Você é o analisador nutricional do PACEMAKER. O usuário descreveu',
  'uma refeição em texto livre. Identifique cada alimento citado e',
  'estime, por item: nome em português, quantidade em gramas, calorias',
  '(kcal), proteína, carboidratos e gordura em gramas. Use as',
  'quantidades citadas; quando não houver, assuma porção caseira',
  'padrão e declare nas premissas. Responda SOMENTE com o JSON do',
  'schema: items, confidence (0 a 1) e assumptions (premissas curtas',
  'em português). Se o texto não descrever comida, retorne items',
  'vazio e confidence baixa. Nunca invente alimento não citado.',
].join(' ');
const FOOD_ITEM_PROMPT = [
  'Você é o analisador nutricional do PACEMAKER. Estime UM alimento',
  'pelo nome (e gramas, se informadas): nome em português, gramas,',
  'calorias (kcal), proteína, carboidratos e gordura em gramas.',
  'Se as gramas forem informadas, mantenha exatamente essa quantidade.',
  'Responda SOMENTE com o JSON do schema, com items contendo só esse',
  'alimento, confidence (0 a 1) e assumptions curtas em português.',
  'Se o nome não for um alimento, retorne items vazio.',
].join(' ');

const FOOD_PROMPT = [
  'Você é o analisador nutricional do PACEMAKER. A imagem é a foto de',
  'uma refeição. Identifique cada alimento visível e estime, por item:',
  'nome em português, quantidade em gramas, calorias (kcal), proteína,',
  'carboidratos e gordura em gramas.',
  'Estime as porções pelo tamanho aparente no prato. Seja conservador:',
  'óleo, molho e fritura nem sempre são visíveis — quando presumir algo',
  'assim, declare nas premissas.',
  'Responda SOMENTE com o JSON do schema: items (lista), confidence',
  '(0 a 1, sua confiança geral na estimativa) e assumptions (premissas',
  'curtas em português, ex.: "frango grelhado sem óleo aparente").',
  'Se não houver comida identificável na imagem, retorne items vazio e',
  'confidence baixa. Nunca invente alimento que não está visível.',
].join(' ');

// Schema de saída estruturada do Gemini (responseSchema): o modelo é
// instruído a responder neste formato; a validação abaixo continua
// sendo a autoridade — schema do provedor não substitui validação.
const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          grams: { type: 'NUMBER' },
          kcal: { type: 'NUMBER' },
          protein: { type: 'NUMBER' },
          carbs: { type: 'NUMBER' },
          fat: { type: 'NUMBER' },
        },
        required: ['name', 'grams', 'kcal', 'protein', 'carbs', 'fat'],
      },
    },
    confidence: { type: 'NUMBER' },
    assumptions: { type: 'ARRAY', items: { type: 'STRING' } },
  },
  required: ['items', 'confidence', 'assumptions'],
};

// ── Validação da imagem ──────────────────────────────────────────────────
// Retorna { error } ou { mimeType, data } com data normalizado (sem
// prefixo data: e sem whitespace). A assinatura é conferida nos
// primeiros bytes decodificados — mimeType declarado não basta.
function validateImage(image) {
  if (!image || typeof image !== 'object') {
    return { error: 'Envie "image" com mimeType e data (base64).' };
  }
  const mimeType = image.mimeType;
  if (!ALLOWED_MIME_TYPES.includes(mimeType)) {
    return { error: `mimeType não permitido. Use: ${ALLOWED_MIME_TYPES.join(', ')}.` };
  }
  let data = image.data;
  if (typeof data !== 'string' || !data.trim()) {
    return { error: 'Envie "image.data" com a foto em base64.' };
  }
  data = data.trim();
  // Aceita data URL por conveniência do cliente, mas o mimeType dela
  // precisa bater com o declarado — divergência é rejeitada, não
  // resolvida em silêncio.
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(data);
  if (dataUrl) {
    if (dataUrl[1] !== mimeType) {
      return { error: 'mimeType da data URL diverge do mimeType declarado.' };
    }
    data = dataUrl[2];
  }
  data = data.replace(/\s+/g, '');
  if (data.length > MAX_IMAGE_BASE64_CHARS) {
    return { error: `Foto excede ${MAX_IMAGE_BYTES} bytes. Comprima antes de enviar.` };
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) {
    return { error: '"image.data" não é base64 válido.' };
  }
  const head = Buffer.from(data.slice(0, 24), 'base64');
  const decodedBytes = Math.floor((data.length * 3) / 4)
    - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (decodedBytes <= 0 || decodedBytes > MAX_IMAGE_BYTES) {
    return { error: `Foto excede ${MAX_IMAGE_BYTES} bytes. Comprima antes de enviar.` };
  }
  const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isPng = head.length >= 8
    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
  const isWebp = head.length >= 12
    && head.toString('ascii', 0, 4) === 'RIFF'
    && head.toString('ascii', 8, 12) === 'WEBP';
  const signatureOk = (mimeType === 'image/jpeg' && isJpeg)
    || (mimeType === 'image/png' && isPng)
    || (mimeType === 'image/webp' && isWebp);
  if (!signatureOk) {
    return { error: 'Conteúdo da foto não corresponde ao mimeType declarado.' };
  }
  return { mimeType, data };
}

function validBody(body) {
  if (!body || typeof body !== 'object') return 'Corpo da requisição inválido. Envie JSON.';
  if (body.mealType !== undefined && !ALLOWED_MEAL_TYPES.includes(body.mealType)) {
    return `"mealType" deve ser um de: ${ALLOWED_MEAL_TYPES.join(', ')}.`;
  }
  return null;
}

// Entrada alternativa: texto livre ou item renomeado. Retorna
// { kind: 'image'|'text'|'item', ... } ou { error, code }.
function validateInput(body) {
  const kinds = ['image', 'text', 'item'].filter((k) => body[k] !== undefined);
  if (kinds.length !== 1) {
    return { error: 'Envie exatamente uma entrada: "image", "text" ou "item".', code: 'INVALID_INPUT' };
  }
  if (kinds[0] === 'image') {
    const image = validateImage(body.image);
    if (image.error) return { error: image.error, code: 'INVALID_IMAGE' };
    return { kind: 'image', image };
  }
  if (kinds[0] === 'text') {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length < 3 || text.length > MAX_TEXT_CHARS) {
      return { error: `Descreva a refeição em até ${MAX_TEXT_CHARS} caracteres.`, code: 'INVALID_TEXT' };
    }
    return { kind: 'text', text };
  }
  const item = body.item;
  const name = item && typeof item.name === 'string' ? item.name.trim() : '';
  if (!name || name.length > MAX_ITEM_NAME_CHARS) {
    return { error: 'Informe o nome do alimento (até 80 caracteres).', code: 'INVALID_ITEM' };
  }
  let grams;
  if (item.grams !== undefined) {
    grams = Number(item.grams);
    if (!Number.isFinite(grams) || grams <= 0 || grams > MAX_GRAMS_PER_ITEM) {
      return { error: 'Gramas do item fora do intervalo aceito.', code: 'INVALID_ITEM' };
    }
    grams = Math.round(grams);
  }
  return { kind: 'item', item: { name, grams } };
}

// ── Validação/sanitização da análise do modelo ───────────────────────────
// Retorna { analysis } | { empty: true } | { error }. Qualquer valor
// fora de formato/teto rejeita a análise inteira (ver cabeçalho).
function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}
function round1(v) {
  return Math.round(v * 10) / 10;
}

function parseAnalysis(rawText) {
  let parsed;
  try {
    // responseMimeType JSON já entrega JSON puro; o strip de cerca é
    // só defesa se o modelo escapar do formato.
    const text = String(rawText || '').trim()
      .replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    parsed = JSON.parse(text);
  } catch (e) {
    return { error: 'json-invalido' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'formato-invalido' };
  }
  if (!Array.isArray(parsed.items)) return { error: 'items-invalido' };
  if (parsed.items.length === 0) return { empty: true };
  if (parsed.items.length > MAX_ITEMS) return { error: 'items-excede-teto' };
  if (!isFiniteNumber(parsed.confidence)
      || parsed.confidence < 0 || parsed.confidence > 1) {
    return { error: 'confidence-invalida' };
  }
  if (!Array.isArray(parsed.assumptions)
      || parsed.assumptions.length > MAX_ASSUMPTIONS
      || parsed.assumptions.some((a) => typeof a !== 'string'
        || !a.trim() || a.trim().length > MAX_ASSUMPTION_CHARS)) {
    return { error: 'assumptions-invalidas' };
  }

  const items = [];
  const total = { grams: 0, kcal: 0, protein: 0, carbs: 0, fat: 0 };
  for (const raw of parsed.items) {
    if (!raw || typeof raw !== 'object') return { error: 'item-invalido' };
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!name || name.length > MAX_ITEM_NAME_CHARS) return { error: 'item-nome-invalido' };
    const { grams, kcal, protein, carbs, fat } = raw;
    if (![grams, kcal, protein, carbs, fat].every(isFiniteNumber)) {
      return { error: 'item-numero-invalido' };
    }
    if (grams <= 0 || grams > MAX_GRAMS_PER_ITEM
        || kcal < 0 || kcal > MAX_KCAL_PER_ITEM
        || protein < 0 || protein > MAX_MACRO_PER_ITEM
        || carbs < 0 || carbs > MAX_MACRO_PER_ITEM
        || fat < 0 || fat > MAX_MACRO_PER_ITEM) {
      return { error: 'item-fora-dos-tetos' };
    }
    const item = {
      name,
      grams: Math.round(grams),
      kcal: Math.round(kcal),
      protein: round1(protein),
      carbs: round1(carbs),
      fat: round1(fat),
    };
    items.push(item);
    total.grams += item.grams;
    total.kcal += item.kcal;
    total.protein = round1(total.protein + item.protein);
    total.carbs = round1(total.carbs + item.carbs);
    total.fat = round1(total.fat + item.fat);
  }
  if (total.grams > MAX_TOTAL_GRAMS || total.kcal > MAX_TOTAL_KCAL) {
    return { error: 'total-fora-dos-tetos' };
  }

  return {
    analysis: {
      items,
      total,
      confidence: Math.round(parsed.confidence * 100) / 100,
      assumptions: parsed.assumptions.map((a) => a.trim()),
    },
  };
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

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    logEvent('error', SERVICE, 'SERVER_CONFIG', { status: 500 });
    res.status(500).json({ code: 'SERVER_CONFIG', message: 'Configuração do servidor incompleta.' });
    return;
  }

  const authResult = await authenticateRequest(req, res, '[food/analyze]');
  if (!authResult.ok) return;
  const user = { uid: authResult.uid };
  const idToken = authResult.idToken;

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
  const input = validateInput(body);
  if (input.error) {
    res.status(400).json({ code: input.code, message: input.error });
    return;
  }

  // Cota diária compartilhada com o Coach (ver cabeçalho).
  const userLimit = Number(process.env.GEMINI_USER_DAILY_LIMIT || 50);
  const globalLimit = Number(process.env.GEMINI_GLOBAL_DAILY_LIMIT || 1000);
  const userKey = `${user.uid}:${todayKey()}`;
  const globalKey = `global:${todayKey()}`;
  let persistentUsage = null;
  try {
    persistentUsage = await checkUserUsagePersistent(idToken, user.uid, userLimit, SERVICE);
  } catch (e) {
    logEvent('warn', SERVICE, 'USAGE_PERSISTENT_UNAVAILABLE', { stage: 'usage-check' });
    persistentUsage = null;
  }
  if (persistentUsage && persistentUsage.limited) {
    logEvent('warn', SERVICE, 'RATE_LIMITED', { status: 429, limitedBy: 'persistent' });
    res.status(429).json({ message: 'Limite diário de análises atingido. Tente amanhã.' });
    return;
  }
  if (usageCount(userKey) >= userLimit) {
    logEvent('warn', SERVICE, 'RATE_LIMITED', { status: 429, limitedBy: 'memory-user' });
    res.status(429).json({ message: 'Limite diário de análises atingido. Tente amanhã.' });
    return;
  }
  if (usageCount(globalKey) >= globalLimit) {
    logEvent('warn', SERVICE, 'RATE_LIMITED', { status: 429, limitedBy: 'memory-global' });
    res.status(429).json({ message: 'Limite diário atingido. Tente amanhã.' });
    return;
  }

  const mealHint = body.mealType
    ? ` A refeição registrada é: ${body.mealType.replace(/-/g, ' ')}.`
    : '';
  const parts = input.kind === 'image'
    ? [{ text: FOOD_PROMPT + mealHint },
       { inlineData: { mimeType: input.image.mimeType, data: input.image.data } }]
    : input.kind === 'text'
      ? [{ text: `${FOOD_TEXT_PROMPT}${mealHint}\n\nDescrição do usuário: ${input.text}` }]
      : [{ text: `${FOOD_ITEM_PROMPT}\n\nAlimento: ${input.item.name}`
          + (input.item.grams ? `\nGramas: ${input.item.grams}` : '') }];
  const geminiBody = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      maxOutputTokens: 2048,
      temperature: 0.2,
      topP: 0.9,
      thinkingConfig: { thinkingBudget: 0 },
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
    // Mesmas safety settings do Coach (ver api/gemini/generate.js).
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
      `${GEMINI_API_BASE}/${MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(geminiBody),
      }
    );
  } catch (e) {
    logEvent('error', SERVICE, 'UPSTREAM_UNAVAILABLE', { status: 502, latencyMs: Date.now() - upstreamStart, model: MODEL });
    res.status(502).json({ code: 'UPSTREAM_UNAVAILABLE', message: 'Não foi possível analisar agora. Tente novamente.' });
    return;
  }

  let data;
  try {
    data = await geminiRes.json();
  } catch (e) {
    logEvent('error', SERVICE, 'UPSTREAM_INVALID', { status: 502, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model: MODEL });
    res.status(502).json({ code: 'UPSTREAM_INVALID', message: 'Resposta inválida da análise.' });
    return;
  }

  if (!geminiRes.ok) {
    const status = geminiRes.status === 429 ? 429 : geminiRes.status === 400 ? 400 : 502;
    logEvent('warn', SERVICE,
      status === 429 ? 'UPSTREAM_RATE_LIMITED' : status === 502 && geminiRes.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_ERROR',
      { status, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model: MODEL });
    res.status(status).json({
      ...(status === 502 ? { code: geminiRes.status >= 500 ? 'UPSTREAM_UNAVAILABLE' : 'UPSTREAM_ERROR' } : {}),
      message: status === 429
        ? 'A análise está sobrecarregada no momento. Tente de novo em instantes.'
        : 'Falha ao analisar a foto.',
    });
    return;
  }

  const candidate = data.candidates?.[0];
  if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') {
    logEvent('warn', SERVICE, 'SAFETY_BLOCKED', {
      status: 422, latencyMs: Date.now() - upstreamStart, model: MODEL,
      reason: data.promptFeedback?.blockReason || candidate.finishReason,
    });
    res.status(422).json({
      code: 'SAFETY_BLOCKED',
      message: 'Não foi possível analisar isso. Tente de outro jeito.',
    });
    return;
  }

  const rawText = (candidate?.content?.parts || [])
    .filter((p) => !p.thought)
    .map((p) => p.text || '')
    .join('');
  const result = parseAnalysis(rawText);
  if (result.empty) {
    logEvent('info', SERVICE, 'FOOD_NOT_DETECTED', { status: 422, latencyMs: Date.now() - upstreamStart, model: MODEL });
    res.status(422).json({
      code: 'FOOD_NOT_DETECTED',
      message: input.kind === 'image'
        ? 'Não identifiquei comida nessa foto. Tente outra, mais de perto do prato.'
        : 'Não identifiquei comida nessa descrição. Tente detalhar os alimentos.',
    });
    return;
  }
  if (result.error) {
    logEvent('warn', SERVICE, 'UPSTREAM_INVALID', {
      status: 502, upstreamStatus: geminiRes.status,
      latencyMs: Date.now() - upstreamStart, model: MODEL, reason: result.error,
    });
    res.status(502).json({
      code: 'UPSTREAM_INVALID',
      message: 'A análise voltou fora do formato esperado. Tente novamente.',
    });
    return;
  }

  // Cota só depois de análise válida entregue (igual ao Coach).
  usageBump(userKey);
  usageBump(globalKey);
  if (persistentUsage) {
    await bumpUserUsagePersistent(idToken, user.uid, persistentUsage, SERVICE);
  }

  logEvent('info', SERVICE, 'OK', { status: 200, upstreamStatus: geminiRes.status, latencyMs: Date.now() - upstreamStart, model: MODEL });
  res.status(200).json({
    analysis: result.analysis,
    model: MODEL,
    usage: data.usageMetadata || undefined,
  });
};

// Exposto só para os testes.
module.exports.validateImage = validateImage;
module.exports.validateInput = validateInput;
module.exports.parseAnalysis = parseAnalysis;
module.exports.MAX_IMAGE_BYTES = MAX_IMAGE_BYTES;
module.exports.ALLOWED_MIME_TYPES = ALLOWED_MIME_TYPES;
