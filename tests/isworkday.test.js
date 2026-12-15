'use strict';
// Testes de isWorkDay() por escala — node puro, sem dependências.
// Função extraída VERBATIM de index.html (mesma técnica dos demais testes).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/function isWorkDay\(dateStr\) \{[\s\S]*?\n\}/);
assert.ok(m, 'não encontrei isWorkDay() em index.html');

function makeIsWorkDay(config) {
  const sandbox = { state: { config } };
  vm.createContext(sandbox);
  vm.runInContext(m[0], sandbox);
  return sandbox.isWorkDay;
}

// Semana de referência: seg 14/12/2026 .. dom 20/12/2026
const WEEK = [
  '2026-12-14', // seg
  '2026-12-15', // ter
  '2026-12-16', // qua
  '2026-12-17', // qui
  '2026-12-18', // sex
  '2026-12-19', // sáb
  '2026-12-20', // dom
];
const weekPattern = (fn) => WEEK.map((d) => fn(d));

test('5x2: seg–sex trabalho, sáb/dom folga (ignora scaleStart)', () => {
  const isWorkDay = makeIsWorkDay({ workSchedule: '5x2', scaleStart: '2026-12-14' });
  assert.deepEqual(weekPattern(isWorkDay), [true, true, true, true, true, false, false]);
});

test('6x1 removida: sem opção na UI e valor legado não vira seg–sáb', () => {
  // EC 141/2026: 6x1 proibida a partir de 16/12/2026 — opção fora do
  // onboarding/config; quem tinha salvo migra p/ custom (schema v2).
  assert.ok(!html.includes('value="6x1"'), 'option 6x1 ainda na config');
  assert.ok(!html.includes('data-val="6x1"'), 'chip 6x1 ainda no onboarding');
  const isWorkDay = makeIsWorkDay({ workSchedule: '6x1', scaleStart: '' });
  assert.deepEqual(weekPattern(isWorkDay), [true, true, false, false, false, false, false]);
});

test('custom: weekday em customWorkDays (strings, Dom=0)', () => {
  const isWorkDay = makeIsWorkDay({
    workSchedule: 'custom',
    customWorkDays: ['1', '3', '5', '0'], // seg, qua, sex, dom
  });
  assert.deepEqual(weekPattern(isWorkDay), [true, false, true, false, true, false, true]);
});

test('custom vazio: nenhum dia de trabalho', () => {
  const isWorkDay = makeIsWorkDay({ workSchedule: 'custom', customWorkDays: [] });
  assert.deepEqual(weekPattern(isWorkDay), [false, false, false, false, false, false, false]);
});

test('2x2: rotação atual intacta a partir de scaleStart (regressão)', () => {
  // scaleStart seg 14/12: trabalha seg/ter, folga qua/qui, trabalha sex/sáb, folga dom
  const isWorkDay = makeIsWorkDay({ workSchedule: '2x2', scaleStart: '2026-12-14' });
  assert.deepEqual(weekPattern(isWorkDay), [true, true, false, false, true, true, false]);
  // Antes do scaleStart a rotação continua coerente (fase negativa normalizada)
  assert.equal(isWorkDay('2026-12-13'), false);
  assert.equal(isWorkDay('2026-12-12'), false);
  assert.equal(isWorkDay('2026-12-11'), true);
});

test('12x36: dia sim/dia não a partir de scaleStart', () => {
  const isWorkDay = makeIsWorkDay({ workSchedule: '12x36', scaleStart: '2026-12-14' });
  assert.deepEqual(weekPattern(isWorkDay), [true, false, true, false, true, false, true]);
  assert.equal(isWorkDay('2026-12-13'), false);
});

test('sem escala: fallback atual (rotação 2x2 com scaleStart; seg/ter sem)', () => {
  const comStart = makeIsWorkDay({ workSchedule: '', scaleStart: '2026-12-14' });
  assert.deepEqual(weekPattern(comStart), [true, true, false, false, true, true, false]);
  const semStart = makeIsWorkDay({ workSchedule: '', scaleStart: '' });
  assert.deepEqual(weekPattern(semStart), [true, true, false, false, false, false, false]);
});

test('2x2/12x36 sem scaleStart: fallback seg/ter', () => {
  for (const workSchedule of ['2x2', '12x36']) {
    const isWorkDay = makeIsWorkDay({ workSchedule, scaleStart: '' });
    assert.deepEqual(weekPattern(isWorkDay), [true, true, false, false, false, false, false]);
  }
});
