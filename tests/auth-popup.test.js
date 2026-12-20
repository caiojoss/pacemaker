'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const vercel = fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8');

test('Login Google: popup bloqueado orienta liberar popups e tentar de novo', () => {
  assert.match(html, /function loginErrorMessage\(e\)/);
  assert.match(html, /code==='auth\/popup-blocked'\) return 'O navegador bloqueou o popup do Google\. Libere popups para este site e toque em entrar de novo\.'/);
});

test('Login Google: popup fechado/cancelado é neutro, resto é falha com retry', () => {
  assert.match(html, /\['auth\/popup-closed-by-user','auth\/cancelled-popup-request','auth\/user-cancelled'\]\.includes\(code\)\) return 'Login cancelado\.'/);
  assert.match(html, /return 'Não consegui entrar com o Google\. Tente de novo\.'/);
  // firebaseLogin usa a mensagem específica, sem o toast genérico antigo
  assert.match(html, /const msg = loginErrorMessage\(e\);/);
  assert.doesNotMatch(html, /showToast\('Login cancelado', 'error'\)/);
});

test('Login Google: credential-already-in-use continua tratado à parte', () => {
  assert.match(html, /e\.code === 'auth\/credential-already-in-use'/);
});

test('Sentry: beforeSend descarta códigos esperados de popup do login', () => {
  assert.match(html, /expectedAuthCodes = \['auth\/popup-blocked', 'auth\/popup-closed-by-user', 'auth\/cancelled-popup-request'\]/);
  assert.match(html, /expectedAuthCodes\.some\(function \(c\) \{ return haystack\.indexOf\(c\) !== -1; \}\)\) return null;/);
});

test('Sem signInWithRedirect e apis.google.com continua no CSP', () => {
  assert.doesNotMatch(html, /signInWithRedirect|linkWithRedirect|getRedirectResult/);
  assert.match(vercel, /https:\/\/apis\.google\.com/);
});
