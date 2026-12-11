'use strict';
// Testes do proxy /api/gemini/generate.js — node puro, sem dependências.
// Cobrem: auth (token ausente/inválido/válido), App Check (enforcement
// ligado/desligado), validação do corpo, rate limit (persistente via
// Firestore REST stubado + em memória), CORS allowlist e trim da reply.
//
// Como o handler não tem injeção de dependência, o `fetch` global é
// substituído por um stub que roteia por URL:
//   - Secure Token certs  → chave pública de teste (PEM)
//   - App Check JWKS      → JWK de teste
//   - Firestore REST      → "banco" em memória (docs usage/{uid})
//   - Gemini API          → resposta canned
// Os tokens de teste são JWT RS256 assinados com uma chave RSA gerada
// aqui mesmo (nunca uma chave real).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const handler = require('../api/gemini/generate.js');

const PROJECT_ID = 'pacemaker-85909';
const PROJECT_NUMBER = '724345484064';
const CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const JWKS_URL = 'https://firebaseappcheck.googleapis.com/v1/jwks';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const GEMINI_URL_PREFIX = 'https://generativelanguage.googleapis.com/v1beta/models/';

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

// ── Stub do fetch + "Firestore" em memória ───────────────────────────────
function createStubFetch() {
  // usageDocs: uid -> { day, count }
  const usageDocs = new Map();
  const calls = { gemini: 0, firestore: 0 };

  function jsonResponse(status, obj) {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => 'public, max-age=3600' },
      json: async () => obj,
    };
  }

  async function stubFetch(url, options = {}) {
    const u = String(url);
    if (u === CERTS_URL) {
      return jsonResponse(200, { 'test-kid': publicKey });
    }
    if (u === JWKS_URL) {
      return jsonResponse(200, {
        keys: [{ ...publicJwk, kid: 'ac-kid', use: 'sig', alg: 'RS256' }],
      });
    }
    if (u.startsWith(FIRESTORE_BASE)) {
      calls.firestore += 1;
      const method = (options.method || 'GET').toUpperCase();
      const path = u.slice(FIRESTORE_BASE.length);
      if (method === 'GET') {
        const m = /^\/usage\/([^/?]+)$/.exec(path);
        const doc = m ? usageDocs.get(decodeURIComponent(m[1])) : undefined;
        if (!doc) return jsonResponse(404, { error: { code: 404, message: 'not found' } });
        return jsonResponse(200, {
          name: `projects/${PROJECT_ID}/databases/(default)/documents/usage/${m[1]}`,
          fields: {
            day: { stringValue: doc.day },
            count: { integerValue: String(doc.count) },
          },
          updateTime: new Date().toISOString(),
        });
      }
      if (method === 'POST') {
        // POST /usage?documentId=<uid> — cria o doc
        const q = new URL(u).searchParams;
        const uid = q.get('documentId');
        if (usageDocs.has(uid)) return jsonResponse(409, { error: { code: 409, message: 'exists' } });
        const body = JSON.parse(options.body);
        usageDocs.set(uid, {
          day: body.fields.day.stringValue,
          count: Number(body.fields.count.integerValue),
        });
        return jsonResponse(200, { name: `usage/${uid}` });
      }
      if (method === 'PATCH') {
        const m = /^\/usage\/([^/?]+)/.exec(path);
        const uid = m ? decodeURIComponent(m[1]) : '';
        if (!usageDocs.has(uid)) return jsonResponse(404, { error: { code: 404, message: 'not found' } });
        const body = JSON.parse(options.body);
        usageDocs.set(uid, {
          day: body.fields.day.stringValue,
          count: Number(body.fields.count.integerValue),
        });
        return jsonResponse(200, { name: `usage/${uid}` });
      }
      return jsonResponse(400, { error: { code: 400, message: 'unsupported' } });
    }
    if (u.startsWith(GEMINI_URL_PREFIX)) {
      calls.gemini += 1;
      return jsonResponse(200, {
        candidates: [{ content: { parts: [{ text: '  Olá! Sou o Coach.  ' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      });
    }
    throw new Error(`stubFetch: URL não esperada: ${u}`);
  }

  return { stubFetch, usageDocs, calls };
}

// ── Mocks de req/res ─────────────────────────────────────────────────────
function makeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    ended: false,
    status(code) { this.statusCode = code; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    json(obj) { this.body = obj; return this; },
    end() { this.ended = true; return this; },
  };
  return res;
}

function makeReq({ uid = 'user-1', body = { userText: 'olá' }, appCheck = undefined, origin = undefined } = {}) {
  const headers = {};
  if (uid) headers.authorization = `Bearer ${makeIdToken(uid)}`;
  if (appCheck !== undefined) headers['x-firebase-appcheck'] = appCheck;
  if (origin) headers.origin = origin;
  return { method: 'POST', headers, body };
}

function setupEnv() {
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
  process.env.FIREBASE_PROJECT_NUMBER = PROJECT_NUMBER;
  delete process.env.APP_CHECK_ENFORCE;
  delete process.env.GEMINI_USER_DAILY_LIMIT;
  delete process.env.GEMINI_GLOBAL_DAILY_LIMIT;
}

// "Hoje" em America/Sao_Paulo (janela diária do rate limit), calculado
// aqui de forma independente da implementação do proxy.
function brtToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

// ── Testes ───────────────────────────────────────────────────────────────
test('sem Authorization → 401 NO_TOKEN', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const req = { method: 'POST', headers: {}, body: { userText: 'oi' } };
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'NO_TOKEN');
});

test('token malformado → 401 INVALID_TOKEN', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const req = makeReq({ uid: null });
  req.headers.authorization = 'Bearer not-a-jwt';
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'INVALID_TOKEN');
});

test('token com assinatura inválida → 401 INVALID_TOKEN', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const good = makeIdToken('user-2');
  const tampered = good.slice(0, -4) + 'AAAA';
  const req = makeReq({ uid: null });
  req.headers.authorization = `Bearer ${tampered}`;
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'INVALID_TOKEN');
});

test('token expirado → 401 INVALID_TOKEN', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const expired = makeIdToken('user-3', { exp: Math.floor(Date.now() / 1000) - 60 });
  const req = makeReq({ uid: null });
  req.headers.authorization = `Bearer ${expired}`;
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'INVALID_TOKEN');
});

test('token válido + corpo válido → 200 com reply aparada (trim)', async () => {
  const { stubFetch, usageDocs } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'user-4' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reply, 'Olá! Sou o Coach.');
  assert.equal(res.body.model, 'gemini-2.5-flash');
  // A cota persistente foi gravada no "Firestore" stubado.
  assert.deepEqual(usageDocs.get('user-4'), {
    day: brtToday(),
    count: 1,
  });
});

test('corpo inválido → 400 (sem userText; modelo fora da allowlist; temperatura)', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  for (const body of [
    {},
    { userText: '   ' },
    { userText: 'oi', model: 'gemini-2.5-pro' },
    { userText: 'oi', temperature: 2 },
  ]) {
    const res = makeRes();
    await handler(makeReq({ uid: 'user-5', body }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
});

test('sem GEMINI_API_KEY → 500 SERVER_CONFIG', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  delete process.env.GEMINI_API_KEY;
  const res = makeRes();
  await handler(makeReq({ uid: 'user-6' }), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, 'SERVER_CONFIG');
});

test('rate limit por usuário (2/dia) → 429 na 3ª chamada', async () => {
  const { stubFetch, usageDocs } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.GEMINI_USER_DAILY_LIMIT = '2';
  const uid = 'rate-user';
  for (let i = 0; i < 2; i++) {
    const res = makeRes();
    await handler(makeReq({ uid }), res);
    assert.equal(res.statusCode, 200, `chamada ${i + 1} deveria passar`);
  }
  assert.equal(usageDocs.get(uid).count, 2);
  const res = makeRes();
  await handler(makeReq({ uid }), res);
  assert.equal(res.statusCode, 429);
});

test('todayKey usa America/Sao_Paulo (virada de dia UTC vs BRT)', () => {
  // 01:30 UTC = 22:30 BRT do dia anterior — em UTC já é dia 12, em BRT
  // ainda é dia 11. Era aqui que a janela antiga virava às 21h.
  assert.equal(handler.todayKey(new Date('2026-12-12T01:30:00Z')), '2026-12-11');
  // 02:59 UTC = 23:59 BRT; 03:00 UTC = meia-noite BRT (dia vira).
  assert.equal(handler.todayKey(new Date('2026-12-11T02:59:00Z')), '2026-12-10');
  assert.equal(handler.todayKey(new Date('2026-12-11T03:00:00Z')), '2026-12-11');
  // Meio-dia UTC = 09:00 BRT do mesmo dia.
  assert.equal(handler.todayKey(new Date('2026-12-11T12:00:00Z')), '2026-12-11');
});

test('usage com dia futuro → 429 sem chamar o Gemini (bypass neutralizado)', async () => {
  const { stubFetch, usageDocs, calls } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const uid = 'future-user';
  // Doc adulterado: dia futuro gravado direto no Firestore. Antes o
  // proxy tratava como uso zero e o contador persistente morria.
  usageDocs.set(uid, { day: '2099-01-01', count: 1 });
  const res = makeRes();
  await handler(makeReq({ uid }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(calls.gemini, 0);
});

test('rollover legítimo: doc de dia passado no limite reseta e passa', async () => {
  const { stubFetch, usageDocs } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const uid = 'rollover-user';
  // Dia passado (inclui docs antigos gravados com janela UTC) com count
  // acima do limite: não limita hoje e o bump reseta para 1.
  usageDocs.set(uid, { day: '2020-01-01', count: 999 });
  const res = makeRes();
  await handler(makeReq({ uid }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(usageDocs.get(uid), { day: brtToday(), count: 1 });
});

test('App Check: enforcement desligado aceita chamada sem token', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  delete process.env.APP_CHECK_ENFORCE;
  const res = makeRes();
  await handler(makeReq({ uid: 'user-7' }), res);
  assert.equal(res.statusCode, 200);
});

test('App Check: enforcement ligado sem token → 401 APP_CHECK_REQUIRED', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const res = makeRes();
  await handler(makeReq({ uid: 'user-8' }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'APP_CHECK_REQUIRED');
});

test('App Check: enforcement ligado com token inválido → 401 APP_CHECK_INVALID', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const res = makeRes();
  await handler(makeReq({ uid: 'user-9', appCheck: 'token-invalido' }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'APP_CHECK_INVALID');
});

test('App Check: enforcement ligado com token válido → 200', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const res = makeRes();
  await handler(makeReq({ uid: 'user-10', appCheck: makeAppCheckToken() }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reply, 'Olá! Sou o Coach.');
});

test('App Check: token com iss errado → 401 APP_CHECK_INVALID', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const bad = makeAppCheckToken({ iss: 'https://firebaseappcheck.googleapis.com/999999999999' });
  const res = makeRes();
  await handler(makeReq({ uid: 'user-11', appCheck: bad }), res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.body.code, 'APP_CHECK_INVALID');
});

test('CORS: origem de produção e preview permitidas; origem estranha bloqueada', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const prod = makeRes();
  await handler(makeReq({ uid: 'user-12', origin: 'https://pacemaker-hazel.vercel.app' }), prod);
  assert.equal(prod.headers['access-control-allow-origin'], 'https://pacemaker-hazel.vercel.app');

  const preview = makeRes();
  await handler(makeReq({ uid: 'user-12', origin: 'https://pacemaker-abc123-caiojoss-projects.vercel.app' }), preview);
  assert.equal(preview.headers['access-control-allow-origin'], 'https://pacemaker-abc123-caiojoss-projects.vercel.app');

  const evil = makeRes();
  await handler(makeReq({ uid: 'user-12', origin: 'https://evil.example.com' }), evil);
  assert.equal(evil.headers['access-control-allow-origin'], undefined);
});

test('OPTIONS → 204 com headers CORS da allowlist', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const req = { method: 'OPTIONS', headers: { origin: 'https://pacemaker-hazel.vercel.app' }, body: undefined };
  const res = makeRes();
  await handler(req, res);
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], 'https://pacemaker-hazel.vercel.app');
  assert.ok((res.headers['access-control-allow-headers'] || '').includes('X-Firebase-AppCheck'));
});

// ── Safety settings / SAFETY_BLOCKED ─────────────────────────────────────
// Envolve o stub padrão só para a chamada ao Gemini: captura o corpo
// enviado e devolve a resposta canned informada. O resto (certs, JWKS,
// Firestore) continua no harness original.
function withGemini(stubFetch, geminiResponse, captured = {}) {
  return async (url, options = {}) => {
    if (String(url).startsWith(GEMINI_URL_PREFIX)) {
      captured.body = JSON.parse(options.body);
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'public, max-age=3600' },
        json: async () => geminiResponse,
      };
    }
    return stubFetch(url, options);
  };
}

test('safetySettings enviados sem BLOCK_NONE, thresholds por categoria', async () => {
  const { stubFetch } = createStubFetch();
  const captured = {};
  global.fetch = withGemini(stubFetch, {
    candidates: [{ content: { parts: [{ text: 'Bora treinar!' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  }, captured);
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'safety-user-1' }), res);
  assert.equal(res.statusCode, 200);
  const settings = captured.body.safetySettings;
  assert.ok(Array.isArray(settings), 'safetySettings deve ir no corpo');
  assert.ok(settings.every((s) => s.threshold !== 'BLOCK_NONE'),
    'nenhuma categoria pode ficar em BLOCK_NONE');
  assert.deepEqual(Object.fromEntries(settings.map((s) => [s.category, s.threshold])), {
    HARM_CATEGORY_HARASSMENT: 'BLOCK_ONLY_HIGH',
    HARM_CATEGORY_HATE_SPEECH: 'BLOCK_MEDIUM_AND_ABOVE',
    HARM_CATEGORY_SEXUALLY_EXPLICIT: 'BLOCK_MEDIUM_AND_ABOVE',
    HARM_CATEGORY_DANGEROUS_CONTENT: 'BLOCK_ONLY_HIGH',
  });
});

test('prompt bloqueado (promptFeedback) → 422 SAFETY_BLOCKED sem consumir cota', async () => {
  const { stubFetch, usageDocs } = createStubFetch();
  global.fetch = withGemini(stubFetch, {
    promptFeedback: { blockReason: 'SAFETY' },
  });
  setupEnv();
  const uid = 'safety-user-2';
  const res = makeRes();
  await handler(makeReq({ uid }), res);
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'SAFETY_BLOCKED');
  // Cota persistente não consumida: nenhum doc de usage criado/incrementado.
  assert.equal(usageDocs.get(uid), undefined);
});

test('finishReason SAFETY com texto parcial → 422 e parcial não é entregue', async () => {
  const { stubFetch, usageDocs } = createStubFetch();
  global.fetch = withGemini(stubFetch, {
    candidates: [{
      content: { parts: [{ text: 'texto parcial barrado' }] },
      finishReason: 'SAFETY',
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
  setupEnv();
  const uid = 'safety-user-3';
  const res = makeRes();
  await handler(makeReq({ uid }), res);
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'SAFETY_BLOCKED');
  assert.equal(res.body.reply, undefined);
  assert.ok(!JSON.stringify(res.body).includes('texto parcial barrado'));
  assert.equal(usageDocs.get(uid), undefined);
});

// ── Trim + teto da reply (capReply) ─────────────────────────────────────
// maxOutputTokens limita tokens, não chars. Teto normal 8.000; bloco
// <plano> completo fechando dentro do teto estendido (16.000) nunca é
// amputado; bloco gigante além do estendido nunca é entregue cortado.
const { capReply, MAX_REPLY_CHARS, MAX_REPLY_CHARS_WITH_PLAN } = handler;
const MARKER = '\n\n[…resposta truncada]';
const PLAN_JSON = JSON.stringify({
  semana: '2026-12-14',
  dias: [{ data: '2026-12-14', tipo: 'z2', km: 6, forca: false }],
});
const PLAN_BLOCK = `<plano>${PLAN_JSON}</plano>`;

test('capReply: trim e reply curta intacta; só espaços → vazio', () => {
  assert.equal(MAX_REPLY_CHARS, 8000);
  assert.equal(MAX_REPLY_CHARS_WITH_PLAN, 16000);
  assert.equal(capReply('  Olá, Coach! \n'), 'Olá, Coach!');
  assert.equal(capReply('   \n\t '), '');
  assert.equal(capReply(''), '');
  assert.equal(capReply(undefined), '');
  // Exatamente no teto: intacta, sem marcador.
  const exact = 'a'.repeat(MAX_REPLY_CHARS);
  assert.equal(capReply(exact), exact);
});

test('capReply: sem <plano>, trunca no teto com marcador visível', () => {
  const out = capReply(`  ${'a'.repeat(MAX_REPLY_CHARS + 5000)}  `);
  assert.ok(out.length <= MAX_REPLY_CHARS, `len ${out.length} acima do teto`);
  assert.ok(out.startsWith('a'), 'trim do início mantido');
  assert.ok(out.endsWith(MARKER), 'corte sinalizado, não disfarçado');
});

test('capReply: <plano> fechado dentro do teto estendido → não trunca', () => {
  // Explicação longa (> teto normal) + plano + fecho, tudo dentro do
  // estendido: a reply inteira volta intacta, plano válido preservado.
  const reply = `${'explicação '.repeat(800)}\n${PLAN_BLOCK}\nBons treinos!`;
  assert.ok(reply.length > MAX_REPLY_CHARS && reply.length <= MAX_REPLY_CHARS_WITH_PLAN);
  assert.equal(capReply(reply), reply);
});

test('capReply: total além do estendido corta após o bloco, plano completo', () => {
  const reply = `${'a'.repeat(9000)}\n${PLAN_BLOCK}\n${'prosa pós-plano '.repeat(1000)}`;
  assert.ok(reply.length > MAX_REPLY_CHARS_WITH_PLAN);
  const out = capReply(reply);
  assert.ok(out.includes(PLAN_BLOCK), 'bloco <plano> completo preservado');
  assert.ok(!out.includes('prosa pós-plano'), 'excedente após o bloco é cortado');
  assert.ok(out.endsWith(MARKER));
  // O JSON do plano continua parseável (é o que o front extrai).
  const m = out.match(/<plano>([\s\S]*?)<\/plano>/i);
  assert.deepEqual(JSON.parse(m[1]), JSON.parse(PLAN_JSON));
});

test('capReply: <plano> sem fechamento dentro do estendido → não trunca', () => {
  // extractCoachPlan lê bloco sem fechamento até o fim; preservar aqui
  // mantém esse caminho funcionando para plano válido.
  const reply = `${'a'.repeat(9000)}\n<plano>${PLAN_JSON}`;
  assert.ok(reply.length <= MAX_REPLY_CHARS_WITH_PLAN);
  assert.equal(capReply(reply), reply);
});

test('capReply: bloco gigante além do estendido nunca sai cortado no meio', () => {
  const hugeBlock = `<plano>${'x'.repeat(MAX_REPLY_CHARS_WITH_PLAN + 1000)}</plano>`;
  // Com texto antes: fica só o texto (truncado no teto normal) + marcador.
  const out = capReply(`Segue o plano:\n${hugeBlock}`);
  assert.ok(!out.includes('<plano>'), 'nenhum bloco parcial é entregue');
  assert.ok(out.startsWith('Segue o plano:'));
  assert.ok(out.endsWith(MARKER));
  assert.ok(out.length <= MAX_REPLY_CHARS);
  // Sem texto antes: vazio → handler responde 502 UPSTREAM_INVALID.
  assert.equal(capReply(hugeBlock), '');
  // Idem para bloco sem fechamento que estoura o estendido.
  const unclosed = capReply(`Texto.\n<plano>${'x'.repeat(MAX_REPLY_CHARS_WITH_PLAN + 1000)}`);
  assert.ok(!unclosed.includes('<plano>'));
  assert.ok(unclosed.endsWith(MARKER));
});

test('handler: reply gigante do Gemini sai aparada e dentro do teto', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = withGemini(stubFetch, {
    candidates: [{ content: { parts: [{ text: `  ${'a'.repeat(20000)}  ` }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'cap-user-1' }), res);
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.reply.length <= MAX_REPLY_CHARS);
  assert.ok(res.body.reply.endsWith(MARKER));
});

test('handler: plano válido após explicação longa não é amputado', async () => {
  const { stubFetch } = createStubFetch();
  const reply = `${'explicação '.repeat(800)}\n${PLAN_BLOCK}\nBons treinos!`;
  global.fetch = withGemini(stubFetch, {
    candidates: [{ content: { parts: [{ text: reply }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'cap-user-2' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.reply, reply);
});

test('handler: só bloco <plano> gigante → 502 UPSTREAM_INVALID sem cota', async () => {
  const { stubFetch, usageDocs } = createStubFetch();
  global.fetch = withGemini(stubFetch, {
    candidates: [{
      content: { parts: [{ text: `<plano>${'x'.repeat(MAX_REPLY_CHARS_WITH_PLAN + 1000)}</plano>` }] },
      finishReason: 'STOP',
    }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'cap-user-3' }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.code, 'UPSTREAM_INVALID');
  assert.equal(usageDocs.get('cap-user-3'), undefined);
});
