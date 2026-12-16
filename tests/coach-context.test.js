'use strict';
// Testes do contexto do Coach — data explícita, sessões planejadas no
// prompt e mapeamento de erro do proxy. Funções extraídas VERBATIM de
// index.html (mesma técnica dos demais testes); dependências pesadas
// (buildCoachContext etc.) são stubs controlados.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const proxySrc = fs.readFileSync(path.join(__dirname, '..', 'api', 'gemini', 'generate.js'), 'utf8').replace(/\r\n/g, '\n');

function extract(pattern, label) {
  const m = html.match(pattern);
  assert.ok(m, `não encontrei ${label} em index.html`);
  return m[0];
}

const sources = [
  extract(/function today\(now\) \{[^\n]*\}/, 'today()'),
  extract(/function weekStart\(d\) \{[\s\S]*?\n\}/, 'weekStart()'),
  extract(/const COACH_DAY_NAMES = \[[^\]]*\];/, 'COACH_DAY_NAMES'),
  extract(/function addDaysStr\(dateStr, n\) \{[\s\S]*?\n\}/, 'addDaysStr()'),
  extract(/const COACH_WEEKDAY_NAMES = \[[^\]]*\];/, 'COACH_WEEKDAY_NAMES'),
  extract(/function coachWeekdayName\(dateStr\) \{[\s\S]*?\n\}/, 'coachWeekdayName()'),
  extract(/function formatDateBR\(dateStr\) \{[\s\S]*?\n\}/, 'formatDateBR()'),
  extract(/function buildTodayLine\(todayStr, isWork\) \{[\s\S]*?\n\}/, 'buildTodayLine()'),
  extract(/function buildPlannedSessionsBlock\(workouts, todayStr, endStr\) \{[\s\S]*?\n\}/, 'buildPlannedSessionsBlock()'),
  extract(/function normalizeHealthCheckins\([\s\S]*?\n\}/, 'normalizeHealthCheckins()'),
  extract(/function healthHistoryList\([\s\S]*?\n\}/, 'healthHistoryList()'),
  extract(/function buildHealthCoachBlock\([\s\S]*?\n\}/, 'buildHealthCoachBlock()'),
  html.match(/const FOOD_THUMB_MAX_CHARS[\s\S]*?FOOD_THUMB_TOTAL_MAX_CHARS = \d+;/)[0],
  extract(/function isValidFoodThumb\([\s\S]*?\n\}/, 'isValidFoodThumb()'),
  extract(/function normalizeFoodItems\([\s\S]*?\n\}/, 'normalizeFoodItems()'),
  extract(/function foodItemsTotal\([\s\S]*?\n\}/, 'foodItemsTotal()'),
  extract(/function normalizeNutritionDays\([\s\S]*?\n\}/, 'normalizeNutritionDays()'),
  extract(/function foodDayTotals\([\s\S]*?\n\}/, 'foodDayTotals()'),
  extract(/function normalizeNutritionGoal\([\s\S]*?\n\}/, 'normalizeNutritionGoal()'),
  extract(/function nutritionHistoryStats\([\s\S]*?\n\}/, 'nutritionHistoryStats()'),
  extract(/function buildNutritionCoachBlock\([\s\S]*?\n\}/, 'buildNutritionCoachBlock()'),
  extract(/function buildSystemPrompt\(\) \{[\s\S]*?\n\}/, 'buildSystemPrompt()'),
];

function makeSandbox() {
  const sandbox = {
    console,
    state: {
      athleteProfile: { goal: 'Maratona sub 4h' },
      config: { goalType: 'marathon', raceName: 'SP City Marathon', raceDate: '2027-07-25', workSchedule: '2x2' },
      workouts: [
        { date: '2026-12-09', type: 'z2', dist: 6, planned: false },
        { date: '2026-12-10', type: 'long', dist: 10, planned: true }, // passado: fora
        { date: '2026-12-12', type: 'long', dist: 8, planned: true },
        { date: '2026-12-14', type: 'z2', dist: 5, planned: true },
        { date: '2026-12-30', type: 'long', dist: 20, planned: true }, // além da próxima semana: fora
      ],
    },
    typeLabel: (t) => ({ z2: 'Z2', long: 'Longão', strength: 'Musculação' }[t] || t),
    isWorkDay: (d) => d === '2026-12-11',
    getWeeklyTarget: () => ({ targetKm: 19, persisted: true }),
    secsToPaceStr: () => '5:36',
    secToTime: () => '3h59',
    // Simula o bloco de memória ocupando todo o orçamento oferecido.
    buildCoachMemoryBlock: (budget) => 'M'.repeat(Math.max(0, Math.min(2000, Math.floor(budget) || 0))),
    buildCoachContext: () => ({
      athleteName: 'Caio', days: 226, wkm: '11.1', adh: 58,
      fatigueTrend: '2.0', rpeTrend: '5.0',
      history8w: Array.from({ length: 8 }, (_, i) => ({
        label: `${i + 1}/12`, km: 10, adherence: i === 6 ? 2 : 58, longDist: 8, pace: 336,
      })),
      weekScheduleText: '11/12/2026 (Sexta) — TRABALHO',
      goalDistanceKm: 42.2, pred: 14340, targetPaceInfo: null,
    }),
  };
  vm.createContext(sandbox);
  for (const src of sources) vm.runInContext(src, sandbox);
  return sandbox;
}

test('today(): America/Sao_Paulo, independente do fuso do aparelho', () => {
  const { today } = makeSandbox();
  // 22h30 BRT de 11/12 — em UTC já é 12/12 (bug antigo: app vivia amanhã).
  assert.equal(today(new Date('2026-12-12T01:30:00Z')), '2026-12-11');
  assert.equal(today(new Date('2026-12-12T02:59:00Z')), '2026-12-11');
  assert.equal(today(new Date('2026-12-12T03:00:00Z')), '2026-12-12');
  assert.equal(today(new Date('2026-12-11T13:25:00Z')), '2026-12-11');
});

test('coachWeekdayName/formatDateBR: 11/12/2026 é sexta-feira', () => {
  const s = makeSandbox();
  assert.equal(s.coachWeekdayName('2026-12-11'), 'sexta-feira');
  assert.equal(s.coachWeekdayName('2026-12-12'), 'sábado');
  assert.equal(s.coachWeekdayName('2026-12-13'), 'domingo');
  assert.equal(s.formatDateBR('2026-12-11'), '11/12/2026');
});

test('buildPlannedSessionsBlock: só planejados de hoje até o fim da próxima semana', () => {
  const s = makeSandbox();
  const block = s.buildPlannedSessionsBlock(s.state.workouts, '2026-12-11', '2026-12-20');
  assert.match(block, /- 12\/12\/2026 \(sábado\) — Longão 8km/);
  assert.match(block, /- 14\/12\/2026 \(segunda-feira\) — Z2 5km/);
  assert.doesNotMatch(block, /10\/12|30\/12/);
});

test('buildPlannedSessionsBlock: vazio e teto de 14 linhas', () => {
  const s = makeSandbox();
  assert.match(s.buildPlannedSessionsBlock([], '2026-12-11', '2026-12-20'), /Nenhum treino planejado/);
  const many = Array.from({ length: 30 }, (_, i) => ({
    date: `2026-12-${String(11 + (i % 10)).padStart(2, '0')}`, type: 'z2', dist: 5, planned: true,
  }));
  const block = s.buildPlannedSessionsBlock(many, '2026-12-11', '2026-12-20');
  assert.equal(block.split('\n').length, 14);
});

test('buildSystemPrompt: HOJE explícito, planejados e anti-duplicação', () => {
  const s = makeSandbox();
  s.today = () => '2026-12-11';
  const prompt = s.buildSystemPrompt();
  assert.match(prompt, /HOJE: sexta-feira, 11\/12\/2026 \(2026-12-11\) — dia de TRABALHO/);
  assert.match(prompt, /ignore qualquer data implícita em mensagens antigas/);
  assert.match(prompt, /TREINOS JÁ PLANEJADOS NO PLANNER/);
  assert.match(prompt, /12\/12\/2026 \(sábado\) — Longão 8km/);
  assert.match(prompt, /NUNCA sugira uma sessão nova em dia que já tem treino planejado/);
  assert.match(prompt, /Aderência da semana atual: 58%/);
});

test('buildSystemPrompt: total dentro do teto do proxy (8.000) mesmo com memória cheia', () => {
  const s = makeSandbox();
  s.today = () => '2026-12-11';
  const prompt = s.buildSystemPrompt();
  assert.ok(prompt.length <= 7800, `prompt com ${prompt.length} chars estoura o orçamento de 7.800`);
});

test('erro do Coach: alta demanda só para indisponibilidade do provedor', () => {
  // Proxy distingue as causas de 502 com code.
  assert.match(proxySrc, /code: 'UPSTREAM_UNAVAILABLE'/);
  assert.match(proxySrc, /code: 'UPSTREAM_INVALID'/);
  assert.match(proxySrc, /geminiRes\.status >= 500 \? 'UPSTREAM_UNAVAILABLE'/);
  // Front: resposta inválida tem mensagem própria; limite diário (429)
  // continua mostrando a mensagem do servidor, sem virar "alta demanda".
  assert.match(html, /code === 'UPSTREAM_INVALID'/);
  assert.match(html, /O Coach retornou uma resposta inválida/);
  assert.match(html, /res\.status === 429\) \{\n\s+\/\/ 429 do proxy = limite diário/);
});

test('header do Coach: aderência rotulada por semana', () => {
  assert.match(html, /Semana atual: \$\{c\.wkm\}km executados \(aderência/);
  assert.match(html, /Semana passada: \$\{lastWeek\.km\}km \(aderência \$\{lastWeek\.adherence\}%\)/);
});
