'use strict';
// Fila 15/12 noite: aviso de novidade 1x, meta de calorias/macros
// determinística, histórico do Food, lembrete do Health 1x/dia.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
function extract(name) {
  const m = html.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `não encontrei ${name}() em index.html`);
  return m[0];
}
const thumbConsts = html.match(/const FOOD_THUMB_MAX_CHARS[\s\S]*?FOOD_THUMB_TOTAL_MAX_CHARS = \d+;/)[0];
const whatsNewConst = html.match(/const WHATS_NEW_VERSION = \d+;/)[0];
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext([
  thumbConsts,
  whatsNewConst,
  extract('isValidFoodThumb'),
  extract('normalizeFoodItems'),
  extract('foodItemsTotal'),
  extract('normalizeNutritionDays'),
  extract('foodDayTotals'),
  extract('normalizeHealthCheckins'),
  extract('shouldShowWhatsNew'),
  extract('healthCheckinDone'),
  extract('shouldShowHealthReminder'),
  extract('computeNutritionGoal'),
  extract('normalizeNutritionGoal'),
  extract('nutritionGoalProgress'),
  extract('nutritionHistoryStats'),
  extract('buildNutritionCoachBlock'),
].join('\n'), sandbox);
const {
  shouldShowWhatsNew, healthCheckinDone, shouldShowHealthReminder,
  computeNutritionGoal, normalizeNutritionGoal, nutritionGoalProgress,
  nutritionHistoryStats, buildNutritionCoachBlock,
} = sandbox;
const WHATS_NEW_VERSION = Number(whatsNewConst.match(/\d+/)[0]);
const plain = (x) => JSON.parse(JSON.stringify(x));
const LOGGED = { uid: 'u1', isAnonymous: false };
const MEAL = (kcal, protein) => ({
  id: 'm', type: 'almoco',
  items: [{ name: 'Prato', grams: 400, kcal, protein, carbs: 60, fat: 20 }],
});

test('aviso de novidade: só logado, pós-onboarding, uma vez por versão', () => {
  assert.equal(shouldShowWhatsNew(LOGGED, {}, true), true);
  assert.equal(shouldShowWhatsNew(LOGGED, { whatsNewSeenVersion: WHATS_NEW_VERSION }, true), false);
  assert.equal(shouldShowWhatsNew(LOGGED, { whatsNewSeenVersion: WHATS_NEW_VERSION - 1 }, true), true);
  assert.equal(shouldShowWhatsNew(null, {}, true), false);
  assert.equal(shouldShowWhatsNew({ uid: 'a', isAnonymous: true }, {}, true), false);
  assert.equal(shouldShowWhatsNew(LOGGED, {}, false), false);
});

test('meta: cálculo explicável com treino e objetivo', () => {
  const base = { weightKg: 80, heightCm: 178, age: 30, sex: 'm', weeklyKm: 30, strengthDays: 3 };
  const manter = computeNutritionGoal({ ...base, objective: 'manter' });
  // TMB Mifflin: 800 + 1112,5 − 150 + 5 = 1768 (arredondado)
  assert.equal(manter.bmr, 1768);
  // treino: (30×80 + 3×250)/7 = 450
  assert.equal(manter.trainingKcalDay, 450);
  assert.equal(manter.tdee, Math.round(1768 * 1.35) + 450);
  assert.equal(manter.kcal, manter.tdee);
  assert.equal(manter.protein, 128); // 1,6 g/kg
  assert.ok(manter.assumptions.length >= 5);
  assert.ok(manter.assumptions.join(' ').includes('Mifflin'));

  const perder = computeNutritionGoal({ ...base, objective: 'perder' });
  assert.equal(perder.kcal, manter.kcal - 400);
  assert.equal(perder.protein, 160); // 2,0 g/kg no déficit

  const ganhar = computeNutritionGoal({ ...base, objective: 'ganhar' });
  assert.equal(ganhar.kcal, manter.kcal + 300);
});

test('meta: piso de segurança e entradas inválidas', () => {
  const pequena = computeNutritionGoal({
    weightKg: 45, heightCm: 150, age: 60, sex: 'f',
    objective: 'perder', weeklyKm: 0, strengthDays: 0,
  });
  assert.ok(pequena.kcal >= 1200, `kcal ${pequena.kcal} abaixo do piso`);
  assert.ok(pequena.kcal >= pequena.bmr, 'nunca abaixo da TMB');
  assert.equal(computeNutritionGoal({ weightKg: 80, heightCm: 178, age: 30 }), null); // sem sexo
  assert.equal(computeNutritionGoal({ weightKg: 10, heightCm: 178, age: 30, sex: 'm' }), null);
  assert.equal(computeNutritionGoal({}), null);
  assert.equal(computeNutritionGoal(null), null);
});

test('meta salva: normalização rejeita lixo e progresso calcula', () => {
  assert.equal(normalizeNutritionGoal(null), null);
  assert.equal(normalizeNutritionGoal({ kcal: 100, protein: 100 }), null);
  const goal = normalizeNutritionGoal({
    kcal: 2400, protein: 150, carbs: 280, fat: 70, source: 'simulado',
    assumptions: ['TMB teste'], lixo: 'x',
  });
  assert.equal(goal.kcal, 2400);
  assert.equal(goal.lixo, undefined);
  const progress = nutritionGoalProgress({ kcal: 1585, protein: 62 }, goal);
  assert.equal(progress.kcalPct, 66);
  assert.equal(progress.kcalLeft, 815);
  assert.equal(progress.proteinLeft, 88);
  assert.equal(nutritionGoalProgress({ kcal: 0, protein: 0 }, null), null);
});

test('histórico: médias sobre dias registrados e tendência', () => {
  const days = {
    '2026-12-15': { meals: [MEAL(1585, 62)], waterMl: 2250 },
    '2026-12-14': { meals: [MEAL(2000, 120)], waterMl: 2000 },
    '2026-12-10': { meals: [MEAL(1800, 100)], waterMl: 1500 },
    '2026-12-05': { meals: [MEAL(1500, 90)], waterMl: 1000 },
    '2026-11-10': { meals: [MEAL(3000, 200)], waterMl: 3000 },
  };
  const stats = nutritionHistoryStats(days, '2026-12-15');
  assert.equal(stats.rows.length, 5);
  assert.equal(stats.rows[0].date, '2026-12-15');
  // 7d: 15, 14 e 10/12 → média kcal (1585+2000+1800)/3
  assert.equal(stats.avg7.days, 3);
  assert.equal(stats.avg7.kcal, Math.round((1585 + 2000 + 1800) / 3));
  // 30d inclui 05/12, exclui 10/11
  assert.equal(stats.avg30.days, 4);
  // tendência vs semana anterior (só 05/12 = 1500)
  assert.ok(stats.trendKcalPct > 0);
  const vazio = nutritionHistoryStats({}, '2026-12-15');
  assert.deepEqual(plain(vazio.rows), []);
  assert.equal(vazio.avg7, null);
});

test('lembrete Health: badge/check-in e 1x por dia, novidade primeiro', () => {
  const checkins = { '2026-12-15': { energy: 3, sleep: 4, pain: 0 } };
  assert.equal(healthCheckinDone(checkins, '2026-12-15'), true);
  assert.equal(healthCheckinDone(checkins, '2026-12-16'), false);
  assert.equal(healthCheckinDone({ '2026-12-15': { energy: 3 } }, '2026-12-15'), false);
  // pendente e nunca mostrado hoje → mostra
  assert.equal(shouldShowHealthReminder(LOGGED, {}, {}, '2026-12-15', false), true);
  // já mostrado hoje → não repete
  assert.equal(shouldShowHealthReminder(
    LOGGED, { healthReminderDay: '2026-12-15' }, {}, '2026-12-15', false), false);
  // dia seguinte volta a poder mostrar
  assert.equal(shouldShowHealthReminder(
    LOGGED, { healthReminderDay: '2026-12-15' }, {}, '2026-12-16', false), true);
  // novidade pendente segura o lembrete
  assert.equal(shouldShowHealthReminder(LOGGED, {}, {}, '2026-12-15', true), false);
  // check-in feito não lembra; deslogado/anônimo nunca
  assert.equal(shouldShowHealthReminder(LOGGED, {}, checkins, '2026-12-15', false), false);
  assert.equal(shouldShowHealthReminder(null, {}, {}, '2026-12-15', false), false);
  assert.equal(shouldShowHealthReminder(
    { uid: 'a', isAnonymous: true }, {}, {}, '2026-12-15', false), false);
});

test('bloco do Coach: meta + 7 dias compacto, vazio sem dados', () => {
  assert.equal(buildNutritionCoachBlock(null, {}, '2026-12-15'), '');
  const block = buildNutritionCoachBlock(
    { kcal: 2400, protein: 150 },
    { '2026-12-15': { meals: [MEAL(1585, 62)], waterMl: 2250 } },
    '2026-12-15');
  assert.ok(block.includes('2400 kcal'));
  assert.ok(block.includes('1585 kcal'));
  assert.ok(block.includes('[HOJE]'));
  assert.ok(block.length < 700, `bloco com ${block.length} chars`);
});

test('guardas de UI: modais, badge, progresso, histórico e gatilho', () => {
  for (const id of ['modal-whatsnew', 'modal-goal', 'modal-health-reminder', 'db-health-badge']) {
    assert.ok(html.includes(`id="${id}"`), `faltou ${id}`);
  }
  assert.ok(html.includes('SIMULAR MINHA META'));
  assert.ok(html.includes('maybeShowFeedAnnouncements();'));
  assert.ok(html.includes('__NUTRITION_BLOCK__'));
  // persistência dentro de config (sem campo novo no documento → sem republicar rules)
  assert.ok(html.includes('whatsNewSeenVersion'));
  assert.ok(html.includes('nutritionGoal'));
  assert.ok(html.includes('healthReminderDay'));
});
