'use strict';
// Testes da tela do Food (home feed, fase 3) — node puro, sem dependências.
// Funções puras extraídas VERBATIM de index.html (mesma técnica dos demais testes).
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

const sandbox = {};
vm.createContext(sandbox);
const thumbConsts = html.match(/const FOOD_THUMB_MAX_CHARS[\s\S]*?FOOD_THUMB_TOTAL_MAX_CHARS = \d+;/)[0];
vm.runInContext(
  [
    thumbConsts,
    extract('isValidFoodThumb'),
    extract('foodMealTypeForHour'),
    extract('normalizeFoodItems'),
    extract('foodItemsTotal'),
    extract('normalizeNutritionDays'),
    extract('foodDayTotals'),
    extract('addFoodMeal'),
    extract('addFoodWater'),
  ].join('\n'),
  sandbox,
);
const {
  foodMealTypeForHour, normalizeFoodItems, foodItemsTotal,
  normalizeNutritionDays, foodDayTotals, addFoodMeal, addFoodWater,
} = sandbox;
const plain = (x) => JSON.parse(JSON.stringify(x));

const ITEMS = [
  { name: 'Peito de frango grelhado', grams: 100, kcal: 165, protein: 31, carbs: 0, fat: 3.6 },
  { name: 'Batata doce cozida', grams: 80, kcal: 70, protein: 1.3, carbs: 16, fat: 0.1 },
  { name: 'Brócolis', grams: 50, kcal: 17, protein: 1.4, carbs: 3.5, fat: 0.2 },
];

test('pré-seleção de refeição pelo horário', () => {
  assert.equal(foodMealTypeForHour(7), 'cafe-da-manha');
  assert.equal(foodMealTypeForHour(10.5), 'lanche-da-manha');
  assert.equal(foodMealTypeForHour(12.5), 'almoco');
  assert.equal(foodMealTypeForHour(16), 'lanche-da-tarde');
  assert.equal(foodMealTypeForHour(19.5), 'jantar');
  assert.equal(foodMealTypeForHour(2), 'outra');
  assert.equal(foodMealTypeForHour(NaN), 'outra');
});

test('edição de item recalcula o total da revisão', () => {
  const edited = plain(ITEMS);
  edited[0].grams = 150; edited[0].kcal = 248; edited[0].protein = 46.5;
  const total = foodItemsTotal(edited);
  assert.equal(total.kcal, 335);
  assert.equal(total.protein, 49.2);
  // Excluir item também recalcula.
  assert.equal(foodItemsTotal(edited.slice(1)).kcal, 87);
});

test('salvar refeição confirmada: total somado dos itens, foto cheia não entra', () => {
  const days = addFoodMeal({}, '2026-12-15', {
    id: 'meal-1', type: 'jantar', items: ITEMS,
    confidence: 0.9, assumptions: ['Frango sem óleo'],
    photo: 'base64-que-nao-pode-ser-guardado',
  }, '2026-12-15T22:00:00.000Z');
  const meal = days['2026-12-15'].meals[0];
  assert.equal(meal.total.kcal, 252);
  assert.equal(meal.confidence, 0.9);
  assert.deepEqual(plain(meal.assumptions), ['Frango sem óleo']);
  assert.equal(meal.createdAt, '2026-12-15T22:00:00.000Z');
  assert.ok(!('photo' in meal), 'foto cheia nunca é persistida (só miniatura validada)');
});

test('descartar/inválido não salva: refeição sem itens é ignorada', () => {
  assert.deepEqual(plain(addFoodMeal({}, '2026-12-15', { type: 'almoco', items: [] }, 'x')), {});
  assert.deepEqual(plain(addFoodMeal({}, 'data-errada', { type: 'almoco', items: ITEMS }, 'x')), {});
  const before = addFoodMeal({}, '2026-12-15', { type: 'almoco', items: ITEMS }, 'x');
  const after = addFoodMeal(before, '2026-12-15', { type: 'almoco', items: [{ name: 'X' }] }, 'y');
  assert.equal(after['2026-12-15'].meals.length, 1);
});

test('normalização descarta lixo e valores fora dos tetos', () => {
  const items = normalizeFoodItems([
    ...ITEMS,
    { name: 'Absurdo', grams: 99999, kcal: 10, protein: 1, carbs: 1, fat: 1 },
    { name: '', grams: 10, kcal: 10, protein: 1, carbs: 1, fat: 1 },
    'lixo', null,
  ]);
  assert.equal(items.length, 3);
  const days = normalizeNutritionDays({
    '2026-12-15': { meals: [{ type: 'brunch', items: ITEMS }], waterMl: 999999 },
    '15/12/2026': { meals: [{ type: 'almoco', items: ITEMS }], waterMl: 0 },
    '2026-12-14': 'lixo',
  });
  assert.deepEqual(Object.keys(days), ['2026-12-15']);
  assert.equal(days['2026-12-15'].meals[0].type, 'outra'); // tipo desconhecido vira outra
  assert.equal(days['2026-12-15'].waterMl, 10000); // teto de hidratação
});

test('total do dia soma refeições e hidratação', () => {
  let days = addFoodMeal({}, '2026-12-15', { type: 'almoco', items: ITEMS }, 'a');
  days = addFoodMeal(days, '2026-12-15', { type: 'jantar', items: ITEMS }, 'b');
  days = addFoodWater(days, '2026-12-15', 250, 'c');
  days = addFoodWater(days, '2026-12-15', 250, 'd');
  const totals = foodDayTotals(days['2026-12-15']);
  assert.equal(totals.kcal, 504);
  assert.equal(totals.meals, 2);
  assert.equal(totals.waterMl, 500);
  assert.deepEqual(plain(foodDayTotals(null)),
    { grams: 0, kcal: 0, protein: 0, carbs: 0, fat: 0, waterMl: 0, meals: 0 });
});

test('guarda: card Food ativo, endpoint e compressão presentes', () => {
  assert.ok(html.includes('onclick="toggleFood()"'), 'card Food não abre o painel');
  assert.ok(!html.includes('<em>food</em></span>\n              <span class="db-v2-feed-desc">Registre refeições e acompanhe sua alimentação.</span>\n              <span class="db-v2-feed-tag">EM BREVE</span>'),
    'card Food ainda está EM BREVE');
  assert.ok(html.includes("fetch('/api/food/analyze'"), 'UI não chama o backend do #94');
  assert.ok(html.includes('foodTargetSize(decoded.width, decoded.height, 1024)'), 'compressão ≤1024px ausente');
  assert.ok(html.includes('nutritionDays: normalizeNutritionDays(state.nutritionDays)'),
    'nutritionDays fora do payload de sync');
});
