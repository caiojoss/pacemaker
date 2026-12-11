// /api/strava/token.js
//
// Vercel Serverless Function (Node.js runtime).
//
// Responsabilidade única: trocar um código OAuth do Strava por tokens de
// acesso (grant_type=authorization_code), ou renovar um access_token
// existente (grant_type=refresh_token) — SEMPRE usando o Client Secret do
// lado do servidor. O Client Secret nunca chega ao navegador: é lido
// exclusivamente de process.env e nunca incluído na resposta.
//
// O frontend (exchangeStravaCode, refreshStravaToken) chama este endpoint
// via fetch same-origin ('/api/strava/token'), enviando o Firebase ID Token
// (Authorization: Bearer) e o token do App Check (X-Firebase-AppCheck) —
// mesmo padrão do /api/gemini/generate, validação compartilhada em
// api/_auth.js. Sessão anônima também vale: o que se exige é um usuário do
// projeto (Google ou anônimo) chamando pelo app, não uma conta específica.
// Sem isso, qualquer um com um code/refresh_token do Strava podia usar este
// endpoint como oráculo de troca usando o Client Secret do servidor.
//
// Request esperado (POST, JSON):
//   { "code": "<código OAuth recebido no redirect>" }   -> grant_type=authorization_code
//   { "refresh_token": "<refresh_token salvo>" }        -> grant_type=refresh_token
//
// Response (200): mesmo formato que o Strava já retorna e que o frontend
// atual já espera — access_token, refresh_token, expires_at, athlete (quando
// aplicável). client_id/client_secret NUNCA aparecem na resposta.

const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';

// ── CORS: allowlist explícita (mesmo padrão do /api/gemini/generate) ────
// Produção + previews do projeto + localhost (dev). Antes, qualquer
// Origin era refletida — na prática, qualquer site podia ler a resposta
// no navegador e usar este endpoint como oráculo de troca de token,
// apesar do comentário antigo afirmar o contrário. O frontend chama
// same-origin (fetch('/api/strava/token')), então a allowlist não quebra
// o fluxo OAuth; ela só impede terceiros. CORS é defesa em profundidade —
// a barreira de verdade é a autenticação (ID Token + App Check, ver
// api/_auth.js), igual ao proxy do Gemini.
const { authenticateRequest } = require('../_auth');
const { logEvent } = require('../_log');
const ALLOWED_ORIGINS = [
  'https://pacemaker-hazel.vercel.app',
];
const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/pacemaker-[a-z0-9-]+\.vercel\.app$/,
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];

function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  return ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Firebase-AppCheck');
}

module.exports = async function handler(req, res) {
  setCorsHeaders(req, res);

  // Preflight CORS (navegadores podem disparar isso mesmo em same-origin
  // dependendo de headers/config; responder sempre é seguro e barato).
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    res.status(405).json({ message: 'Método não permitido. Use POST.' });
    return;
  }

  // Credenciais exclusivamente do servidor. Sem fallback para nada vindo do
  // frontend — se as env vars não estiverem configuradas na Vercel, o
  // endpoint falha de forma explícita (500), nunca tenta usar outra fonte.
  const clientId = process.env.STRAVA_CLIENT_ID;
  const clientSecret = process.env.STRAVA_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    logEvent('error', 'strava/token', 'SERVER_CONFIG', { status: 500 });
    res.status(500).json({ message: 'Configuração do servidor incompleta.' });
    return;
  }

  // Auth: mesmo padrão do /api/gemini/generate (api/_auth.js) — Firebase
  // ID Token obrigatório (Google ou anônimo) + App Check com enforcement
  // gradual via APP_CHECK_ENFORCE. Em falha, o helper já escreveu a
  // resposta (401/503 com code) e o Strava nem é chamado — o que também
  // torna seguro o frontend repetir a chamada com ID Token renovado,
  // inclusive na troca inicial com code OAuth (uso único).
  const authResult = await authenticateRequest(req, res, '[strava/token]');
  if (!authResult.ok) return;

  // Vercel normalmente já entrega req.body parseado quando Content-Type é
  // application/json, mas tratamos o caso de vir como string por segurança.
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {
      body = null;
    }
  }
  if (!body || typeof body !== 'object') {
    res.status(400).json({ message: 'Corpo da requisição inválido. Envie JSON.' });
    return;
  }

  const { code, refresh_token } = body;
  const hasCode = typeof code === 'string' && code.trim().length > 0;
  const hasRefresh = typeof refresh_token === 'string' && refresh_token.trim().length > 0;

  if (!hasCode && !hasRefresh) {
    res.status(400).json({ message: 'Envie "code" (troca inicial) ou "refresh_token" (renovação).' });
    return;
  }
  if (hasCode && hasRefresh) {
    res.status(400).json({ message: 'Envie apenas um: "code" OU "refresh_token", não os dois.' });
    return;
  }

  const params = hasCode
    ? { client_id: clientId, client_secret: clientSecret, code, grant_type: 'authorization_code' }
    : { client_id: clientId, client_secret: clientSecret, refresh_token, grant_type: 'refresh_token' };

  const grantType = hasCode ? 'authorization_code' : 'refresh_token';
  let stravaRes;
  const upstreamStart = Date.now();
  try {
    stravaRes = await fetch(STRAVA_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  } catch (e) {
    logEvent('error', 'strava/token', 'UPSTREAM_UNAVAILABLE', { status: 502, latencyMs: Date.now() - upstreamStart, grantType });
    res.status(502).json({ message: 'Não foi possível contatar o Strava. Tente novamente.' });
    return;
  }

  let data;
  try {
    data = await stravaRes.json();
  } catch (e) {
    logEvent('error', 'strava/token', 'UPSTREAM_INVALID', { status: 502, upstreamStatus: stravaRes.status, latencyMs: Date.now() - upstreamStart, grantType });
    res.status(502).json({ message: 'Resposta inválida do Strava.' });
    return;
  }

  if (!stravaRes.ok || !data.access_token) {
    logEvent('warn', 'strava/token', 'UPSTREAM_ERROR', {
      status: stravaRes.status || 400, upstreamStatus: stravaRes.status,
      latencyMs: Date.now() - upstreamStart, grantType,
    });
    // Repassa status e mensagem do Strava (ex: código expirado, refresh token
    // revogado). A resposta do Strava aqui nunca contém client_secret.
    res.status(stravaRes.status || 400).json({
      message: data.message || 'Falha na autenticação com o Strava.',
      errors: data.errors || undefined,
    });
    return;
  }

  // Filtro explícito de saída: só os campos que o frontend atual já consome.
  // client_id e client_secret nunca são incluídos aqui, mesmo que por algum
  // motivo viessem ecoados na resposta do Strava (não vêm, mas a filtragem
  // explícita é a garantia real, não uma suposição sobre o comportamento deles).
  const safeResponse = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at,
    expires_in: data.expires_in,
    token_type: data.token_type,
  };
  if (data.athlete) safeResponse.athlete = data.athlete;

  logEvent('info', 'strava/token', 'OK', { status: 200, upstreamStatus: stravaRes.status, latencyMs: Date.now() - upstreamStart, grantType });
  res.status(200).json(safeResponse);
};
