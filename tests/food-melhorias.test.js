'use strict';
// Melhorias do Food (15/12, teste real do Caio): detalhe/edição da
// refeição com miniatura, renomear item recalcula, entrada por texto.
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
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext([
  thumbConsts,
  extract('isValidFoodThumb'),
  extract('normalizeFoodItems'),
  extract('foodItemsTotal'),
  extract('normalizeNutritionDays'),
  extract('foodDayTotals'),
  extract('addFoodMeal'),
  extract('updateFoodMeal'),
  extract('deleteFoodMeal'),
  extract('applyFoodItemRecalc'),
  extract('foodDraftFromAnalysis'),
].join('\n'), sandbox);
const {
  isValidFoodThumb, normalizeNutritionDays, foodDayTotals, addFoodMeal,
  updateFoodMeal, deleteFoodMeal, applyFoodItemRecalc, foodDraftFromAnalysis,
} = sandbox;
const plain = (x) => JSON.parse(JSON.stringify(x));
const thumb = (chars) => 'data:image/jpeg;base64,' + 'A'.repeat(chars);
const ITEMS = [
  { name: 'Arroz branco cozido', grams: 150, kcal: 195, protein: 4, carbs: 42, fat: 0.5 },
  { name: 'Frango frito', grams: 120, kcal: 300, protein: 28, carbs: 5, fat: 18 },
];

test('miniatura: só dataURL jpeg dentro do teto por refeição', () => {
  assert.equal(isValidFoodThumb(thumb(1000)), true);
  assert.equal(isValidFoodThumb(thumb(40000)), false); // > 32768 chars
  assert.equal(isValidFoodThumb('data:image/png;base64,AAAA'), false);
  assert.equal(isValidFoodThumb('https://exemplo.com/foto.jpg'), false);
  assert.equal(isValidFoodThumb(undefined), false);
});

test('miniatura: teto do dia descarta excedente, refeição fica', () => {
  const meals = Array.from({ length: 8 }, (_, i) => ({
    id: `m${i}`, type: 'almoco', items: ITEMS, thumb: thumb(30000),
  }));
  const day = normalizeNutritionDays({ '2026-12-15': { meals, waterMl: 0 } })['2026-12-15'];
  assert.equal(day.meals.length, 8);
  const kept = day.meals.filter((m) => m.thumb);
  assert.ok(kept.length >= 1 && kept.length < 8, `mantidas ${kept.length}`);
  assert.ok(kept.reduce((a, m) => a + m.thumb.length, 0) <= 163840);
});

test('miniatura: teto total preserva dias recentes, antiga perde a foto', () => {
  const days = {};
  for (let d = 1; d <= 20; d++) {
    const date = `2026-11-${String(d).padStart(2, '0')}`;
    days[date] = { meals: [{ id: 'm', type: 'jantar', items: ITEMS, thumb: thumb(30000) }], waterMl: 0 };
  }
  const clean = normalizeNutritionDays(days);
  assert.ok(clean['2026-11-20'].meals[0].thumb, 'dia mais recente mantém');
  assert.ok(!clean['2026-11-01'].meals[0].thumb, 'dia antigo perde a miniatura');
  assert.equal(clean['2026-11-01'].meals.length, 1, 'refeição antiga continua');
});

test('editar refeição: corrigir tipo (jantar→almoço) e itens recalcula o dia', () => {
  let days = addFoodMeal({}, '2026-12-15',
    { id: 'meal-1', type: 'jantar', items: ITEMS, thumb: thumb(2000) }, 'a');
  assert.equal(foodDayTotals(days['2026-12-15']).kcal, 495);
  days = updateFoodMeal(days, '2026-12-15', 'meal-1', {
    type: 'almoco',
    items: [{ name: 'Arroz branco cozido', grams: 100, kcal: 130, protein: 2.7, carbs: 28, fat: 0.3 }],
  }, 'b');
  const meal = days['2026-12-15'].meals[0];
  assert.equal(meal.type, 'almoco');
  assert.equal(meal.total.kcal, 130);
  assert.equal(foodDayTotals(days['2026-12-15']).kcal, 130);
  assert.ok(meal.thumb, 'miniatura preservada na edição');
  // Patch inválido não apaga a refeição.
  const after = updateFoodMeal(days, '2026-12-15', 'meal-1', { items: [] }, 'c');
  assert.equal(after['2026-12-15'].meals[0].total.kcal, 130);
  assert.deepEqual(plain(updateFoodMeal(days, '2026-12-15', 'nada', { type: 'jantar' }, 'c')),
    plain(days));
});

test('excluir refeição: some do dia, água fica; dia vazio some', () => {
  let days = addFoodMeal({}, '2026-12-15', { id: 'm1', type: 'jantar', items: ITEMS }, 'a');
  days['2026-12-15'].waterMl = 500;
  days = deleteFoodMeal(days, '2026-12-15', 'm1', 'b');
  assert.equal(days['2026-12-15'].meals.length, 0);
  assert.equal(days['2026-12-15'].waterMl, 500);
  let only = addFoodMeal({}, '2026-12-15', { id: 'm1', type: 'jantar', items: ITEMS }, 'a');
  only = deleteFoodMeal(only, '2026-12-15', 'm1', 'b');
  assert.deepEqual(plain(only), {});
});

test('renomear item: recálculo troca números, mantém nome digitado', () => {
  const items = [{ name: 'Crepioca', grams: 120, kcal: 250, protein: 8, carbs: 30, fat: 10 }];
  const next = applyFoodItemRecalc(items, 0,
    { name: 'Crepioca de tapioca com ovo', grams: 120, kcal: 210, protein: 11, carbs: 24, fat: 7 });
  assert.deepEqual(plain(next), [
    { name: 'Crepioca', grams: 120, kcal: 210, protein: 11, carbs: 24, fat: 7 },
  ]);
  // Recálculo inválido não mexe nos números (IA falhou → manual segue).
  assert.deepEqual(plain(applyFoodItemRecalc(items, 0, { name: 'X' })), items);
  assert.deepEqual(plain(applyFoodItemRecalc(items, 9,
    { name: 'Y', grams: 1, kcal: 1, protein: 1, carbs: 1, fat: 1 })), items);
});

test('texto → revisão: draft da análise, com e sem miniatura', () => {
  const analysis = {
    items: [{ name: 'Ovos mexidos', grams: 100, kcal: 155, protein: 13, carbs: 1, fat: 11 }],
    confidence: 0.8, assumptions: ['2 ovos grandes'],
  };
  const draft = foodDraftFromAnalysis(analysis, 'cafe-da-manha');
  assert.equal(draft.type, 'cafe-da-manha');
  assert.equal(draft.items[0].name, 'Ovos mexidos');
  assert.ok(!('thumb' in draft));
  const withThumb = foodDraftFromAnalysis(analysis, 'almoco', thumb(1500));
  assert.ok(withThumb.thumb);
  assert.equal(foodDraftFromAnalysis({ items: [] }, 'almoco'), null);
  assert.equal(foodDraftFromAnalysis(null, 'almoco'), null);
});

test('backend: validateInput aceita foto/texto/item, rejeita mistura e lixo', () => {
  const handler = require('../api/food/analyze.js');
  assert.equal(handler.validateInput({ text: '2 ovos mexidos' }).kind, 'text');
  assert.deepEqual(handler.validateInput({ item: { name: 'crepioca', grams: 120 } }).item,
    { name: 'crepioca', grams: 120 });
  assert.equal(handler.validateInput({ item: { name: 'crepioca' } }).item.grams, undefined);
  assert.equal(handler.validateInput({ text: 'x'.repeat(501) }).code, 'INVALID_TEXT');
  assert.equal(handler.validateInput({ text: 'ab' }).code, 'INVALID_TEXT');
  assert.equal(handler.validateInput({ item: { name: '' } }).code, 'INVALID_ITEM');
  assert.equal(handler.validateInput({ item: { name: 'x', grams: 99999 } }).code, 'INVALID_ITEM');
  assert.equal(handler.validateInput({ text: 'ovos', item: { name: 'ovo' } }).code, 'INVALID_INPUT');
  assert.equal(handler.validateInput({}).code, 'INVALID_INPUT');
});

test('guardas de UI: três entradas, detalhe, recálculo e privacidade nova', () => {
  assert.ok(html.includes('DESCREVER / DIGITAR'), 'terceira entrada ausente');
  assert.ok(html.includes('openFoodMealDetail(meal)'), 'refeição não abre detalhe');
  assert.ok(html.includes('renderFoodMealDetail'), 'detalhe ausente');
  assert.ok(html.includes('recalcFoodItem(container, idx)'), 'renomear não recalcula');
  assert.ok(html.includes('startFoodManualDraft'), 'lançamento manual ausente');
  assert.ok(html.includes('miniatura pequena'), 'texto de privacidade não atualizado');
  assert.ok(!html.includes('A foto não é guardada'), 'texto antigo de privacidade ficou');
});
