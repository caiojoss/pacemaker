'use strict';
// Issue #21 — lógica pura crítica de treino, extraída VERBATIM de
// index.html (padrão do repo): pace, Race IQ (previsão/pace-alvo),
// Zone Engine (readiness + zonas), tendência/fase do longão e metas
// do onboarding. Sem mudar contrato nem comportamento do app — se a
// matemática mudar, estes testes são o alarme.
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
  extract(/function paceToSec\(p\) \{[\s\S]*?\n\}/, 'paceToSec'),
  extract(/function secToPace\(s\) \{[^\n]*\}/, 'secToPace'),
  extract(/function secToTime\(s\) \{[^\n]*\}/, 'secToTime'),
  extract(/function isCompleted\(w\) \{[^\n]*\}/, 'isCompleted'),
  extract(/const GOAL_DISTANCE_KM = \{[\s\S]*?\n\};/, 'GOAL_DISTANCE_KM'),
  extract(/function getGoalDistanceKm\(goalType\) \{[\s\S]*?\n\}/, 'getGoalDistanceKm'),
  extract(/function parseTargetTimeToSec\(str\) \{[\s\S]*?\n\}/, 'parseTargetTimeToSec'),
  extract(/function predictRaceTime\(distanceKm\) \{[\s\S]*?\n\}/, 'predictRaceTime'),
  extract(/function getTargetPaceInfo\(\) \{[\s\S]*?\n\}/, 'getTargetPaceInfo'),
  extract(/function getZoneReadiness\(\) \{[\s\S]*?\n\}/, 'getZoneReadiness'),
  extract(/function getTrainingZones\(\) \{[\s\S]*?\n\}/, 'getTrainingZones'),
  extract(/const LONG_RUN_ENGINE_PARAMS = \{[\s\S]*?\n\};/, 'LONG_RUN_ENGINE_PARAMS'),
  extract(/function median\(arr\) \{[\s\S]*?\n\}/, 'median'),
  extract(/function classificarTendenciaLongao\([\s\S]*?\n\}/, 'classificarTendenciaLongao'),
  extract(/function classificarFaseLongao\([\s\S]*?\n\}/, 'classificarFaseLongao'),
  extract(/const ONBOARDING_HIGH_VOLUME_KM = \d+;/, 'ONBOARDING_HIGH_VOLUME_KM'),
  extract(/const ONBOARDING_BEGINNER_START_KM = \d+;/, 'ONBOARDING_BEGINNER_START_KM'),
  extract(/function isTimeBlockStart\(data\) \{[\s\S]*?\n\}/, 'isTimeBlockStart'),
  extract(/function calcWeekGoalFromProfile\(data\) \{[\s\S]*?\n\}/, 'calcWeekGoalFromProfile'),
  extract(/function calcOnboardingLongRunKm\(weekKm\) \{[\s\S]*?\n\}/, 'calcOnboardingLongRunKm'),
  extract(/function calcMonthGoalFromWeek\(weekKm\) \{[\s\S]*?\n\}/, 'calcMonthGoalFromWeek'),
];
const sandbox = { console, state: { workouts: [], config: {}, athleteProfile: {} } };
vm.createContext(sandbox);
for (const src of sources) vm.runInContext(src, sandbox);
const {
  paceToSec, secToPace, secToTime, getGoalDistanceKm, parseTargetTimeToSec,
  predictRaceTime, getTargetPaceInfo, getZoneReadiness, getTrainingZones,
  median, classificarTendenciaLongao, classificarFaseLongao,
  calcWeekGoalFromProfile, calcOnboardingLongRunKm, calcMonthGoalFromWeek,
} = sandbox;

function setWorkouts(list) { sandbox.state.workouts = list; }
const run = (over = {}) => ({ type: 'z2', date: '2026-12-01', dist: 6, pace: '6:00', ...over });

// ── pace ──────────────────────────────────────────────────────────────
test('paceToSec/secToPace: ida e volta e entradas inválidas', () => {
  assert.equal(paceToSec('5:36'), 336);
  assert.equal(paceToSec(''), 0);
  assert.equal(paceToSec(null), 0);
  assert.equal(paceToSec('sem-dois-pontos'), 0);
  assert.equal(secToPace(336), '5:36');
  assert.equal(secToPace(0), '--');
  assert.equal(secToTime(4 * 3600 - 120), '3h58');
});

// ── Race IQ ───────────────────────────────────────────────────────────
test('getGoalDistanceKm: distâncias, saúde=null, desconhecido=maratona (legado)', () => {
  assert.equal(getGoalDistanceKm('marathon'), 42.195);
  assert.equal(getGoalDistanceKm('half'), 21.0975);
  assert.equal(getGoalDistanceKm('10k'), 10);
  assert.equal(getGoalDistanceKm('health'), null);
  assert.equal(getGoalDistanceKm(''), 42.195);
  assert.equal(getGoalDistanceKm(undefined), 42.195);
});

test('parseTargetTimeToSec: formatos reais de meta', () => {
  assert.equal(parseTargetTimeToSec('sub 4h'), 4 * 3600);
  assert.equal(parseTargetTimeToSec('3h45'), 3 * 3600 + 45 * 60);
  assert.equal(parseTargetTimeToSec('1:45'), 3600 + 45 * 60);
  assert.equal(parseTargetTimeToSec('Sub 45min'), 45 * 60);
  assert.equal(parseTargetTimeToSec(''), 4 * 3600 - 120); // fallback histórico
});

test('predictRaceTime: Riegel simplificado sobre os 4 longões recentes', () => {
  setWorkouts([
    run({ type: 'long', date: '2026-11-01', dist: 20, pace: '9:00' }), // antigo, fora dos 4
    run({ type: 'long', date: '2026-11-08', dist: 22, pace: '6:00' }),
    run({ type: 'long', date: '2026-11-15', dist: 24, pace: '6:00' }),
    run({ type: 'long', date: '2026-11-22', dist: 26, pace: '6:00' }),
    run({ type: 'long', date: '2026-11-29', dist: 28, pace: '6:00' }),
    run({ type: 'long', date: '2026-12-06', dist: 30, pace: '6:00', planned: true }), // planejado não conta
  ]);
  // média 360s × 1.055 × 42.195 ≈ 16022s
  assert.equal(predictRaceTime(42.195), Math.round(360 * 1.055 * 42.195));
  assert.equal(predictRaceTime(10), Math.round(360 * 1.055 * 10));
  assert.equal(predictRaceTime(null), 0);
  setWorkouts([]);
  assert.equal(predictRaceTime(42.195), 0);
});

test('getTargetPaceInfo: sub-4h maratona = 5:41/km; sem meta/saúde = null', () => {
  sandbox.state.config = { goalType: 'marathon' };
  sandbox.state.athleteProfile = { targetTime: 'sub 4h' };
  const info = getTargetPaceInfo();
  assert.equal(info.goalDistanceKm, 42.195);
  assert.equal(info.targetPaceStr, secToPace(Math.round(4 * 3600 / 42.195)));
  sandbox.state.athleteProfile = {};
  assert.equal(getTargetPaceInfo(), null);
  sandbox.state.config = { goalType: 'health' };
  sandbox.state.athleteProfile = { targetTime: 'sub 4h' };
  assert.equal(getTargetPaceInfo(), null);
});

// ── Zone Engine ───────────────────────────────────────────────────────
test('getZoneReadiness: gates mínimo/padrão e filtros de pace válido', () => {
  setWorkouts([]);
  let zr = getZoneReadiness();
  assert.equal(zr.hasMinimum, false);
  assert.equal(zr.runsWithPace, 0);
  assert.ok(zr.missing.length >= 1);

  // 10 corridas com pace (3 longões) = padrão; pace absurdo não conta
  const list = [];
  for (let i = 0; i < 7; i++) list.push(run({ date: `2026-11-${10 + i}` }));
  for (let i = 0; i < 3; i++) list.push(run({ type: 'long', dist: 18, date: `2026-11-${20 + i}` }));
  list.push(run({ pace: '2:00' }));   // rápido demais p/ ser real
  list.push(run({ pace: '20:00' }));  // lento demais
  list.push(run({ planned: true }));   // planejado não conta
  setWorkouts(list);
  zr = getZoneReadiness();
  assert.equal(zr.hasMinimum, true);
  assert.equal(zr.hasStandard, true);
  assert.equal(zr.paceStandard, true);
  assert.equal(zr.longRunCount, 3);
});

test('getTrainingZones: Z2 calibrada por longões, Z4 nunca, sem dados = uncalibrated', () => {
  setWorkouts([]);
  let zones = getTrainingZones();
  assert.equal(zones.z1.status, 'uncalibrated');
  assert.equal(zones.z2.status, 'uncalibrated');
  assert.equal(zones.z4.status, 'uncalibrated');

  const list = [];
  for (let i = 0; i < 7; i++) list.push(run({ date: `2026-11-${10 + i}` }));
  // 3 longões a 6:00 → mediana 360
  for (let i = 0; i < 3; i++) list.push(run({ type: 'long', dist: 18, pace: '6:00', date: `2026-11-${20 + i}` }));
  setWorkouts(list);
  zones = getTrainingZones();
  assert.equal(zones.z2.status, 'calibrated');
  assert.equal(zones.z2.paceSec, 360);
  assert.equal(zones.z2.method, 'mediana');
  assert.equal(zones.z3.status, 'uncalibrated'); // sem tempo/progressivo
});

// ── Longão: tendência e fase ──────────────────────────────────────────
test('median e classificação de tendência do longão', () => {
  assert.equal(median([]), null);
  assert.equal(median([10, 20]), 15);
  assert.equal(median([30, 10, 20]), 20);
  assert.equal(classificarTendenciaLongao([20]), 'insuficiente');
  assert.equal(classificarTendenciaLongao([20, 22]), 'subindo');   // +10%
  assert.equal(classificarTendenciaLongao([20, 17]), 'caindo');    // -15%
  assert.equal(classificarTendenciaLongao([20, 20.5]), 'estável'); // +2,5%
});

test('classificarFaseLongao: limiares taper/específica/build/base', () => {
  assert.equal(classificarFaseLongao(14), 'taper');
  assert.equal(classificarFaseLongao(15), 'específica');
  assert.equal(classificarFaseLongao(28), 'específica');
  assert.equal(classificarFaseLongao(56), 'build');
  assert.equal(classificarFaseLongao(57), 'base');
  assert.equal(classificarFaseLongao(null), 'base');
  assert.equal(classificarFaseLongao('--'), 'base');
});

// ── Onboarding: metas ─────────────────────────────────────────────────
test('calcWeekGoalFromProfile: regras, teto pelo volume atual e iniciante', () => {
  // intermediário, 4 dias, maratona: 40 × 1.0 × 1.2 = 48 → arredonda p/ 50
  assert.equal(
    calcWeekGoalFromProfile({ level: 'intermediate', daysPerWeek: 4, raceType: 'marathon' }), 50);
  // volume atual menor manda (nunca começar acima do que já faz)
  assert.equal(
    calcWeekGoalFromProfile({ level: 'advanced', daysPerWeek: 6, raceType: 'marathon', currentWeeklyKm: 30 }), 30);
  // desconhecidos caem nos defaults sem NaN
  assert.ok(calcWeekGoalFromProfile({}) > 0);
});

test('calcOnboardingLongRunKm e calcMonthGoalFromWeek: tetos e inválidos', () => {
  assert.equal(calcOnboardingLongRunKm(0), 0);
  assert.equal(calcOnboardingLongRunKm(-5), 0);
  assert.equal(calcOnboardingLongRunKm(40), 12);  // 30% de 40
  assert.equal(calcOnboardingLongRunKm(80), 20);  // alto volume: 25%
  assert.equal(calcOnboardingLongRunKm(2), 1);    // piso de 1km
  assert.equal(calcMonthGoalFromWeek(40), 170);   // 40×4.2=168 → 170
});
