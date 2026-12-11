// /api/_auth.js
//
// Módulo compartilhado de autenticação dos endpoints serverless
// (/api/gemini/generate e /api/strava/token). O prefixo "_" faz a Vercel
// NÃO criar uma rota para este arquivo — ele só é incluído como
// dependência (require) das functions.
//
// Extraído do generate.js (onde a validação nasceu) para o endpoint do
// Strava exigir exatamente o mesmo padrão, sem duplicar código de
// segurança: Firebase ID Token obrigatório (Google ou anônimo) + App
// Check com enforcement gradual via APP_CHECK_ENFORCE.
//
// authenticateRequest(req, res, logTag) é o ponto de entrada dos
// handlers: valida Authorization + X-Firebase-AppCheck, escreve a
// resposta de erro (401/503 com `code` distinguível) quando algo falha
// e retorna { ok: false }; em sucesso retorna { ok: true, uid, idToken }.
// Códigos: NO_TOKEN, INVALID_TOKEN, AUTH_PROVIDER_UNAVAILABLE (503),
// APP_CHECK_REQUIRED, APP_CHECK_INVALID, APP_CHECK_UNAVAILABLE (503).

const crypto = require('crypto');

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

async function verifyIdToken(idToken, logTag) {
  const projectId = process.env.FIREBASE_PROJECT_ID || 'pacemaker-85909';
  const parts = typeof idToken === 'string' ? idToken.split('.') : [];
  if (parts.length !== 3) {
    console.error(`${logTag} INVALID_TOKEN: token não é um JWT com 3 partes.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch (e) {
    console.error(`${logTag} INVALID_TOKEN: token com header/payload inválidos.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (header.alg !== 'RS256' || !header.kid) {
    console.error(`${logTag} INVALID_TOKEN: alg/kid incompatíveis (esperado RS256).`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  let certs;
  try {
    certs = await fetchSecureTokenCerts(false);
  } catch (e) {
    console.error(`${logTag} AUTH_PROVIDER_UNAVAILABLE: falha de rede ao buscar certificados:`, e.message);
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
      console.error(`${logTag} AUTH_PROVIDER_UNAVAILABLE: falha de rede ao buscar certificados:`, e.message);
      return { ok: false, code: 'AUTH_PROVIDER_UNAVAILABLE' };
    }
  }
  if (!cert) {
    console.error(`${logTag} INVALID_TOKEN: certificado (kid) não encontrado.`);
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
    console.error(`${logTag} INVALID_TOKEN: assinatura inválida.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (!payload || payload.aud !== projectId) {
    console.error(`${logTag} INVALID_TOKEN: aud incompatível com o projeto.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    console.error(`${logTag} INVALID_TOKEN: iss incompatível com o projeto.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (!payload.exp || Number(payload.exp) * 1000 <= Date.now()) {
    console.error(`${logTag} INVALID_TOKEN: token expirado.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  if (!payload.sub) {
    console.error(`${logTag} INVALID_TOKEN: token sem sub.`);
    return { ok: false, code: 'INVALID_TOKEN' };
  }
  return { ok: true, uid: payload.sub };
}

// ── Validação do Firebase App Check Token (launch hardening) ─────────────
// O App Check token também é um JWT RS256, mas com emissor e JWKS próprios:
//   - JWKS: https://firebaseappcheck.googleapis.com/v1/jwks
//   - iss === https://firebaseappcheck.googleapis.com/<projectNumber>
//   - aud contém projects/<projectNumber>
//   - header: alg RS256, typ JWT, kid presente
//   - exp no futuro, sub presente (vira o appId)
// O <projectNumber> NÃO é o projectId: é o número do projeto (consta no
// appId público do Firebase web, ex.: 1:<projectNumber>:web:...).
// Verificação sem firebase-admin, no mesmo padrão do verifyIdToken acima.
// Retorna { ok: true, appId } ou { ok: false, code }:
//   - 'APP_CHECK_UNAVAILABLE': falha de rede ao buscar o JWKS (503).
//   - 'APP_CHECK_INVALID': assinatura/claims incompatíveis (401).
const APPCHECK_JWKS_URL = 'https://firebaseappcheck.googleapis.com/v1/jwks';
const FIREBASE_PROJECT_NUMBER = process.env.FIREBASE_PROJECT_NUMBER || '724345484064';
let _appCheckJwks = null; // { keys: Map(kid -> JWK), expiresAt }

async function fetchAppCheckJwks(forceRefresh) {
  const now = Date.now();
  if (!forceRefresh && _appCheckJwks && _appCheckJwks.expiresAt > now) return _appCheckJwks.keys;
  const r = await fetch(APPCHECK_JWKS_URL);
  if (!r.ok) throw new Error(`jwks HTTP ${r.status}`);
  const data = await r.json();
  const cacheControl = r.headers.get('cache-control') || '';
  const m = /max-age=(\d+)/.exec(cacheControl);
  // O Admin SDK cacheia o JWKS por até 6h; aqui o teto é 6h, o piso 5min.
  const maxAgeMs = m ? Math.min(Math.max(Number(m[1]), 300), 21600) * 1000 : 3600 * 1000;
  const keys = new Map();
  for (const k of (data.keys || [])) {
    if (k.kid && k.kty === 'RSA') keys.set(k.kid, k);
  }
  _appCheckJwks = { keys, expiresAt: now + maxAgeMs };
  return keys;
}

async function verifyAppCheckToken(token, logTag) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) {
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch (e) {
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  if (header.alg !== 'RS256' || header.typ !== 'JWT' || !header.kid) {
    console.error(`${logTag} APP_CHECK_INVALID: header alg/typ/kid incompatíveis.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  let keys;
  try {
    keys = await fetchAppCheckJwks(false);
  } catch (e) {
    console.error(`${logTag} APP_CHECK_UNAVAILABLE: falha de rede ao buscar JWKS:`, e.message);
    return { ok: false, code: 'APP_CHECK_UNAVAILABLE' };
  }
  let jwk = keys.get(header.kid);
  if (!jwk) {
    // Rotação de chaves: o kid pode ser novo — busca o JWKS de novo uma
    // única vez antes de rejeitar.
    try {
      keys = await fetchAppCheckJwks(true);
      jwk = keys.get(header.kid);
    } catch (e) {
      console.error(`${logTag} APP_CHECK_UNAVAILABLE: falha de rede ao buscar JWKS:`, e.message);
      return { ok: false, code: 'APP_CHECK_UNAVAILABLE' };
    }
  }
  if (!jwk) {
    console.error(`${logTag} APP_CHECK_INVALID: chave (kid) não encontrada no JWKS.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  let keyObject;
  try {
    keyObject = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  } catch (e) {
    console.error(`${logTag} APP_CHECK_INVALID: JWK inválida.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${parts[0]}.${parts[1]}`);
  let signatureValid = false;
  try {
    signatureValid = verifier.verify(keyObject, b64urlDecode(parts[2]));
  } catch (e) {
    signatureValid = false;
  }
  if (!signatureValid) {
    console.error(`${logTag} APP_CHECK_INVALID: assinatura inválida.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  if (payload.iss !== `https://firebaseappcheck.googleapis.com/${FIREBASE_PROJECT_NUMBER}`) {
    console.error(`${logTag} APP_CHECK_INVALID: iss incompatível com o projeto.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  const aud = payload.aud;
  const audOk = aud === `projects/${FIREBASE_PROJECT_NUMBER}`
    || (Array.isArray(aud) && aud.includes(`projects/${FIREBASE_PROJECT_NUMBER}`));
  if (!audOk) {
    console.error(`${logTag} APP_CHECK_INVALID: aud incompatível com o projeto.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  if (!payload.exp || Number(payload.exp) * 1000 <= Date.now()) {
    console.error(`${logTag} APP_CHECK_INVALID: token expirado.`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  if (!payload.sub) {
    console.error(`${logTag} APP_CHECK_INVALID: token sem sub (appId).`);
    return { ok: false, code: 'APP_CHECK_INVALID' };
  }
  return { ok: true, appId: payload.sub };
}

// ── Autenticação da requisição (ID Token + App Check) ────────────────────
// Mesmo comportamento que o handler do /api/gemini/generate tinha inline:
//   - Sem Authorization Bearer → 401 NO_TOKEN.
//   - ID Token inválido/expirado → 401 INVALID_TOKEN; falha ao buscar os
//     certificados → 503 AUTH_PROVIDER_UNAVAILABLE (não é culpa do usuário).
//   - App Check: enforcement gradual por APP_CHECK_ENFORCE. Ligado ('true')
//     exige token válido (401 APP_CHECK_REQUIRED / APP_CHECK_INVALID);
//     desligado, token inválido só é registrado e a chamada segue. Falha
//     ao buscar o JWKS → 503 APP_CHECK_UNAVAILABLE nos dois casos.
// logTag prefixa os logs com o endpoint chamador (ex.: '[strava/token]').
async function authenticateRequest(req, res, logTag) {
  const auth = req.headers.authorization || '';
  const idToken = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!idToken) {
    console.error(`${logTag} NO_TOKEN: requisição sem Authorization Bearer.`);
    res.status(401).json({ code: 'NO_TOKEN', message: 'Autenticação necessária. Envie o Firebase ID Token.' });
    return { ok: false };
  }
  const authResult = await verifyIdToken(idToken, logTag);
  if (!authResult.ok) {
    if (authResult.code === 'AUTH_PROVIDER_UNAVAILABLE') {
      res.status(503).json({ code: 'AUTH_PROVIDER_UNAVAILABLE', message: 'Serviço de autenticação indisponível no momento. Tente novamente.' });
      return { ok: false };
    }
    res.status(401).json({ code: 'INVALID_TOKEN', message: 'Token inválido ou expirado. Faça login novamente.' });
    return { ok: false };
  }

  // App Check: token no header X-Firebase-AppCheck (reCAPTCHA Enterprise).
  const appCheckEnforce = process.env.APP_CHECK_ENFORCE === 'true';
  const appCheckToken = req.headers['x-firebase-appcheck'] || '';
  if (appCheckToken) {
    const acResult = await verifyAppCheckToken(appCheckToken, logTag);
    if (!acResult.ok) {
      if (acResult.code === 'APP_CHECK_UNAVAILABLE') {
        res.status(503).json({ code: 'APP_CHECK_UNAVAILABLE', message: 'Serviço de verificação indisponível no momento. Tente novamente.' });
        return { ok: false };
      }
      console.error(`${logTag} APP_CHECK_INVALID: token App Check inválido.`);
      if (appCheckEnforce) {
        res.status(401).json({ code: 'APP_CHECK_INVALID', message: 'Verificação de app inválida. Atualize o app e tente novamente.' });
        return { ok: false };
      }
      console.warn(`${logTag} App Check inválido, mas enforcement desligado (APP_CHECK_ENFORCE != "true") — permitindo a chamada.`);
    }
  } else if (appCheckEnforce) {
    console.error(`${logTag} APP_CHECK_REQUIRED: chamada sem token App Check com enforcement ligado.`);
    res.status(401).json({ code: 'APP_CHECK_REQUIRED', message: 'Verificação de app necessária. Atualize o app e tente novamente.' });
    return { ok: false };
  }

  return { ok: true, uid: authResult.uid, idToken };
}

module.exports = { authenticateRequest, verifyIdToken, verifyAppCheckToken };
