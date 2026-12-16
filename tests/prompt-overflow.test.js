'use strict';
// Regressão: Coach retornava "systemPrompt excede 8000 caracteres" em
// produção (11/12/2026). Causa: o prompt base cresceu (conhecimento do
// app + planejados + calendário) e passou de 7.800 sozinho — o orçamento
// dinâmico da memória ficava negativo e, mesmo sem memória, estourava os
// 8.000 do proxy. Campos de perfil sem teto agravavam.
// Garantia: buildSystemPrompt() NUNCA passa de 7.800, em qualquer estado.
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
  extract(/const COACH_MEMORY_MAX_FACTS[\s\S]*?function buildCoachMemoryBlock\(budget\) \{[\s\S]*?\n\}/, 'Coach Memory'),
];

function makeSandbox({ profile, strategy, memory, planned = 14, recent = 10 }) {
  const workouts = [];
  for (let i = 0; i < planned; i++) {
    workouts.push({ date: `2026-12-${Math.min(20, 11 + i)}`, type: 'long', dist: 32, planned: true });
  }
  for (let i = 0; i < recent; i++) {
    workouts.push({
      date: `2026-12-${String(10 - i).padStart(2, '0')}`, type: 'interval', dist: 12.5,
      pace: '4:30', hr: 175, rpe: 9, fatigue: 5, planned: false,
    });
  }
  const sandbox = {
    console,
    state: {
      athleteProfile: profile,
      config: { goalType: 'marathon', raceName: 'Nike SP City Marathon 2027', raceDate: '2027-07-25', workSchedule: '2x2' },
      workouts,
      aiStrategy: strategy,
      coachMemory: memory,
    },
    typeLabel: (t) => ({ z2: 'Corrida Z2', long: 'Longão', strength: 'Musculação', interval: 'Intervalado' }[t] || t),
    isWorkDay: () => true,
    getWeeklyTarget: () => ({ targetKm: 55 }),
    secsToPaceStr: () => '5:36',
    secToTime: () => '3h59',
    buildCoachContext: () => ({
      athleteName: 'Caio Novaes', days: 226, wkm: '11.1', adh: 58,
      fatigueTrend: '2.0', rpeTrend: '5.0',
      history8w: Array.from({ length: 8 }, (_, i) => ({
        label: `${i + 1}/12`, km: 45.5, adherence: 88, longDist: 28, pace: 336,
      })),
      weekScheduleText: Array.from({ length: 7 }, (_, i) => `${11 + i}/12/2026 (Sexta-feira) — TRABALHO`).join('\n'),
      goalDistanceKm: 42.2, pred: 14340,
      targetPaceInfo: { targetLabel: 'sub 4h', targetPaceStr: '5:36' },
    }),
  };
  vm.createContext(sandbox);
  for (const src of sources) vm.runInContext(src, sandbox);
  sandbox.today = () => '2026-12-11';
  return sandbox;
}

const FULL_MEMORY = {
  summary: 'R'.repeat(1500),
  facts: Array.from({ length: 30 }, (_, i) => ({ text: `fato ${i} ${'x'.repeat(290)}`, source: 'chat', createdAt: '' })),
  updatedAt: '', version: 1,
};
const RICH_PROFILE = {
  goal: 'Completar a SP City Marathon 2027 abaixo de 4 horas, pace alvo 5:36/km, sem quebrar no muro dos 30km',
  doesStrength: true, strengthPref: 'Superior/Inferior 2x por semana', longRunPref: 32,
  injuryHistory: 'Histórico de canelite na perna direita em 2025, dor ocasional no joelho esquerdo em descidas, fascite plantar tratada com fisioterapia e palmilha.',
  notes: 'Trabalho em escala 2x2 na expedição, em pé o dia todo. Prefiro treinar de manhã nos dias de folga e à noite nos de trabalho. Não gosto de correr na chuva forte. Academia no condomínio. Sábado longão, domingo livre pra igreja e família.',
};
const STRATEGY = {
  generatedAt: '2026-12-01', weeklyVolume: 45, sessions: 6, longRun: 28,
  rationale: 'Estratégia progressiva de 30 semanas: base, construção, pico e taper, aumento máximo de 10% no volume semanal, longão até 32km, qualidade em dias de folga e musculação de manutenção 2x/semana focada em posterior e panturrilha.',
};

test('prompt máximo realista (memória cheia + 14 planejados + perfil rico) ≤ 7.800', () => {
  const s = makeSandbox({ profile: RICH_PROFILE, strategy: STRATEGY, memory: FULL_MEMORY });
  const prompt = s.buildSystemPrompt();
  assert.ok(prompt.length <= 7800, `prompt com ${prompt.length} chars estoura 7.800`);
  // Núcleo nunca cortado:
  assert.match(prompt, /HOJE: sexta-feira, 11\/12\/2026/);
  assert.match(prompt, /TREINOS JÁ PLANEJADOS NO PLANNER/);
  assert.match(prompt, /NUNCA sugira uma sessão nova em dia que já tem treino planejado/);
  assert.match(prompt, /PLANO DE TREINO \(formato obrigatório\)/);
  assert.match(prompt, /SEGURANÇA/);
  // Memória continua presente (encolhida, não eliminada à toa):
  assert.match(prompt, /MEMÓRIA DO COACH/);
});

test('prompt extremo (campos gigantes sem teto) continua ≤ 7.800', () => {
  const s = makeSandbox({
    profile: {
      goal: 'g'.repeat(3000), doesStrength: true, strengthPref: 's'.repeat(1000),
      longRunPref: 32, injuryHistory: 'i'.repeat(5000), notes: 'n'.repeat(8000),
    },
    strategy: { ...STRATEGY, rationale: 'r'.repeat(5000) },
    memory: FULL_MEMORY,
  });
  const prompt = s.buildSystemPrompt();
  assert.ok(prompt.length <= 7800, `prompt com ${prompt.length} chars estoura 7.800`);
  assert.match(prompt, /HOJE: sexta-feira, 11\/12\/2026/);
  assert.match(prompt, /PLANO DE TREINO \(formato obrigatório\)/);
});

test('prompt normal com folga mantém todos os blocos (sem corte desnecessário)', () => {
  const s = makeSandbox({
    profile: { goal: 'Maratona sub 4h', doesStrength: true, strengthPref: 'Superior/Inferior', longRunPref: 28, injuryHistory: '', notes: '' },
    strategy: null,
    memory: { summary: '', facts: [], updatedAt: '', version: 1 },
    planned: 2, recent: 3,
  });
  const prompt = s.buildSystemPrompt();
  assert.ok(prompt.length <= 7800);
  assert.match(prompt, /CONHECIMENTO SOBRE O APP PACEMAKER/);
  assert.match(prompt, /CONTEXTO DE EVOLUÇÃO/);
  assert.match(prompt, /ÚLTIMOS 3 TREINOS/);
});
