'use strict';
// Testes do /api/strava/token.js — node puro, sem dependências.
// Cobrem: CORS allowlist (produção/preview/localhost permitidos, origem
// estranha sem header), OPTIONS → 204, validação do corpo e filtro de
// saída da troca de token (client_secret nunca aparece na resposta).
//
// O `fetch` global é stubado: a chamada ao Strava devolve uma resposta
// canned (incluindo um client_secret ecoado de propósito, para provar
// que o filtro de saída o remove). Credenciais de teste são fictícias.
const test = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../api/strava/token.js');

const STRAVA_TOKEN_URL = 'https://www.strava.com/oauth/token';

function stubStravaFetch(captured = {}) {
  return async (url, options = {}) => {
    assert.equal(String(url), STRAVA_TOKEN_URL, 'só a URL do Strava pode ser chamada');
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

function makeReq({ method = 'POST', origin = undefined, body = { code: 'codigo-de-teste' } } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  return { method, headers, body };
}

function setupEnv() {
  process.env.STRAVA_CLIENT_ID = 'client-id-de-teste';
  process.env.STRAVA_CLIENT_SECRET = 'client-secret-de-teste';
}

test('CORS: produção, preview e localhost permitidos; origem estranha sem header', async () => {
  global.fetch = stubStravaFetch();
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
  // Allow-Headers continua só Content-Type (único header do frontend).
  assert.equal(evil.headers['access-control-allow-headers'], 'Content-Type');
  assert.equal(evil.headers['access-control-allow-methods'], 'POST, OPTIONS');
});

test('OPTIONS → 204 com headers CORS da allowlist', async () => {
  global.fetch = stubStravaFetch();
  setupEnv();
  const res = makeRes();
  await handler(makeReq({
    method: 'OPTIONS',
    origin: 'https://pacemaker-hazel.vercel.app',
    body: undefined,
  }), res);
  assert.equal(res.statusCode, 204);
  assert.equal(res.ended, true);
  assert.equal(res.headers['access-control-allow-origin'], 'https://pacemaker-hazel.vercel.app');

  const evil = makeRes();
  await handler(makeReq({
    method: 'OPTIONS',
    origin: 'https://evil.example.com',
    body: undefined,
  }), evil);
  assert.equal(evil.statusCode, 204);
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
});

test('POST sem code/refresh_token → 400', async () => {
  global.fetch = stubStravaFetch();
  setupEnv();
  for (const body of [{}, { code: '   ' }, { refresh_token: '' }]) {
    const res = makeRes();
    await handler(makeReq({ body }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
});

test('troca com sucesso filtra a resposta (sem client_secret/client_id)', async () => {
  const captured = {};
  global.fetch = stubStravaFetch(captured);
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
