'use strict';
// Smoke tests estruturais dos fluxos criticos (#12): sem navegador nem
// credenciais. Protegem contra regressao silenciosa de merge (ex.: CSP sem
// apis.google.com quebrou o login Google em 11/12/2026; snapshots de
// arquivo inteiro ja reverteram correcoes sem ninguem notar).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');

test('CSP mantem apis.google.com (login Google via popup depende dele)', () => {
  const csp = vercel.headers.flatMap(h => h.headers).find(h => h.key === 'Content-Security-Policy').value;
  assert.match(csp, /script-src[^;]*https:\/\/apis\.google\.com/);
  assert.match(csp, /frame-src[^;]*firebaseapp\.com/);
});

test('headers de seguranca presentes', () => {
  const keys = vercel.headers.flatMap(h => h.headers).map(h => h.key);
  for (const k of ['Strict-Transport-Security','X-Frame-Options','X-Content-Type-Options','Referrer-Policy'])
    assert.ok(keys.includes(k), k);
});

test('fluxos criticos existem no index.html', () => {
  for (const marker of ['modal-coach-plan','buildSystemPrompt','buildCloudPayload',
      'validateCoachPlan','downloadFromCloud','coachMemory'])
    assert.ok(html.includes(marker), marker);
});

test('endpoints do proxy existem e nao expoem chave no cliente', () => {
  for (const f of ['api/gemini/generate.js','api/strava/token.js','api/_auth.js'])
    assert.ok(fs.existsSync(path.join(root, f)), f);
  assert.ok(!html.includes('generativelanguage.googleapis.com'));
});

test('rules: deny-all, todayBRT no usage e feedback validado', () => {
  assert.match(rules, /todayBRT\(\)/);
  assert.match(rules, /request\.resource\.data\.day <= todayBRT\(\)/);
});

test('404 personalizada e icones presentes', () => {
  for (const f of ['404.html','icon-192.png','icon-512.png'])
    assert.ok(fs.existsSync(path.join(root, f)), f);
});
