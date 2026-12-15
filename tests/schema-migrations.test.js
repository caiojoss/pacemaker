'use strict';
// Testes das migrações versionadas do documento do usuário — node puro,
// sem dependências. Funções extraídas VERBATIM de index.html (mesma
// técnica dos demais testes): se o código do app mudar, os testes
// testam o código novo.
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
  extract(/const SCHEMA_VERSION = \d+;/, 'SCHEMA_VERSION'),
  extract(/const SCHEMA_MIGRATIONS = \{[\s\S]*?\n\};/, 'SCHEMA_MIGRATIONS'),
  extract(/function migrateState\(s\) \{[\s\S]*?\n\}/, 'migrateState()'),
  // Dependência real do passo 0->1 (mesma que load() já chamava).
  extract(/const COACH_MEMORY_MAX_FACTS = \d+;/, 'COACH_MEMORY_MAX_FACTS'),
  extract(/const COACH_MEMORY_SUMMARY_MAX = \d+;/, 'COACH_MEMORY_SUMMARY_MAX'),
  extract(/const COACH_MEMORY_FACT_MAX = \d+;/, 'COACH_MEMORY_FACT_MAX'),
  extract(/function normalizeFactKey\(text\) \{[\s\S]*?\n\}/, 'normalizeFactKey()'),
  extract(/function normalizeCoachMemory\(raw\) \{[\s\S]*?\n\}/, 'normalizeCoachMemory()'),
];

function makeSandbox() {
  const sandbox = { console };
  vm.createContext(sandbox);
  // const não vira propriedade do global no vm: exporta explicitamente.
  vm.runInContext(
    sources.join('\n') + '\nglobalThis.__exports = { SCHEMA_VERSION, SCHEMA_MIGRATIONS };',
    sandbox
  );
  return { ...sandbox, ...sandbox.__exports };
}

// JSON para comparar entre realms do vm (deepEqual reprova protótipos).
const plain = x => JSON.parse(JSON.stringify(x));

function legacyState() {
  // State pré-carimbo (sem schemaVersion), pré-Coach-Memory e com perfil
  // pré-v0.9.3 (sem doesStrength), onboarding já feito.
  return {
    updatedAt: '2026-01-01T00:00:00.000Z',
    config: { goalType: 'marathon', raceDate: '2026-07-25', raceName: 'SP City' },
    workouts: [{ id: 1, type: 'run', dist: 10 }],
    athleteProfile: { goal: 'sub4', targetTime: '3:59', updatedAt: '2026-01-01T00:00:00.000Z' },
    onboardingDone: true,
    aiStrategy: null,
    weeklyTargets: {},
  };
}

test('migrateState 0->4: backfills existentes e carimbo', () => {
  const { migrateState, SCHEMA_VERSION } = makeSandbox();
  const s = migrateState(legacyState());
  assert.equal(SCHEMA_VERSION, 4);
  assert.equal(s.schemaVersion, 4);
  assert.deepEqual(plain(s.healthCheckins), {});
  assert.equal(s.athleteProfile.doesStrength, true);
  assert.deepEqual(plain(s.coachMemory), { summary: '', facts: [], updatedAt: '', version: 1 });
  assert.deepEqual(plain(s.strategyCycle), {
    goalType: 'marathon',
    targetTime: '3:59',
    raceDate: '2026-07-25',
    generatedAt: '2026-01-01T00:00:00.000Z',
    status: 'ACTIVE',
  });
  // Dados existentes intactos.
  assert.deepEqual(plain(s.workouts), [{ id: 1, type: 'run', dist: 10 }]);
  assert.equal(s.config.raceName, 'SP City');
});

test('migrateState: idempotente (rodar 2x = rodar 1x)', () => {
  const { migrateState } = makeSandbox();
  const s = migrateState(legacyState());
  const once = plain(s);
  migrateState(s);
  migrateState(s);
  assert.deepEqual(plain(s), once);
});

test('migrateState: passo 0->1 em si é idempotente mesmo sem carimbo', () => {
  const { SCHEMA_MIGRATIONS } = makeSandbox();
  const s = legacyState();
  SCHEMA_MIGRATIONS[1](s);
  const once = plain(s);
  SCHEMA_MIGRATIONS[1](s);
  assert.deepEqual(plain(s), once);
});

test('migrateState: não sobrescreve valores já definidos', () => {
  const { migrateState } = makeSandbox();
  const s = legacyState();
  s.athleteProfile.doesStrength = false; // escolha explícita do usuário
  s.coachMemory = {
    summary: 'resumo', updatedAt: '2026-02-01T00:00:00.000Z', version: 1,
    facts: [{ text: 'dor no joelho', source: 'chat', createdAt: '2026-02-01T00:00:00.000Z' }],
  };
  s.strategyCycle = { goalType: 'half', status: 'COMPLETED' };
  migrateState(s);
  assert.equal(s.athleteProfile.doesStrength, false);
  assert.equal(s.coachMemory.summary, 'resumo');
  assert.equal(s.coachMemory.facts.length, 1);
  assert.deepEqual(plain(s.strategyCycle), { goalType: 'half', status: 'COMPLETED' });
});

test('migrateState: já na versão atual é no-op', () => {
  const { migrateState } = makeSandbox();
  const s = { schemaVersion: 4, athleteProfile: {}, onboardingDone: true, config: {} };
  const before = plain(s);
  migrateState(s);
  assert.deepEqual(plain(s), before); // sem backfill: carimbo diz que já rodou
});

test('migrateState: versão futura desconhecida preserva tudo', () => {
  const { migrateState } = makeSandbox();
  const s = {
    schemaVersion: 99,
    campoDoFuturo: { aninhado: [1, 2, 3] },
    athleteProfile: { doesStrength: false },
    workouts: [{ id: 7 }],
  };
  const before = plain(s);
  const out = migrateState(s);
  assert.equal(out, s);
  assert.deepEqual(plain(s), before); // nem rebaixa o carimbo, nem apaga campo
});

test('migrateState: schemaVersion inválido conta como 0', () => {
  const { migrateState } = makeSandbox();
  for (const bad of [undefined, null, '1', 0, -3, 1.5, NaN]) {
    const s = legacyState();
    s.schemaVersion = bad;
    migrateState(s);
    assert.equal(s.schemaVersion, 4, `schemaVersion=${String(bad)} deveria migrar para 4`);
    assert.equal(s.athleteProfile.doesStrength, true);
  }
});

test('migrateState: entradas degeneradas não quebram', () => {
  const { migrateState } = makeSandbox();
  assert.equal(migrateState(null), null);
  assert.equal(migrateState(undefined), undefined);
  assert.equal(migrateState('texto'), 'texto');
  const arr = [1, 2];
  assert.equal(migrateState(arr), arr);
  // Documento de nuvem parcial (subconjunto de campos, sem config/perfil).
  const partial = migrateState({ workouts: [], onboardingDone: false });
  assert.equal(partial.schemaVersion, 4);
  assert.deepEqual(plain(partial.coachMemory), { summary: '', facts: [], updatedAt: '', version: 1 });
  assert.equal(partial.strategyCycle, undefined); // sem onboarding, sem backfill
});

test('migrateState: registro cobre cada versão até SCHEMA_VERSION', () => {
  const { SCHEMA_VERSION, SCHEMA_MIGRATIONS } = makeSandbox();
  for (let v = 1; v <= SCHEMA_VERSION; v++) {
    assert.equal(typeof SCHEMA_MIGRATIONS[v], 'function', `falta passo para a versão ${v}`);
  }
});

test('guardas: SCHEMA_VERSION única e migrateState aplicado nos loads', () => {
  assert.equal((html.match(/const SCHEMA_VERSION =/g) || []).length, 1);
  // load() local: versão tirada do dado lido + migrateState(state).
  assert.match(html, /state\.schemaVersion = Number\.isInteger\(saved\.schemaVersion\) \? saved\.schemaVersion : 0;/);
  assert.match(html, /function load\(\) \{[\s\S]*?migrateState\(state\);/);
  // downloadFromCloud(): migra o documento antes de aplicar os campos.
  assert.match(html, /const data = migrateState\(snap\.data\(\)\);/);
  // buildCloudPayload carimba sem nunca rebaixar versão futura.
  assert.match(html, /schemaVersion: Math\.max\(SCHEMA_VERSION, state\.schemaVersion \|\| 0\),/);
});

test('migrateState 1->2: 6x1 salvo vira custom seg–sáb (EC 141/2026)', () => {
  const { migrateState } = makeSandbox();
  const s = migrateState({ schemaVersion: 1, config: { workSchedule: '6x1', customWorkDays: [] } });
  assert.equal(s.schemaVersion, 4);
  assert.equal(s.config.workSchedule, 'custom');
  assert.deepEqual(plain(s.config.customWorkDays), ['1', '2', '3', '4', '5', '6']);
  // Outras escalas intactas.
  const t = migrateState({ schemaVersion: 1, config: { workSchedule: '2x2', customWorkDays: ['1'] } });
  assert.equal(t.config.workSchedule, '2x2');
  assert.deepEqual(plain(t.config.customWorkDays), ['1']);
});

test('migrateState 2->3: healthCheckins backfill sem apagar registros', () => {
  const { migrateState } = makeSandbox();
  const s = migrateState({ schemaVersion: 2, config: {} });
  assert.equal(s.schemaVersion, 4);
  assert.deepEqual(plain(s.healthCheckins), {});
  const kept = { '2026-12-15': { energy: 4, sleep: 3, pain: 0 } };
  const t = migrateState({ schemaVersion: 2, config: {}, healthCheckins: kept });
  assert.deepEqual(plain(t.healthCheckins), kept);
  const bad = migrateState({ schemaVersion: 2, config: {}, healthCheckins: 'lixo' });
  assert.deepEqual(plain(bad.healthCheckins), {});
});


test('migrateState 3->4: nutritionDays backfill sem apagar registros', () => {
  const { migrateState } = makeSandbox();
  const s = migrateState({ schemaVersion: 3, config: {} });
  assert.equal(s.schemaVersion, 4);
  assert.deepEqual(plain(s.nutritionDays), {});
  const kept = { '2026-12-15': { meals: [], waterMl: 250 } };
  const t = migrateState({ schemaVersion: 3, config: {}, nutritionDays: kept });
  assert.deepEqual(plain(t.nutritionDays), kept);
  const bad = migrateState({ schemaVersion: 3, config: {}, nutritionDays: 'lixo' });
  assert.deepEqual(plain(bad.nutritionDays), {});
});
