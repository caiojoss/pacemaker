'use strict';
// Testes do /api/strava/token.js — node puro, sem dependências.
// Cobrem: auth (ID Token ausente/inválido/válido), App Check (enforcement
// ligado/desligado), CORS allowlist (produção/preview/localhost permitidos,
// origem estranha sem header), OPTIONS → 204, validação do corpo e filtro
// de saída da troca de token (client_secret nunca aparece na resposta).
//
// O `fetch` global é stubado e roteia por URL, no mesmo estilo de
// generate.test.js:
//   - Secure Token certs  → chave pública de teste (PEM)
//   - App Check JWKS      → JWK de teste
//   - Strava token        → resposta canned (incluindo um client_secret
//     ecoado de propósito, para provar que o filtro de saída o remove)
// Os tokens de teste são JWT RS256 assinados com uma chave RSA gerada
// aqui mesmo (nunca uma chave real). Credenciais de teste são fictícias.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const handler = require('../api/strava/token.js');

const PROJECT_ID = 'pacemaker-85909';
const PROJECT_NUMBER = '724345484064';
const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const JWKS_URL = 'https://firebaseappcheck.googleapis.com/v1/jwks';
const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';

// ── Chave RSA de teste (gerada por execução, nunca commitada) ────────────
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const publicJwk = crypto.createPublicKey(publicKey).export({ format: 'jwk' });

function b64url(input) {
  return Buffer.from(input).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function signJwt(header, payload) {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

function makeIdToken(uid, overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'test-kid' },
    {
      aud: PROJECT_ID,
      iss: `https://securetoken.google.com/${PROJECT_ID}`,
      exp: now + 3600,
      iat: now,
      sub: uid,
      ...overrides,
    }
  );
}

function makeAppCheckToken(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(
    { alg: 'RS256', typ: 'JWT', kid: 'ac-kid' },
    {
      iss: `https://firebaseappcheck.googleapis.com/${PROJECT_NUMBER}`,
      aud: [`projects/${PROJECT_NUMBER}`],
      exp: now + 3600,
      iat: now,
      sub: `1:${PROJECT_NUMBER}:web:5935a46bef4e8a3754dd45`,
      ...overrides,
    }
  );
}

// ── Stub do fetch: certs + JWKS + Strava ────────────────────────────────
function stubFetch(captured = {}) {
  captured.stravaCalls = 0;
  return async (url, options = {}) => {
    const u = String(url);
    if (u === CERTS_URL) {
      return {
        ok: true, status: 200,
        headers: { get: () => 'public, max-age=3600' },
        json: async () => ({ 'test-kid': publicKey }),
      };
    }
    if (u === JWKS_URL) {
      return {
        ok: true, status: 200,
        headers: { get: () => 'public, max-age=3600' },
        json: async () => ({
          keys: [{ ...publicJwk, kid: 'ac-kid', use: 'sig', alg: 'RS256' }],
        }),
      };
    }
    assert.equal(u, STRAVA_TOKEN_URL, 'só certs/JWKS/Strava podem ser chamados');
    captured.stravaCalls += 1;
    captured.body = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => ({
        access_token: 'access-de-teste',
        refresh_token: 'refresh-de-teste',
        expires_at: 1893456000,
        expires_in: 21600,
        token_type: 'Bearer',
        athlete: { id: 123, firstname: 'Teste' },
        // Ecoado de propósito: o filtro de saída tem que remover.
        client_id: 'client-id-de-teste',
        client_secret: 'client-secret-de-teste',
      }),
    };
  };
}

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    json(obj) { this.body = obj; return this; },
    end() { this.ended = true; return this; },
  };
}

// Por padrão a requisição vai autenticada (ID Token válido), como o
// frontend faz; uid: null monta a requisição sem Authorization.
function makeReq({ method = 'POST', origin = undefined, body = { code: 'codigo-de-teste' }, uid = 'user-1', appCheck = undefined } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  if (uid) headers.authorization = `Bearer ${makeIdToken(uid)}`;
  if (appCheck !== undefined) headers['x-firebase-appcheck'] = appCheck;
  return { method, headers, body };
}

function setupEnv() {
  process.env.STRAVA_CLIENT_ID = 'client-id-de-teste';
  process.env.STRAVA_CLIENT_SECRET = 'client-secret-de-teste';
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
  process.env.FIREBASE_PROJECT_NUMBER = PROJECT_NUMBER;
  delete process.env.APP_CHECK_ENFORCE;
}

// ── Auth ─────────────────────────────────────────────────────────────────
test('sem Authorization → 401 NO_TOKEN e o Strava não é chamado', async () => {
  const captured = {};
  global.fetch = stubFetch(captured);
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: null }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'NO_TOKEN');
  assert.equal(captured.stravaCalls, 0);
});

test('token malformado → 401 INVALID_TOKEN e o Strava não é chamado', async () => {
  const captured = {};
  global.fetch = stubFetch(captured);
  setupEnv();
  const req = makeReq({ uid: null });
  req.headers.authorization = 'Bearer not-a-jwt';
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'INVALID_TOKEN');
  assert.equal(captured.stravaCalls, 0);
});

test('token expirado → 401 INVALID_TOKEN', async () => {
  global.fetch = stubFetch();
  setupEnv();
  const expired = makeIdToken('user-exp', { exp: Math.floor(Date.now() / 1000) - 60 });
  const req = makeReq({ uid: null });
  req.headers.authorization = `Bearer ${expired}`;
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'INVALID_TOKEN');
});

// ── App Check (mesma flag do proxy do Gemini) ────────────────────────────
test('App Check: enforcement desligado aceita chamada sem token', async () => {
  global.fetch = stubFetch();
  setupEnv();
  const res = makeRes();
  await handler(makeReq(), res);
  assert.equal(res.statusCode, 200);
});

test('App Check: enforcement ligado sem token → 401 APP_CHECK_REQUIRED', async () => {
  const captured = {};
  global.fetch = stubFetch(captured);
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const res = makeRes();
  await handler(makeReq(), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'APP_CHECK_REQUIRED');
  assert.equal(captured.stravaCalls, 0);
});

test('App Check: enforcement ligado com token inválido → 401 APP_CHECK_INVALID', async () => {
  global.fetch = stubFetch();
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const res = makeRes();
  await handler(makeReq({ appCheck: 'token-invalido' }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'APP_CHECK_INVALID');
});

test('App Check: enforcement ligado com token válido → 200', async () => {
  global.fetch = stubFetch();
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const res = makeRes();
  await handler(makeReq({ appCheck: makeAppCheckToken() }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.access_token, 'access-de-teste');
});

// ── CORS / OPTIONS / corpo / filtro de saída ─────────────────────────────
test('CORS: produção, preview e localhost permitidos; origem estranha sem header', async () => {
  global.fetch = stubFetch();
  setupEnv();
  for (const origin of [
    'https://pacemaker-hazel.vercel.app',
    'https://pacemaker-abc123-caiojoss-projects.vercel.app',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
  ]) {
    const res = makeRes();
    await handler(makeReq({ origin }), res);
    assert.equal(res.statusCode, 200, origin);
    assert.equal(res.headers['access-control-allow-origin'], origin, origin);
    assert.equal(res.headers['vary'], 'Origin', origin);
  }

  const evil = makeRes();
  await handler(makeReq({ origin: 'https://evil.example.com' }), evil);
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
  // Allow-Headers inclui os headers de auth que o frontend agora envia.
  assert.equal(evil.headers['access-control-allow-headers'],
    'Content-Type, Authorization, X-Firebase-AppCheck');
  assert.equal(evil.headers['access-control-allow-methods'], 'POST, OPTIONS');
});

test('OPTIONS → 204 com headers CORS da allowlist (preflight sem auth)', async () => {
  global.fetch = stubFetch();
  setupEnv();
  const res = makeRes();
  await handler(makeReq({
    method: 'OPTIONS',
    origin: 'https://pacemaker-hazel.vercel.app',
    body: undefined,
    uid: null,
  }), res);
  assert.equal(res.statusCode, 204);
  assert.equal(res.ended, true);
  assert.equal(res.headers['access-control-allow-origin'], 'https://pacemaker-hazel.vercel.app');

  const evil = makeRes();
  await handler(makeReq({
    method: 'OPTIONS',
    origin: 'https://evil.example.com',
    body: undefined,
    uid: null,
  }), evil);
  assert.equal(evil.statusCode, 204);
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
});

test('POST sem code/refresh_token → 400', async () => {
  global.fetch = stubFetch();
  setupEnv();
  for (const body of [{}, { code: '   ' }, { refresh_token: '' }]) {
    const res = makeRes();
    await handler(makeReq({ body }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
});

test('troca com sucesso filtra a resposta (sem client_secret/client_id)', async () => {
  const captured = {};
  global.fetch = stubFetch(captured);
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ origin: 'https://pacemaker-hazel.vercel.app' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.access_token, 'access-de-teste');
  assert.equal(res.body.refresh_token, 'refresh-de-teste');
  assert.equal(res.body.athlete.firstname, 'Teste');
  assert.equal(res.body.client_secret, undefined);
  assert.equal(res.body.client_id, undefined);
  assert.ok(!JSON.stringify(res.body).includes('client-secret-de-teste'));
  // O segredo vai só na chamada servidor→Strava, nunca na resposta.
  assert.equal(captured.body.grant_type, 'authorization_code');
  assert.equal(captured.body.client_secret, 'client-secret-de-teste');
});

test('refresh_token com auth válida → 200 com grant_type=refresh_token', async () => {
  const captured = {};
  global.fetch = stubFetch(captured);
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ body: { refresh_token: 'refresh-salvo' } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(captured.body.grant_type, 'refresh_token');
  assert.equal(captured.body.refresh_token, 'refresh-salvo');
});
