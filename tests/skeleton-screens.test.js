'use strict';
// Testes dos skeleton screens — node puro, sem dependências, no padrão
// do repo (helpers extraídos verbatim de index.html via vm + guardas
// estáticas de HTML/CSS/render).
//
// Decisão coberta aqui: o app renderiza síncrono do localStorage, então
// skeleton só existe (1) no HTML inicial, removido pelo primeiro render,
// e (2) no sync inicial lento sem dados locais (delay de 400ms anti-
// flicker). Navegação Dashboard/Planner não ganha placeholder novo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

function extractHelpers() {
  const start = html.indexOf('let _pmSyncSkeletonTimer');
  const end = html.indexOf('\nasync function downloadFromCloud()', start);
  assert.ok(start !== -1 && end !== -1, 'helpers de skeleton não encontrados');
  return html.slice(start, end);
}

function makeSandbox(workouts) {
  const elements = {};
  const timers = [];
  const renders = [];
  const sandbox = {
    console,
    state: { workouts },
    document: {
      getElementById: (id) => (elements[id] ||= {
        innerHTML: '', attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        removeAttribute(k) { delete this.attrs[k]; },
      }),
    },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    renderDashboard: () => renders.push('dashboard'),
    renderPlanner: () => renders.push('planner'),
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(extractHelpers(), sandbox);
  return { sandbox, elements, timers, renders };
}

test('sync inicial sem dados locais: skeleton só após 400ms e some ao limpar', () => {
  const { sandbox, elements, timers, renders } = makeSandbox([]);
  sandbox.pmScheduleSyncSkeleton();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 400);
  assert.equal(elements['db-exec-card'], undefined, 'nada exibido antes do delay');
  timers[0].fn(); // download demorou
  assert.ok(elements['db-exec-card'].innerHTML.includes('pm-skeleton'));
  assert.ok(elements['planner-week-suggestion'].innerHTML.includes('pm-skeleton'));
  assert.equal(elements['sec-dashboard'].attrs['aria-busy'], 'true');
  sandbox.pmClearSyncSkeleton();
  assert.deepEqual(renders, ['dashboard', 'planner'], 'limpar re-renderiza (remove o skeleton)');
});

test('com dados locais ou sync rápido: nenhum skeleton (sem flicker)', () => {
  const withData = makeSandbox([{ id: 'w1' }]);
  withData.sandbox.pmScheduleSyncSkeleton();
  assert.equal(withData.timers.length, 0, 'dado local válido não é coberto');

  const fast = makeSandbox([]);
  fast.sandbox.pmScheduleSyncSkeleton();
  fast.sandbox.pmClearSyncSkeleton(); // terminou antes dos 400ms
  assert.deepEqual(fast.renders, [], 'sem skeleton exibido, sem re-render extra');
});

test('HTML inicial tem skeleton em Dashboard/Planner e render sobrescreve', () => {
  for (const id of ['db-next-title', 'db-next-detail', 'db-exec-card', 'db-context-text',
                    'planner-grid', 'planner-week-suggestion', 'planner-next-week']) {
    const idx = html.indexOf(`id="${id}"`);
    assert.ok(idx !== -1, `${id} não encontrado`);
    assert.ok(html.slice(idx, idx + 600).includes('pm-skeleton'), `${id} sem skeleton inicial`);
  }
  // Os renders existentes substituem esses containers (skeleton removido).
  assert.ok(/execEl\.innerHTML =/.test(html), 'renderDashboard sobrescreve db-exec-card');
  assert.ok(/grid\.innerHTML = ''/.test(html), 'renderPlanner limpa planner-grid');
  assert.ok(html.includes("document.getElementById('sec-dashboard')?.removeAttribute('aria-busy')"));
  assert.ok(html.includes("document.getElementById('sec-planner')?.removeAttribute('aria-busy')"));
  // downloadFromCloud agenda e sempre limpa (finally cobre erro/retorno).
  assert.ok(html.includes('pmScheduleSyncSkeleton();'));
  assert.ok(/finally \{\s*pmClearSyncSkeleton\(\);/.test(html));
});

test('CSS do skeleton respeita reduced-motion e não traz handler inline', () => {
  assert.ok(html.includes('.pm-skeleton{'));
  assert.ok(/@media \(prefers-reduced-motion: reduce\)\{\s*\.pm-skeleton\{animation:none/.test(html));
  const skeletonMarkup = html.match(/<[^>]*pm-skeleton[^>]*>/g) || [];
  assert.ok(skeletonMarkup.length >= 10);
  for (const tag of skeletonMarkup) {
    assert.ok(!/\son\w+=/.test(tag), `handler inline em skeleton: ${tag}`);
  }
});
