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
  extract(/function today\(now\) \{[^\n]*\}/, 'today()'),
  extract(/function weekStart\(d\) \{[\s\S]*?\n\}/, 'weekStart()'),
  extract(/function addDaysStr\(dateStr, n\) \{[\s\S]*?\n\}/, 'addDaysStr()'),
  extract(/const COACH_RUN_TYPES = \[[^\]]*\];/, 'COACH_RUN_TYPES'),
  extract(/const COACH_PLAN_TYPES = \[[^\]]*\];/, 'COACH_PLAN_TYPES'),
  extract(/const COACH_DAY_NAMES = \[[^\]]*\];/, 'COACH_DAY_NAMES'),
  extract(/function validateCoachPlan\(raw\) \{[\s\S]*?\n\}/, 'validateCoachPlan()'),
  extract(/function extractCoachPlan\(reply\) \{[\s\S]*?\n\}/, 'extractCoachPlan()'),
  extract(/function isPlanned\(w\) \{[^\n]*\}/, 'isPlanned()'),
  extract(/function isCompleted\(w\) \{[^\n]*\}/, 'isCompleted()'),
  extract(/function getCoachPlanSessions\(plan\) \{[\s\S]*?\n\}/, 'getCoachPlanSessions()'),
  extract(/function shouldAutoOpenCoachPlan\(plan\) \{[\s\S]*?\n\}/, 'shouldAutoOpenCoachPlan()'),
  extract(/function workoutHasStrength\(w\) \{[\s\S]*?\n\}/, 'workoutHasStrength()'),
  extract(/function coachPlanMatchesSaved\(sessions, savedWorkouts\) \{[\s\S]*?\n\}/, 'coachPlanMatchesSaved()'),
];

const sandbox = { console, state: { workouts: [], athleteProfile: {} } };
vm.createContext(sandbox);
for (const src of sources) vm.runInContext(src, sandbox);
const { validateCoachPlan, extractCoachPlan, weekStart, today, addDaysStr,
  shouldAutoOpenCoachPlan, workoutHasStrength, coachPlanMatchesSaved } = sandbox;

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

// ── Modal do plano: auto-open inteligente (refinamento da #41) ──────
// A #41 tirou o auto-open de vez; o refinamento devolve o auto-open só
// quando há algo para decidir (semana não planejada, ou plano diferente
// do salvo). O gatilho (sendToCoach) não é executável neste harness sem
// DOM/Firebase, então o teste dele é estrutural, sobre o código extraído
// VERBATIM de index.html; a decisão em si (shouldAutoOpenCoachPlan) é
// testada de verdade, com state simulado no sandbox.
const sendToCoachSrc = extract(/async function sendToCoach\(userText\) \{[\s\S]*?\n\}/, 'sendToCoach()');
const openCoachPlanModalSrc = extract(/function openCoachPlanModal\(msgIdx\) \{[\s\S]*?\n\}/, 'openCoachPlanModal()');
const renderChatMsgsSrc = extract(/function renderChatMsgs\(\) \{[\s\S]*?\n\}/, 'renderChatMsgs()');

test('modal do plano: sendToCoach só abre o modal quando shouldAutoOpenCoachPlan(plan) diz que sim', () => {
  assert.ok(sendToCoachSrc.includes('if(plan && shouldAutoOpenCoachPlan(plan)) openStructuredCoachPlan(msg);'),
    'sendToCoach deve abrir o modal só quando há algo para decidir');
});

test('modal do plano: o botão continua abrindo o modal (openCoachPlanModal → openStructuredCoachPlan)', () => {
  assert.ok(openCoachPlanModalSrc.includes('openStructuredCoachPlan(msg)'), 'o clique no botão deve abrir o plano estruturado');
});

test('modal do plano: o botão "Revisar e salvar plano" continua sendo renderizado na mensagem do Coach', () => {
  assert.ok(renderChatMsgsSrc.includes('Revisar e salvar plano'), 'o botão deve existir');
  assert.ok(renderChatMsgsSrc.includes('openCoachPlanModal(${idx})'), 'o botão deve chamar openCoachPlanModal');
});

// Plano da PRÓXIMA semana (todas as datas futuras, independente do dia
// da semana em que o teste roda).
function planNextWeek() {
  const start = addDays(weekStart(today()), 7);
  return {
    semana: start,
    dias: [
      { data: start, tipo: 'z2', km: 6, forca: false },
      { data: addDays(start, 2), tipo: 'long', km: 12, forca: false },
      { data: addDays(start, 4), tipo: 'z2', km: 5, forca: true },
    ],
  };
}

// Treinos salvos que espelham exatamente o plano acima (o que
// buildCoachWorkouts gravaria ao confirmar o modal).
function savedMirrorOf(plan) {
  const start = plan.semana;
  return [
    { id: 'plan_' + start, date: start, type: 'z2', dist: 6, planned: true, steps: [] },
    { id: 'plan_' + addDays(start, 2), date: addDays(start, 2), type: 'long', dist: 12, planned: true, steps: [] },
    { id: 'plan_' + addDays(start, 4), date: addDays(start, 4), type: 'z2', dist: 5, planned: true, steps: [{ icon: '💪', text: 'Musculação — A' }] },
  ];
}

test('auto-open (caso 1): semana ainda não planejada → abre o modal', () => {
  sandbox.state.workouts = [];
  assert.equal(shouldAutoOpenCoachPlan(planNextWeek()), true);
});

test('auto-open (caso 2): semana planejada com plano igual → não abre', () => {
  const plan = planNextWeek();
  sandbox.state.workouts = savedMirrorOf(plan);
  assert.equal(shouldAutoOpenCoachPlan(plan), false);
});

test('auto-open (caso 3): semana planejada com km diferente → abre (sugestão de mudança)', () => {
  const plan = planNextWeek();
  const saved = savedMirrorOf(plan);
  saved[1].dist = 10; // long de 12km virou 10km no salvo
  sandbox.state.workouts = saved;
  assert.equal(shouldAutoOpenCoachPlan(plan), true);
});

test('auto-open (caso 3): semana planejada com tipo diferente → abre', () => {
  const plan = planNextWeek();
  const saved = savedMirrorOf(plan);
  saved[0].type = 'interval'; // z2 virou interval no salvo
  sandbox.state.workouts = saved;
  assert.equal(shouldAutoOpenCoachPlan(plan), true);
});

test('auto-open (caso 3): sessão removida do plano → abre', () => {
  const plan = planNextWeek();
  plan.dias = plan.dias.slice(0, 2); // Coach propõe só 2 dias
  sandbox.state.workouts = savedMirrorOf(planNextWeek());
  assert.equal(shouldAutoOpenCoachPlan(plan), true);
});

test('auto-open (caso 3): sessão adicionada ao plano → abre', () => {
  const plan = planNextWeek();
  plan.dias.push({ data: addDays(plan.semana, 5), tipo: 'recovery', km: 0, forca: false });
  sandbox.state.workouts = savedMirrorOf(planNextWeek());
  assert.equal(shouldAutoOpenCoachPlan(plan), true);
});

test('auto-open (caso 3): musculação junto removida no salvo → abre', () => {
  const plan = planNextWeek();
  const saved = savedMirrorOf(plan);
  saved[2].steps = []; // z2 de 5km sem musculação no salvo
  sandbox.state.workouts = saved;
  assert.equal(shouldAutoOpenCoachPlan(plan), true);
});

test('auto-open: plano inválido → não abre', () => {
  sandbox.state.workouts = [];
  assert.equal(shouldAutoOpenCoachPlan({ semana: '2000-01-03', dias: [] }), false);
  assert.equal(shouldAutoOpenCoachPlan(null), false);
});

test('auto-open: treinos já concluídos não contam como semana planejada', () => {
  const plan = planNextWeek();
  // As datas do plano já têm treino concluído → getCoachPlanSessions
  // filtra tudo → nada para salvar → não abre.
  sandbox.state.workouts = savedMirrorOf(plan).map(w => ({ ...w, planned: false, missed: false }));
  assert.equal(shouldAutoOpenCoachPlan(plan), false);
});

test('auto-open: treino salvo de outra semana não conta', () => {
  const plan = planNextWeek();
  sandbox.state.workouts = savedMirrorOf(plan).map(w => ({ ...w, date: addDays(w.date, 7) }));
  assert.equal(shouldAutoOpenCoachPlan(plan), true);
});

test('coachPlanMatchesSaved: igual em outra ordem → true; ignora caixa e espaços', () => {
  const a = [{ date: '2026-12-14', type: 'z2', dist: 6, strength: false }];
  const b = [{ date: ' 2026-12-14 ', type: 'Z2', dist: '6', strength: 0 }];
  assert.equal(coachPlanMatchesSaved(a, b), true);
});

test('coachPlanMatchesSaved: distância, tipo ou força diferente → false', () => {
  const base = [{ date: '2026-12-14', type: 'z2', dist: 6, strength: false }];
  assert.equal(coachPlanMatchesSaved(base, [{ date: '2026-12-14', type: 'z2', dist: 8, strength: false }]), false);
  assert.equal(coachPlanMatchesSaved(base, [{ date: '2026-12-14', type: 'interval', dist: 6, strength: false }]), false);
  // No lado salvo não existe campo `strength` — a força vem do tipo ou
  // dos passos de musculação (workoutHasStrength), como no app.
  assert.equal(coachPlanMatchesSaved(base, [{ date: '2026-12-14', type: 'z2', dist: 6, steps: [{ icon: '💪', text: 'Musculação' }] }]), false);
});

test('coachPlanMatchesSaved: listas vazias são iguais; tamanho diferente é diferente', () => {
  assert.equal(coachPlanMatchesSaved([], []), true);
  assert.equal(coachPlanMatchesSaved([{ date: '2026-12-14', type: 'z2', dist: 6, strength: false }], []), false);
});

test('workoutHasStrength: tipo strength ou passo de musculação', () => {
  assert.equal(workoutHasStrength({ type: 'strength', dist: 0, steps: [] }), true);
  assert.equal(workoutHasStrength({ type: 'z2', dist: 6, steps: [{ icon: '💪', text: 'x' }] }), true);
  assert.equal(workoutHasStrength({ type: 'z2', dist: 6, steps: [] }), false);
  assert.equal(workoutHasStrength({ type: 'z2', dist: 6 }), false);
});
