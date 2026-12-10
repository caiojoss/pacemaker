'use strict';
// Testes de validateCoachPlan() / extractCoachPlan() — node puro, sem
// dependências. As funções são extraídas VERBATIM de index.html (mesma
// técnica do harness da migração do proxy): se o código do app mudar,
// os testes testam o código novo, sem duplicação de lógica.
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

const sources = [
  extract(/function today\(\) \{[^\n]*\}/, 'today()'),
  extract(/function weekStart\(d\) \{[\s\S]*?\n\}/, 'weekStart()'),
  extract(/function addDaysStr\(dateStr, n\) \{[\s\S]*?\n\}/, 'addDaysStr()'),
  extract(/const COACH_RUN_TYPES = \[[^\]]*\];/, 'COACH_RUN_TYPES'),
  extract(/const COACH_PLAN_TYPES = \[[^\]]*\];/, 'COACH_PLAN_TYPES'),
  extract(/const COACH_DAY_NAMES = \[[^\]]*\];/, 'COACH_DAY_NAMES'),
  extract(/function validateCoachPlan\(raw\) \{[\s\S]*?\n\}/, 'validateCoachPlan()'),
  extract(/function extractCoachPlan\(reply\) \{[\s\S]*?\n\}/, 'extractCoachPlan()'),
];

const sandbox = { console };
vm.createContext(sandbox);
for (const src of sources) vm.runInContext(src, sandbox);
const { validateCoachPlan, extractCoachPlan, weekStart, today, addDaysStr } = sandbox;

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

function validPlan(overrides = {}) {
  const start = overrides.semana || weekStart(today());
  const { semana, ...rest } = overrides;
  return {
    semana: start,
    dias: [
      { data: start, tipo: 'z2', km: 6 },
      { data: addDays(start, 2), tipo: 'long', km: 12 },
      { data: addDays(start, 4), tipo: 'rest', km: 0 },
    ],
    ...rest,
  };
}

test('plano válido da semana atual é aceito e normalizado', () => {
  const plan = validateCoachPlan(validPlan());
  assert.ok(plan);
  assert.equal(plan.dias.length, 3);
  assert.equal(plan.dias[0].tipo, 'z2');
  assert.equal(plan.dias[0].km, 6);
  // Dia de descanso não carrega km.
  assert.equal(plan.dias[2].km, 0);
});

test('plano da próxima semana é aceito', () => {
  const nextWeek = addDays(weekStart(today()), 7);
  const plan = validateCoachPlan(validPlan({ semana: nextWeek }));
  assert.ok(plan);
  assert.equal(plan.semana, nextWeek);
});

test('semana fora da atual/próxima é rejeitada', () => {
  assert.equal(validateCoachPlan(validPlan({ semana: '2000-01-03' })), null);
});

test('km acima de 42,2 é rejeitado', () => {
  const p = validPlan();
  p.dias[0].km = 50;
  assert.equal(validateCoachPlan(p), null);
});

test('corrida com km 0 (exceto recovery) é rejeitada', () => {
  const p = validPlan();
  p.dias[0].km = 0;
  assert.equal(validateCoachPlan(p), null);
});

test('data duplicada é rejeitada', () => {
  const p = validPlan();
  p.dias[1].data = p.dias[0].data;
  assert.equal(validateCoachPlan(p), null);
});

test('data fora da semana é rejeitada', () => {
  const p = validPlan();
  p.dias[1].data = addDays(p.semana, 9);
  assert.equal(validateCoachPlan(p), null);
});

test('tipo inválido é rejeitado', () => {
  const p = validPlan();
  p.dias[0].tipo = 'natação';
  assert.equal(validateCoachPlan(p), null);
});

test('dias ausente ou vazio é rejeitado', () => {
  assert.equal(validateCoachPlan({ semana: weekStart(today()) }), null);
  assert.equal(validateCoachPlan(validPlan({ dias: [] })), null);
  assert.equal(validateCoachPlan(null), null);
});

test('extractCoachPlan: bloco <plano> válido vira plano e sai do texto', () => {
  const plan = validPlan();
  const reply = `Claro! Segue sua semana:\n<plano>${JSON.stringify(plan)}</plano>\nBons treinos!`;
  const { text, plan: parsed, hadBlock } = extractCoachPlan(reply);
  assert.equal(hadBlock, true);
  assert.ok(parsed);
  assert.equal(parsed.dias.length, 3);
  assert.ok(!text.includes('<plano>'));
  assert.ok(text.includes('Bons treinos!'));
});

test('extractCoachPlan: sem bloco, plano null e hadBlock false', () => {
  const { text, plan, hadBlock } = extractCoachPlan('Olá, como posso ajudar?');
  assert.equal(hadBlock, false);
  assert.equal(plan, null);
  assert.equal(text, 'Olá, como posso ajudar?');
});

test('extractCoachPlan: JSON inválido no bloco → plano null, hadBlock true', () => {
  const { plan, hadBlock } = extractCoachPlan('texto <plano>{não é json</plano> fim');
  assert.equal(hadBlock, true);
  assert.equal(plan, null);
});

test('extractCoachPlan: bloco sem fechamento ainda é lido', () => {
  const plan = validPlan();
  const { plan: parsed, hadBlock } = extractCoachPlan(`Segue:\n<plano>${JSON.stringify(plan)}`);
  assert.equal(hadBlock, true);
  assert.ok(parsed);
});

// ── Modal do plano: só abre no clique do botão ─────────────────────
// O gatilho do modal (sendToCoach abrindo o modal na chegada da
// resposta) não é executável neste harness sem DOM/Firebase, então o
// teste é estrutural, sobre o código extraído VERBATIM de index.html:
// garante que sendToCoach não abre o modal sozinho e que o caminho do
// botão e o botão "Revisar e salvar plano" continuam existindo.
const sendToCoachSrc = extract(/async function sendToCoach\(userText\) \{[\s\S]*?\n\}/, 'sendToCoach()');
const openCoachPlanModalSrc = extract(/function openCoachPlanModal\(msgIdx\) \{[\s\S]*?\n\}/, 'openCoachPlanModal()');
const renderChatMsgsSrc = extract(/function renderChatMsgs\(\) \{[\s\S]*?\n\}/, 'renderChatMsgs()');

test('modal do plano: sendToCoach NÃO abre o modal sozinho após resposta com plano', () => {
  assert.ok(!sendToCoachSrc.includes('openStructuredCoachPlan'), 'sendToCoach não deve chamar openStructuredCoachPlan');
  assert.ok(!sendToCoachSrc.includes('openModal('), 'sendToCoach não deve abrir nenhum modal');
});

test('modal do plano: o botão continua abrindo o modal (openCoachPlanModal → openStructuredCoachPlan)', () => {
  assert.ok(openCoachPlanModalSrc.includes('openStructuredCoachPlan(msg)'), 'o clique no botão deve abrir o plano estruturado');
});

test('modal do plano: o botão "Revisar e salvar plano" continua sendo renderizado na mensagem do Coach', () => {
  assert.ok(renderChatMsgsSrc.includes('Revisar e salvar plano'), 'o botão deve existir');
  assert.ok(renderChatMsgsSrc.includes('openCoachPlanModal(${idx})'), 'o botão deve chamar openCoachPlanModal');
});
