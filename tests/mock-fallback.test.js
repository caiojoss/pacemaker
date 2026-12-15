'use strict';
// Regressão do fallback mock do Coach (item: erro do proxy disfarçado de
// resposta do Coach). Contrato:
//   - online + erro do proxy (tratado ou não) → mensagem de ERRO visível
//     no chat, NUNCA a resposta canned do mock;
//   - mock (sendMock) só quando !navigator.onLine, e a mensagem carrega
//     `offline: true`, que o render traduz no aviso "Modo offline".
// sendToCoach/sendMock/renderChatMsgs são extraídos VERBATIM de
// index.html e executados num sandbox vm com stubs de DOM/proxy — se o
// código do app mudar, os testes testam o código novo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function extract(pattern, label) {
  const m = html.match(pattern);
  assert.ok(m, `não encontrei ${label} em index.html`);
  return m[0];
}

const sendToCoachSrc = extract(/async function sendToCoach\(userText\) \{[\s\S]*?\n\}/, 'sendToCoach()');
const sendMockSrc = extract(/async function sendMock\(text\) \{[\s\S]*?\n\}/, 'sendMock()');
const renderChatTextSrc = extract(/function renderChatText\(text\) \{[\s\S]*?\n\}/, 'renderChatText()');
const renderChatMsgsSrc = extract(/function renderChatMsgs\(\) \{[\s\S]*?\n\}/, 'renderChatMsgs()');

// Sandbox novo por teste: `behavior` controla navigator.onLine, o que o
// proxy (callCoachAI) faz e se buildSystemPrompt lança.
function makeSandbox(behavior = {}) {
  const calls = { callCoachAI: 0, getMockReply: 0, captureCoachMemory: 0 };
  const chatEl = { innerHTML: '', scrollTop: 0, scrollHeight: 0 };
  const sandbox = {
    console: { warn() {}, log() {}, error() {} },
    navigator: { onLine: behavior.onLine !== false },
    state: { chatHistory: [{ role: 'user', text: 'oi coach' }] },
    document: { getElementById: (id) => (id === 'chat-msgs' ? chatEl : null) },
    // sendMock espera 700–1300ms "digitando"; no teste, imediato.
    setTimeout: (fn) => { fn(); return 0; },
    buildSystemPrompt() {
      if (behavior.promptError) throw new Error('buildSystemPrompt quebrou');
      return 'system prompt de teste';
    },
    async callCoachAI() {
      calls.callCoachAI += 1;
      if (behavior.proxyError) throw behavior.proxyError;
      return { reply: behavior.reply || 'Resposta real do Coach.' };
    },
    getMockReply() { calls.getMockReply += 1; return 'RESPOSTA MOCK CANNED'; },
    extractCoachPlan: (reply) => ({ text: reply, plan: null, hadBlock: false }),
    captureCoachMemory() { calls.captureCoachMemory += 1; },
    shouldAutoOpenCoachPlan: () => false,
    openStructuredCoachPlan() {},
    detectCoachPlanInText: () => null,
    getCoachPlanSessions: () => [],
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    removeTypingIndicator() {},
    save() {},
    renderChatMsgs() {},
  };
  vm.createContext(sandbox);
  vm.runInContext(sendToCoachSrc, sandbox);
  vm.runInContext(sendMockSrc, sandbox);
  return { sandbox, calls, chatEl };
}

function lastMsg(sandbox) {
  return sandbox.state.chatHistory[sandbox.state.chatHistory.length - 1];
}

test('online + erro não tratado do proxy → erro claro no chat, sem mock', async () => {
  const { sandbox, calls } = makeSandbox({ proxyError: new Error('fetch failed 502') });
  await sandbox.sendToCoach('oi coach');
  const msg = lastMsg(sandbox);
  assert.equal(msg.role, 'coach');
  assert.match(msg.text, /Não consegui falar com o Coach agora/);
  assert.ok(!msg.text.includes('RESPOSTA MOCK'), 'erro do proxy não pode virar mock');
  assert.equal(msg.offline, undefined, 'mensagem de erro não é offline');
  assert.equal(calls.getMockReply, 0, 'sendMock/getMockReply não pode ser chamado online');
});

test('online + erro tratado do proxy (handled) → mensagem do erro, sem mock', async () => {
  const err = new Error('⚠️ Limite diário de mensagens do Coach atingido. Tente amanhã.');
  err.handled = true;
  const { sandbox, calls } = makeSandbox({ proxyError: err });
  await sandbox.sendToCoach('oi coach');
  const msg = lastMsg(sandbox);
  assert.equal(msg.text, err.message);
  assert.equal(msg.offline, undefined);
  assert.equal(calls.getMockReply, 0);
});

test('online + falha ao montar o prompt → erro claro no chat, sem mock e sem travar', async () => {
  // buildSystemPrompt roda antes da chamada ao proxy; se ele lançar fora
  // do try, sendCoach nunca reabilita o input e o usuário fica sem
  // mensagem nenhuma (typing eterno). Tem que cair no mesmo erro claro.
  const { sandbox, calls } = makeSandbox({ promptError: true });
  await sandbox.sendToCoach('oi coach');
  const msg = lastMsg(sandbox);
  assert.match(msg.text, /Não consegui falar com o Coach agora/);
  assert.equal(msg.offline, undefined);
  assert.equal(calls.callCoachAI, 0);
  assert.equal(calls.getMockReply, 0);
});

test('online + sucesso → resposta real, sem flag offline e sem mock', async () => {
  const { sandbox, calls } = makeSandbox({ reply: 'Bora! Hoje é Z2.' });
  await sandbox.sendToCoach('oi coach');
  const msg = lastMsg(sandbox);
  assert.equal(msg.text, 'Bora! Hoje é Z2.');
  assert.equal(msg.offline, undefined);
  assert.equal(calls.getMockReply, 0);
  assert.equal(calls.captureCoachMemory, 1, 'Coach Memory continua capturando no sucesso');
});

test('offline → mock marcado com offline:true e proxy nem é chamado', async () => {
  const { sandbox, calls } = makeSandbox({ onLine: false });
  await sandbox.sendToCoach('oi coach');
  const msg = lastMsg(sandbox);
  assert.equal(msg.text, 'RESPOSTA MOCK CANNED');
  assert.equal(msg.offline, true, 'mock precisa carregar a flag offline');
  assert.equal(calls.callCoachAI, 0, 'offline não chama o proxy');
  assert.equal(calls.getMockReply, 1);
});

test('renderChatMsgs: mensagem offline mostra o aviso; mensagem normal não', () => {
  const { sandbox, chatEl } = makeSandbox();
  // renderChatMsgs de verdade (extraído verbatim), no lugar do stub.
  vm.runInContext(renderChatTextSrc, sandbox);
  vm.runInContext(renderChatMsgsSrc, sandbox);
  sandbox.state.chatHistory = [
    { role: 'coach', text: 'resposta canned', offline: true },
    { role: 'coach', text: 'resposta real' },
  ];
  sandbox.renderChatMsgs();
  assert.ok(chatEl.innerHTML.includes('Modo offline — resposta automática, não é o Coach.'),
    'o aviso offline tem que aparecer no chat');
  assert.equal(chatEl.innerHTML.split('Modo offline').length - 1, 1,
    'só a mensagem mock leva o aviso');
});

test('estrutural: sendMock só tem um call site, guardado por !navigator.onLine', () => {
  const occurrences = html.split('sendMock(').length - 1;
  assert.equal(occurrences, 2,
    'esperado: definição de sendMock + 1 chamada (qualquer chamada nova precisa de revisão)');
  assert.ok(sendToCoachSrc.includes('if(!navigator.onLine) { await sendMock(userText); return; }'),
    'a única chamada é o ramo offline no início de sendToCoach');
  const catchBlock = sendToCoachSrc.slice(sendToCoachSrc.indexOf('} catch(e) {'));
  assert.ok(!catchBlock.includes('sendMock'),
    'o catch do proxy não pode cair em sendMock');
  assert.ok(sendMockSrc.includes('offline:true'),
    'sendMock grava a flag offline na mensagem');
});
