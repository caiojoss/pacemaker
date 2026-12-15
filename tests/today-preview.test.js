'use strict';
// Testes do preview do dia (home feed, fase 1) — node puro, sem dependências.
// buildTodayPreview() extraída VERBATIM de index.html (mesma técnica dos demais testes).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/function buildTodayPreview\(workouts, dateStr\) \{[\s\S]*?\n\}/);
assert.ok(m, 'não encontrei buildTodayPreview() em index.html');

const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(m[0], sandbox);
const buildTodayPreview = sandbox.buildTodayPreview;

// Semana de referência: seg 14/12/2026 .. dom 20/12/2026
const plan = [
  { date: '2026-12-14', type: 'z2', dist: 5, planned: true },
  { date: '2026-12-14', type: 'strength', planned: true },
  { date: '2026-12-17', type: 'z2', dist: 6, planned: true },
  { date: '2026-12-19', type: 'long', dist: 8, planned: true },
];

test('dia com treino planejado: kind workout com as sessões de hoje', () => {
  const r = buildTodayPreview(plan, '2026-12-14');
  assert.equal(r.kind, 'workout');
  assert.equal(r.planned.length, 2);
  assert.equal(r.completed.length, 0);
});

test('treino já feito hoje conta como workout (completed)', () => {
  const r = buildTodayPreview(
    [...plan, { date: '2026-12-15', type: 'strength', duration: 50 }],
    '2026-12-15',
  );
  assert.equal(r.kind, 'workout');
  assert.equal(r.completed.length, 1);
});

test('descanso: plano na semana e nenhuma sessão hoje', () => {
  const r = buildTodayPreview(plan, '2026-12-16'); // qua, sem sessão
  assert.equal(r.kind, 'rest');
  assert.equal(r.planned.length, 0);
});

test('descanso explícito registrado no plano', () => {
  const r = buildTodayPreview([{ date: '2026-12-16', type: 'rest', planned: true }], '2026-12-16');
  assert.equal(r.kind, 'rest');
});

test('sem plano: nenhum registro na semana', () => {
  assert.equal(buildTodayPreview([], '2026-12-14').kind, 'none');
  assert.equal(buildTodayPreview(null, '2026-12-14').kind, 'none');
  // plano só na semana seguinte não transforma hoje em descanso
  const nextWeek = [{ date: '2026-12-21', type: 'z2', dist: 5, planned: true }];
  assert.equal(buildTodayPreview(nextWeek, '2026-12-14').kind, 'none');
});

test('treino perdido hoje não vira preview de treino', () => {
  const r = buildTodayPreview(
    [...plan, { date: '2026-12-16', type: 'z2', dist: 5, missed: true }],
    '2026-12-16',
  );
  assert.equal(r.kind, 'rest');
});

test('home tem preview do dia e cards Ritmo/Food/Health honestos', () => {
  assert.match(html, /id="db-today-card"/);
  assert.match(html, /<em>ritmo<\/em>/);
  assert.match(html, /<em>food<\/em>/);
  assert.match(html, /<em>health<\/em>/);
  // Food segue "em breve" (fase própria); Health virou check-in na fase 2
  assert.equal((html.match(/EM BREVE/g) || []).length, 1);
  assert.match(html, /id="db-health-card"/);
  // Ritmo leva ao Coach existente
  assert.match(html, /db-v2-feed-card" onclick="goTo\('sec-coach'\)"/);
});
