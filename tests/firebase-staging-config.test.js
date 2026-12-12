'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');

function loadConfigSelector() {
  const start = html.indexOf('const FIREBASE_PRODUCTION_CONFIG =');
  const endMarker = '// End Firebase config selection helpers.';
  const end = html.indexOf(endMarker, start);
  assert.ok(start !== -1 && end !== -1, 'seleção de Firebase não encontrada no index.html');

  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    html.slice(start, end) + '\nglobalThis.selectFirebaseConfig = getFirebaseConfigForHostname;',
    sandbox,
  );
  return sandbox.selectFirebaseConfig;
}

test('Firebase usa staging somente em Preview da Vercel e desenvolvimento local', () => {
  const select = loadConfigSelector();

  for (const hostname of [
    'pacemaker-git-feature-caiojoss-projects.vercel.app',
    'localhost',
    '127.0.0.1',
  ]) {
    const result = select(hostname);
    assert.equal(result.isStaging, true, `${hostname} deve usar staging`);
    assert.equal(result.config.projectId, 'pacemaker-staging');
    assert.equal(result.config.appId, '1:650799308502:web:52c762caf67d70eac5f377');
  }
});

test('Firebase mantém produção como default para hostname desconhecido', () => {
  const select = loadConfigSelector();

  for (const hostname of [
    'pacemaker-hazel.vercel.app',
    'preview.example.test',
    '',
    undefined,
  ]) {
    const result = select(hostname);
    assert.equal(result.isStaging, false, `${hostname || '(vazio)'} deve usar produção`);
    assert.equal(result.config.projectId, 'pacemaker-85909');
    assert.equal(result.config.appId, '1:724345484064:web:5935a46bef4e8a3754dd45');
  }
});

test('staging não inicializa App Check e expõe selo visual condicionado', () => {
  assert.match(html, /if \(!IS_STAGING_FIREBASE && RECAPTCHA_ENTERPRISE_SITE_KEY\)/);
  assert.match(html, /html\[data-firebase-environment="staging"\] #staging-badge\{display:block\}/);
  assert.match(html, /<div id="staging-badge"[^>]*>STAGING<\/div>/);
});
