'use strict';
// Testes do backend Food /api/food/analyze.js — node puro, sem
// dependências. Cobrem: auth, validação da imagem (mime, base64,
// tamanho, magic bytes), prompt/JSON estruturado ao Gemini, validação
// da análise (válida, malformada, valores absurdos, sem comida) e a
// cota diária compartilhada com o Coach (usage/{uid}).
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

const handler = require('../api/food/analyze.js');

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


// JPEG mínimo válido pela assinatura (FF D8 FF + payload + FF D9).
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]).toString('base64');
const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString('base64');

const VALID_ANALYSIS_JSON = JSON.stringify({
  items: [
    { name: 'Peito de frango grelhado', grams: 100, kcal: 165, protein: 31, carbs: 0, fat: 3.6 },
    { name: 'Batata doce cozida', grams: 80.4, kcal: 70, protein: 1.3, carbs: 16, fat: 0.1 },
    { name: 'Brócolis', grams: 50, kcal: 17, protein: 1.4, carbs: 3.5, fat: 0.2 },
  ],
  confidence: 0.9,
  assumptions: ['Frango sem óleo aparente', 'Vegetais no vapor'],
});

// ── Stub do fetch + "Firestore" em memória ───────────────────────────────
function createStubFetch(geminiReply) {
  // usageDocs: uid -> { day, count }
  const usageDocs = new Map();
  const calls = { gemini: 0, firestore: 0, geminiBody: null };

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
      calls.geminiBody = JSON.parse(options.body);
      const reply = geminiReply !== undefined ? geminiReply : VALID_ANALYSIS_JSON;
      return jsonResponse(200, {
        candidates: [{ content: { parts: [{ text: reply }] } }],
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

function makeReq({ uid = 'user-1', body = { image: { mimeType: 'image/jpeg', data: JPEG_B64 }, mealType: 'almoco' }, appCheck = undefined, origin = undefined } = {}) {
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
test('sem Authorization → 401, sem chamar o Gemini', async () => {
  const { stubFetch, calls } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const res = makeRes();
  await handler({ method: 'POST', headers: {}, body: {} }, res);
  assert.equal(res.statusCode, 401);
  assert.equal(calls.gemini, 0);
});

test('foto válida → 200 com análise validada, total somado no servidor e cota gravada', async () => {
  const { stubFetch, usageDocs, calls } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'food-1' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.model, 'gemini-2.5-flash');
  assert.equal(res.body.analysis.items.length, 3);
  assert.equal(res.body.analysis.items[1].grams, 80); // arredondado
  assert.deepEqual(res.body.analysis.total, {
    grams: 230, kcal: 252, protein: 33.7, carbs: 19.5, fat: 3.9,
  });
  assert.equal(res.body.analysis.confidence, 0.9);
  assert.equal(res.body.analysis.assumptions.length, 2);
  // A foto não volta na resposta.
  assert.ok(!JSON.stringify(res.body).includes(JPEG_B64));
  // O Gemini recebeu inlineData + JSON estruturado, sem escolher modelo.
  const parts = calls.geminiBody.contents[0].parts;
  assert.equal(parts[1].inlineData.mimeType, 'image/jpeg');
  assert.equal(parts[1].inlineData.data, JPEG_B64);
  assert.match(parts[0].text, /JSON/);
  assert.match(parts[0].text, /almoco/);
  assert.equal(calls.geminiBody.generationConfig.responseMimeType, 'application/json');
  assert.ok(calls.geminiBody.generationConfig.responseSchema);
  // Cota compartilhada gravada no usage/{uid}.
  assert.deepEqual(usageDocs.get('food-1'), { day: brtToday(), count: 1 });
});

test('imagem inválida → 400 INVALID_IMAGE, sem Gemini e sem cota', async () => {
  const { stubFetch, usageDocs, calls } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const bodies = [
    {}, // sem image
    { image: { mimeType: 'image/gif', data: JPEG_B64 } }, // mime fora da allowlist
    { image: { mimeType: 'image/heic', data: JPEG_B64 } }, // HEIC: cliente converte
    { image: { mimeType: 'image/jpeg', data: 'não-é-base64!!' } },
    { image: { mimeType: 'image/jpeg', data: PNG_B64 } }, // magic bytes divergem
    { image: { mimeType: 'image/png', data: `data:image/jpeg;base64,${JPEG_B64}` } },
    { image: { mimeType: 'image/jpeg', data: '' } },
    { image: { mimeType: 'image/jpeg', data: JPEG_B64 }, mealType: 'brunch' },
  ];
  for (const body of bodies) {
    const res = makeRes();
    await handler(makeReq({ uid: 'food-2', body }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal(calls.gemini, 0);
  assert.equal(usageDocs.has('food-2'), false);
});

test('foto acima do teto de bytes → 400 antes de decodificar/chamar', async () => {
  const { stubFetch, calls } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  const big = Buffer.alloc(handler.MAX_IMAGE_BYTES + 3, 0xff);
  big[0] = 0xff; big[1] = 0xd8; big[2] = 0xff;
  const res = makeRes();
  await handler(makeReq({
    uid: 'food-3',
    body: { image: { mimeType: 'image/jpeg', data: big.toString('base64') } },
  }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'INVALID_IMAGE');
  assert.equal(calls.gemini, 0);
});

test('data URL coerente é aceita e normalizada', () => {
  const out = handler.validateImage({
    mimeType: 'image/png',
    data: `data:image/png;base64,${PNG_B64}`,
  });
  assert.equal(out.error, undefined);
  assert.equal(out.data, PNG_B64);
});

test('resposta malformada do modelo → 502 UPSTREAM_INVALID, sem consumir cota', async () => {
  for (const reply of ['isso não é json', '{"items":"frango"}', '[1,2,3]', '']) {
    const { stubFetch, usageDocs } = createStubFetch(reply);
    global.fetch = stubFetch;
    setupEnv();
    const res = makeRes();
    await handler(makeReq({ uid: 'food-4' }), res);
    assert.equal(res.statusCode, 502, reply);
    assert.equal(res.body.code, 'UPSTREAM_INVALID');
    assert.equal(usageDocs.has('food-4'), false);
  }
});

test('valores absurdos → 502 (rejeita a análise, não clampa)', async () => {
  const absurd = [
    { items: [{ name: 'Pizza', grams: 5000, kcal: 900, protein: 30, carbs: 100, fat: 40 }], confidence: 0.9, assumptions: [] },
    { items: [{ name: 'Pizza', grams: 200, kcal: 99999, protein: 30, carbs: 100, fat: 40 }], confidence: 0.9, assumptions: [] },
    { items: [{ name: 'Pizza', grams: 200, kcal: 500, protein: -5, carbs: 100, fat: 40 }], confidence: 0.9, assumptions: [] },
    { items: [{ name: 'Pizza', grams: 200, kcal: 500, protein: 30, carbs: 100, fat: 40 }], confidence: 1.7, assumptions: [] },
    { items: Array.from({ length: 21 }, () => ({ name: 'Item', grams: 10, kcal: 10, protein: 1, carbs: 1, fat: 1 })), confidence: 0.9, assumptions: [] },
    { items: [{ name: 'x'.repeat(200), grams: 10, kcal: 10, protein: 1, carbs: 1, fat: 1 }], confidence: 0.9, assumptions: [] },
  ];
  for (const obj of absurd) {
    const { stubFetch, usageDocs } = createStubFetch(JSON.stringify(obj));
    global.fetch = stubFetch;
    setupEnv();
    const res = makeRes();
    await handler(makeReq({ uid: 'food-5' }), res);
    assert.equal(res.statusCode, 502, JSON.stringify(obj).slice(0, 80));
    assert.equal(usageDocs.has('food-5'), false);
  }
});

test('sem comida identificável → 422 FOOD_NOT_DETECTED, sem consumir cota', async () => {
  const { stubFetch, usageDocs } = createStubFetch(JSON.stringify({
    items: [], confidence: 0.1, assumptions: ['Nenhum alimento visível'],
  }));
  global.fetch = stubFetch;
  setupEnv();
  const res = makeRes();
  await handler(makeReq({ uid: 'food-6' }), res);
  assert.equal(res.statusCode, 422);
  assert.equal(res.body.code, 'FOOD_NOT_DETECTED');
  assert.equal(usageDocs.has('food-6'), false);
});

test('teto diário atingido (cota compartilhada) → 429 sem chamar o Gemini', async () => {
  const { stubFetch, usageDocs, calls } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.GEMINI_USER_DAILY_LIMIT = '2';
  usageDocs.set('food-7', { day: brtToday(), count: 2 });
  const res = makeRes();
  await handler(makeReq({ uid: 'food-7' }), res);
  assert.equal(res.statusCode, 429);
  assert.equal(calls.gemini, 0);
});

test('parseAnalysis: total do modelo é ignorado, premissas aparadas', () => {
  const out = handler.parseAnalysis(JSON.stringify({
    items: [{ name: ' Ovo cozido ', grams: 50, kcal: 78, protein: 6.3, carbs: 0.6, fat: 5.3 }],
    total: { kcal: 9999 },
    confidence: 0.876,
    assumptions: ['  Sem sal aparente  '],
  }));
  assert.equal(out.analysis.items[0].name, 'Ovo cozido');
  assert.equal(out.analysis.total.kcal, 78);
  assert.equal(out.analysis.confidence, 0.88);
  assert.deepEqual(out.analysis.assumptions, ['Sem sal aparente']);
});

test('App Check enforcement ligado: sem token → 401; com token válido → 200', async () => {
  const { stubFetch } = createStubFetch();
  global.fetch = stubFetch;
  setupEnv();
  process.env.APP_CHECK_ENFORCE = 'true';
  const sem = makeRes();
  await handler(makeReq({ uid: 'food-8' }), sem);
  assert.equal(sem.statusCode, 401);
  const com = makeRes();
  await handler(makeReq({ uid: 'food-8', appCheck: makeAppCheckToken() }), com);
  assert.equal(com.statusCode, 200);
  delete process.env.APP_CHECK_ENFORCE;
});
