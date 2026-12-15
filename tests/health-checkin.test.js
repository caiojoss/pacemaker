'use strict';
// Testes do Health check-in (home feed, fase 2) — node puro, sem dependências.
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
vm.runInContext(
  [
    extract('normalizeHealthCheckins'),
    extract('upsertHealthCheckin'),
    extract('healthHistoryList'),
    extract('buildHealthCoachBlock'),
  ].join('\n'),
  sandbox,
);
const {
  normalizeHealthCheckins,
  upsertHealthCheckin,
  healthHistoryList,
  buildHealthCoachBlock,
} = sandbox;
const plain = (x) => JSON.parse(JSON.stringify(x));

test('salvar check-in de hoje: energia, sono e dor por dia', () => {
  let checkins = {};
  checkins = upsertHealthCheckin(checkins, '2026-12-15', { energy: 4 }, '2026-12-15T10:00:00.000Z');
  checkins = upsertHealthCheckin(checkins, '2026-12-15', { sleep: 3 }, '2026-12-15T10:01:00.000Z');
  checkins = upsertHealthCheckin(checkins, '2026-12-15', { pain: 0 }, '2026-12-15T10:02:00.000Z');
  assert.deepEqual(plain(checkins), {
    '2026-12-15': { energy: 4, sleep: 3, pain: 0, updatedAt: '2026-12-15T10:02:00.000Z' },
  });
});

test('editar o de hoje sobrescreve só o campo tocado', () => {
  const before = { '2026-12-15': { energy: 2, sleep: 2, pain: 1, updatedAt: 'x' } };
  const after = upsertHealthCheckin(before, '2026-12-15', { energy: 5 }, '2026-12-15T20:00:00.000Z');
  assert.equal(after['2026-12-15'].energy, 5);
  assert.equal(after['2026-12-15'].sleep, 2);
  assert.equal(after['2026-12-15'].pain, 1);
  // Não muta o objeto original.
  assert.equal(before['2026-12-15'].energy, 2);
});

test('dia sem registro: histórico marca null e Coach não recebe bloco', () => {
  const history = healthHistoryList({}, '2026-12-15', 7);
  assert.equal(history.length, 7);
  assert.equal(history[6].date, '2026-12-15');
  assert.equal(history[6].entry, null);
  assert.equal(buildHealthCoachBlock({}, '2026-12-15'), '');
  assert.equal(buildHealthCoachBlock(null, '2026-12-15'), '');
});

test('histórico dos últimos 7 dias em ordem, com buracos', () => {
  const checkins = {
    '2026-12-09': { energy: 3, sleep: 3, pain: 0 },
    '2026-12-15': { energy: 4, sleep: 4, pain: 2 },
    '2026-12-01': { energy: 5, sleep: 5, pain: 0 }, // fora da janela
  };
  const history = healthHistoryList(checkins, '2026-12-15', 7);
  assert.deepEqual(plain(history.map((r) => r.date)), [
    '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12',
    '2026-12-13', '2026-12-14', '2026-12-15',
  ]);
  assert.equal(history[0].entry.energy, 3);
  assert.equal(history[1].entry, null);
  assert.equal(history[6].entry.pain, 2);
});

test('bloco do Coach: compacto, só dias registrados, marca HOJE', () => {
  const checkins = {
    '2026-12-14': { energy: 3, sleep: 2, pain: 1 },
    '2026-12-15': { energy: 4, sleep: 4, pain: 2 },
  };
  const block = buildHealthCoachBlock(checkins, '2026-12-15');
  assert.match(block, /CHECK-IN HEALTH/);
  assert.match(block, /14\/12 energia 3\/5, sono 2\/5, dor 1\/3/);
  assert.match(block, /15\/12 energia 4\/5, sono 4\/5, dor 2\/3 \[HOJE\]/);
  assert.ok(block.length < 500, `bloco longo demais: ${block.length}`);
});

test('normalize descarta lixo: data inválida, fora da escala, tipos errados', () => {
  const clean = normalizeHealthCheckins({
    '2026-12-15': { energy: 9, sleep: 3, pain: -1, extra: 'x' },
    'ontem': { energy: 3 },
    '2026-12-14': 'texto',
    '2026-12-13': { energy: '4', sleep: 2.5, pain: 3 },
  });
  assert.deepEqual(plain(clean), {
    '2026-12-15': { sleep: 3 },
    '2026-12-13': { pain: 3 },
  });
  assert.deepEqual(plain(normalizeHealthCheckins(null)), {});
  assert.deepEqual(plain(normalizeHealthCheckins([])), {});
});

test('upsert com valor inválido não apaga o registro existente', () => {
  const before = { '2026-12-15': { energy: 4, sleep: 4, pain: 0 } };
  const after = upsertHealthCheckin(before, '2026-12-15', { energy: 99 }, '2026-12-15T20:00:00.000Z');
  assert.equal(after['2026-12-15'].energy, 4);
  assert.equal(after['2026-12-15'].sleep, 4);
});

test('guarda: card Health não é mais EM BREVE e sync inclui healthCheckins', () => {
  assert.match(html, /id="db-health-card"/);
  assert.match(html, /toggleHealthCheckin\(\)/);
  assert.match(html, /healthCheckins: normalizeHealthCheckins\(state\.healthCheckins\)/);
  assert.match(html, /data\.healthCheckins/);
  // Food continua em breve (fase própria); só um EM BREVE resta nos cards.
  assert.equal((html.match(/EM BREVE/g) || []).length, 1);
});
