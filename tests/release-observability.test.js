'use strict';
// Issue #14 (parcial em código): identificação de release/env nos logs
// estruturados do proxy e no handler global do front. Sem Sentry.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { logEvent, getRelease } = require('../api/_log.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

test('getRelease: SHA da Vercel vira release curto + env', () => {
  assert.deepEqual(
    getRelease({ VERCEL_GIT_COMMIT_SHA: 'ABCDEF1234567890', VERCEL_ENV: 'production' }),
    { release: 'abcdef1', env: 'production' });
  assert.deepEqual(
    getRelease({ VERCEL_GIT_COMMIT_SHA: '1234567', VERCEL_ENV: 'preview' }),
    { release: '1234567', env: 'preview' });
});

test('getRelease: fora da Vercel ou valor inválido cai para local', () => {
  assert.deepEqual(getRelease({}), { release: 'local', env: 'local' });
  assert.deepEqual(
    getRelease({ VERCEL_GIT_COMMIT_SHA: 'não-é-sha!!', VERCEL_ENV: 'staging' }),
    { release: 'local', env: 'local' });
});

test('logEvent inclui release/env e chamador não consegue forjar', () => {
  const orig = console.warn; let line = '';
  console.warn = (l) => { line = l; };
  try {
    logEvent('warn', 'gemini/generate', 'RATE_LIMITED',
      { status: 429, release: 'forjado', env: 'forjado' });
  } finally { console.warn = orig; }
  const entry = JSON.parse(line);
  assert.notEqual(entry.release, 'forjado');
  assert.notEqual(entry.env, 'forjado');
  assert.ok(entry.release && entry.env);
});

test('front: handler global loga release/env e versão bate com package.json', () => {
  assert.ok(html.includes("window._pmRelease = '" + pkg.version + "'"),
    '_pmRelease deve acompanhar a versão do package.json/CHANGELOG');
  assert.ok(html.includes('release: window._pmRelease'));
  assert.ok(html.includes('env: window._pmEnv'));
});
