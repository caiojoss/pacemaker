'use strict';
// Testes dos logs estruturados (api/_log.js + proxies) e do handler
// global de erros do front — node puro, sem dependências, no padrão do
// repo (função do front extraída verbatim de index.html via vm).
//
// Garantias cobertas:
//  - logEvent emite JSON de uma linha com ts/level/service/code;
//  - allowlist descarta PII/segredo/conteúdo (uid, token, texto, objetos)
//    mesmo se o chamador passar;
//  - os dois proxies não usam console.* direto nem logam uid/e.message;
//  - handler global: toast genérico com throttle/dedupe/teto por sessão,
//    sem message/stack no log, sem loop por reentrância.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { logEvent, sanitizeFields } = require('../api/_log.js');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const generateSrc = fs.readFileSync(path.join(__dirname, '..', 'api', 'gemini', 'generate.js'), 'utf8');
const stravaSrc = fs.readFileSync(path.join(__dirname, '..', 'api', 'strava', 'token.js'), 'utf8');

function captureConsole(fn) {
  const lines = [];
  const orig = { info: console.info, warn: console.warn, error: console.error };
  for (const level of Object.keys(orig)) {
    console[level] = (line) => lines.push({ level, line });
  }
  try { fn(); } finally { Object.assign(console, orig); }
  return lines;
}

test('logEvent emite JSON de uma linha com ts/level/service/code e campos seguros', () => {
  const lines = captureConsole(() =>
    logEvent('warn', 'gemini/generate', 'UPSTREAM_UNAVAILABLE', { status: 502, latencyMs: 123.6, model: 'gemini-2.5-flash' }));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, 'warn');
  const entry = JSON.parse(lines[0].line);
  assert.equal(entry.level, 'warn');
  assert.equal(entry.service, 'gemini/generate');
  assert.equal(entry.code, 'UPSTREAM_UNAVAILABLE');
  assert.equal(entry.status, 502);
  assert.equal(entry.latencyMs, 124);
  assert.equal(entry.model, 'gemini-2.5-flash');
  assert.ok(!Number.isNaN(Date.parse(entry.ts)), 'ts deve ser ISO válido');
});

test('allowlist descarta PII, segredos, conteúdo e estruturas', () => {
  const out = sanitizeFields({
    uid: 'uid-secreto', email: 'a@b.com', name: 'Fulano',
    access_token: 'tok', refresh_token: 'tok', apiKey: 'chave',
    authorization: 'Bearer x', userText: 'mensagem do usuário',
    message: 'erro cru', athlete: { firstname: 'Fulano' },
    status: 200, grantType: 'refresh_token',
  });
  assert.deepEqual(out, { status: 200, grantType: 'refresh_token' });
  const lines = captureConsole(() =>
    logEvent('info', 'strava/token', 'OK', { status: 200, access_token: 'NAO-PODE-VAZAR' }));
  assert.ok(!lines[0].line.includes('NAO-PODE-VAZAR'));
});

test('nível inválido cai para info; strings longas são truncadas', () => {
  const lines = captureConsole(() =>
    logEvent('debug', 'strava/token', 'OK', { reason: 'x'.repeat(200) }));
  assert.equal(lines[0].level, 'info');
  assert.equal(JSON.parse(lines[0].line).reason.length, 64);
});

test('proxies usam logEvent (sem console direto, sem uid/e.message em log)', () => {
  for (const [label, src] of [['generate', generateSrc], ['strava', stravaSrc]]) {
    assert.ok(!/console\.(log|warn|error|info)/.test(src), `${label}: console direto restante`);
    assert.ok(src.includes("require('../_log')"), `${label}: deve importar api/_log.js`);
    assert.ok(src.includes('latencyMs'), `${label}: deve logar latência upstream`);
  }
  // O log antigo de dia futuro incluía o uid — não pode voltar.
  assert.ok(!/logEvent\([^)]*\buid\b/.test(generateSrc), 'generate: uid em logEvent');
  assert.ok(!/logEvent\([^)]*e\.message/.test(generateSrc + stravaSrc), 'e.message em logEvent');
});

// ── Handler global do front (extraído verbatim) ──────────────────────────
function extractHandler() {
  const start = html.indexOf('window._pmGlobalErrorState');
  const end = html.indexOf("window.addEventListener('error'", start);
  assert.ok(start !== -1 && end !== -1, 'handler global não encontrado em index.html');
  return html.slice(start, end);
}

function makeFrontSandbox() {
  const toasts = [];
  const logs = [];
  const sandbox = {
    console: { error: (line) => logs.push(line) },
    document: { getElementById: (id) => (id === 'toast' ? {} : null) },
  };
  sandbox.window = sandbox;
  sandbox.window.showToast = (msg, type) => toasts.push({ msg, type });
  vm.createContext(sandbox);
  vm.runInContext(extractHandler(), sandbox);
  return { sandbox, toasts, logs };
}

test('handler global: toast genérico, log sem message/stack', () => {
  const { sandbox, toasts, logs } = makeFrontSandbox();
  const err = new Error('dado sensível do usuário');
  sandbox.pmHandleGlobalError('GLOBAL_ERROR', err);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].type, 'error');
  assert.ok(!toasts[0].msg.includes('sensível'));
  const entry = JSON.parse(logs[0]);
  assert.deepEqual(
    { level: entry.level, service: entry.service, code: entry.code, name: entry.name },
    { level: 'error', service: 'front', code: 'GLOBAL_ERROR', name: 'Error' });
  assert.ok(!logs[0].includes('sensível'));
});

test('handler global: dedupe/throttle impedem loop de toasts', () => {
  const { sandbox, toasts } = makeFrontSandbox();
  for (let i = 0; i < 10; i++) sandbox.pmHandleGlobalError('GLOBAL_ERROR', new Error('boom'));
  assert.equal(toasts.length, 1);
  // Assinatura diferente dentro do throttle de 15s também não repete.
  const other = new TypeError('outro');
  sandbox.pmHandleGlobalError('UNHANDLED_REJECTION', other);
  assert.equal(toasts.length, 1);
});

test('handler global: ruído conhecido não vira toast; listeners instalados', () => {
  const { sandbox, toasts } = makeFrontSandbox();
  sandbox.pmHandleGlobalError('GLOBAL_ERROR', new Error('ResizeObserver loop limit exceeded'));
  sandbox.pmHandleGlobalError('GLOBAL_ERROR', { message: 'Script error.' });
  assert.equal(toasts.length, 0);
  assert.ok(html.includes("window.addEventListener('error'"));
  assert.ok(html.includes("window.addEventListener('unhandledrejection'"));
  // Sentry introduzido na issue #14 (12/12/2026) com scrub de PII;
  // cobertura própria em tests/sentry.test.js.
  assert.ok(/Sentry\.init/.test(html), 'Sentry deve estar inicializado');
});
