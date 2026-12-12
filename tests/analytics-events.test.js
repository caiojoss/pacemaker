'use strict';
// Testes dos eventos de produto (Vercel Web Analytics) — node puro, sem
// dependências, no padrão do repo (pmTrack extraído verbatim de
// index.html via vm + guardas estáticas nos pontos de chamada).
//
// Garantias cobertas:
//  - pmTrack chama window.va('event', {name, data}) atrás de guarda
//    typeof e nunca lança (analytics ausente/quebrado não quebra o app);
//  - só eventos/props da allowlist, só valores categóricos — dado
//    pessoal (nome, e-mail, texto) é descartado mesmo se passado;
//  - os 5 eventos estão ligados nos pontos certos, sem prop pessoal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');

function extractPmTrack() {
  const start = html.indexOf('const PM_ANALYTICS_EVENTS');
  const endMarker = '\n}\n';
  const fnStart = html.indexOf('function pmTrack(event, props) {', start);
  const end = html.indexOf(endMarker, fnStart);
  assert.ok(start !== -1 && fnStart !== -1 && end !== -1, 'pmTrack não encontrado em index.html');
  return html.slice(start, end + endMarker.length);
}

function makeSandbox(va) {
  const sandbox = { console };
  sandbox.window = sandbox;
  if (va !== undefined) sandbox.window.va = va;
  vm.createContext(sandbox);
  vm.runInContext(extractPmTrack(), sandbox);
  return sandbox;
}

test('pmTrack envia evento customizado via window.va', () => {
  const calls = [];
  const sandbox = makeSandbox((...args) => calls.push(args));
  sandbox.pmTrack('plan_confirmed', { source: 'planner', conservative: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'event');
  assert.equal(calls[0][1].name, 'plan_confirmed');
  assert.deepEqual({ ...calls[0][1].data }, { source: 'planner', conservative: true });
});

test('pmTrack sem analytics (va ausente/não-função/quebrando) nunca lança', () => {
  assert.doesNotThrow(() => makeSandbox(undefined).pmTrack('google_login', { method: 'google' }));
  assert.doesNotThrow(() => makeSandbox('não é função').pmTrack('google_login', {}));
  assert.doesNotThrow(() =>
    makeSandbox(() => { throw new Error('beacon falhou'); }).pmTrack('google_login', {}));
});

test('allowlist descarta evento desconhecido e qualquer dado pessoal', () => {
  const calls = [];
  const sandbox = makeSandbox((...args) => calls.push(args));
  sandbox.pmTrack('evento_inventado', { source: 'planner' });
  assert.equal(calls.length, 0);
  sandbox.pmTrack('coach_message_sent', {
    online: true, length_bucket: 'short',
    text: 'minha mensagem', email: 'a@b.com', name: 'Fulano', uid: '123',
    goal_type: 'Maratona de São Paulo', // texto livre não é categórico
  });
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0][1].data }, { online: true, length_bucket: 'short' });
});

test('os 5 eventos estão ligados e nenhum carrega prop pessoal', () => {
  for (const event of ['onboarding_completed', 'plan_confirmed', 'coach_message_sent', 'google_login', 'strava_connected']) {
    assert.ok(html.includes(`pmTrack('${event}'`), `evento ${event} sem ponto de chamada`);
  }
  // plan_confirmed tem dois pontos: Planner e Coach.
  assert.equal(html.split("pmTrack('plan_confirmed'").length - 1, 2);
  const trackCalls = html.match(/pmTrack\('[^']+', \{[^}]*\}\)/g) || [];
  assert.ok(trackCalls.length >= 6, 'esperava >=6 chamadas pmTrack');
  for (const call of trackCalls) {
    assert.ok(!/firstname|lastname|email|displayName|uid|userText|text\s*[:,}]|athlete/.test(call),
      `prop pessoal em: ${call}`);
  }
});

test('script de analytics continua same-origin (CSP connect-src self cobre)', () => {
  assert.ok(html.includes('src="/_vercel/insights/script.js"'));
  assert.ok(html.includes('window.va = window.va ||'));
});
