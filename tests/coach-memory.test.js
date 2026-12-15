'use strict';
// Testes da Coach Memory (fases 1-2) — node puro, sem dependências.
// Funções extraídas VERBATIM de index.html (mesma técnica dos demais
// testes): se o código do app mudar, os testes testam o código novo.
// callGeminiViaProxy() e save() são stubs controlados por cada teste.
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
  extract(/const COACH_MEMORY_MAX_FACTS = \d+;/, 'COACH_MEMORY_MAX_FACTS'),
  extract(/const COACH_MEMORY_BLOCK_MAX = \d+;/, 'COACH_MEMORY_BLOCK_MAX'),
  extract(/const COACH_MEMORY_SUMMARY_MAX = \d+;/, 'COACH_MEMORY_SUMMARY_MAX'),
  extract(/const COACH_MEMORY_FACT_MAX = \d+;/, 'COACH_MEMORY_FACT_MAX'),
  extract(/const COACH_MEMORY_SUMMARY_TRIGGER = \d+;/, 'COACH_MEMORY_SUMMARY_TRIGGER'),
  extract(/const COACH_MEMORY_SUMMARY_BATCH = \d+;/, 'COACH_MEMORY_SUMMARY_BATCH'),
  extract(/let _coachMemoryCaptureRunning = false;/, '_coachMemoryCaptureRunning'),
  extract(/function normalizeFactKey\(text\) \{[\s\S]*?\n\}/, 'normalizeFactKey()'),
  extract(/function normalizeCoachMemory\(raw\) \{[\s\S]*?\n\}/, 'normalizeCoachMemory()'),
  extract(/function getCoachMemory\(\) \{[\s\S]*?\n\}/, 'getCoachMemory()'),
  extract(/function buildCoachMemoryBlock\(budget\) \{[\s\S]*?\n\}/, 'buildCoachMemoryBlock()'),
  extract(/function mergeCoachFacts\(existing, newTexts, nowIso\) \{[\s\S]*?\n\}/, 'mergeCoachFacts()'),
  extract(/const COACH_FACT_SIGNAL_PATTERNS = \[[\s\S]*?\n\];/, 'COACH_FACT_SIGNAL_PATTERNS'),
  extract(/function shouldExtractCoachFacts\(userText\) \{[\s\S]*?\n\}/, 'shouldExtractCoachFacts()'),
  extract(/function parseCoachFactsReply\(reply\) \{[\s\S]*?\n\}/, 'parseCoachFactsReply()'),
  extract(/async function maybeSummarizeCoachHistory\(\) \{[\s\S]*?\n\}/, 'maybeSummarizeCoachHistory()'),
  extract(/async function maybeExtractCoachFacts\(userText, coachText\) \{[\s\S]*?\n\}/, 'maybeExtractCoachFacts()'),
  extract(/async function captureCoachMemory\(userText, coachText\) \{[\s\S]*?\n\}/, 'captureCoachMemory()'),
];

function makeSandbox() {
  const calls = { proxy: [], saves: 0 };
  const sandbox = {
    console,
    state: { chatHistory: [], coachMemory: undefined },
    save() { calls.saves++; },
    // Stub padrão: testes sobrescrevem sandbox.callGeminiViaProxy.
    async callGeminiViaProxy(args) {
      calls.proxy.push(args);
      return { reply: '[]' };
    },
  };
  vm.createContext(sandbox);
  for (const src of sources) vm.runInContext(src, sandbox);
  return { sandbox, calls };
}

test('normalizeCoachMemory: ausente/inválido vira default vazio', () => {
  const { sandbox } = makeSandbox();
  // JSON para comparar entre realms do vm (deepEqual reprova protótipos).
  const empty = JSON.stringify({ summary: '', facts: [], updatedAt: '', version: 1 });
  for (const raw of [undefined, null, 'lixo', [1, 2]]) {
    assert.equal(JSON.stringify(sandbox.normalizeCoachMemory(raw)), empty);
  }
});

test('normalizeCoachMemory: limpa fatos, dedupe sem acento/caixa e limita a 30', () => {
  const { sandbox } = makeSandbox();
  const facts = [
    { text: '  Prefere   treinar de manhã ', source: 'chat', createdAt: '2026-12-01' },
    { text: 'prefere treinar de manha' }, // duplicado normalizado
    { text: '' },
    { semTexto: true },
    'string solta',
    ...Array.from({ length: 35 }, (_, i) => ({ text: `fato ${i}` })),
  ];
  const mem = sandbox.normalizeCoachMemory({ summary: ' resumo\ncom quebra ', facts, updatedAt: 'x' });
  assert.equal(mem.summary, 'resumo com quebra');
  assert.equal(mem.facts.length, 30);
  // Mantém os mais recentes quando estoura o limite.
  assert.equal(mem.facts[29].text, 'fato 34');
  assert.equal(mem.version, 1);
});

test('getCoachMemory: garante estrutura em state antigo', () => {
  const { sandbox } = makeSandbox();
  const mem = sandbox.getCoachMemory();
  assert.equal(JSON.stringify(mem), JSON.stringify({ summary: '', facts: [], updatedAt: '', version: 1 }));
  assert.equal(sandbox.state.coachMemory, mem);
});

test('buildCoachMemoryBlock: vazio quando não há memória', () => {
  const { sandbox } = makeSandbox();
  assert.equal(sandbox.buildCoachMemoryBlock(), '');
  assert.equal(sandbox.buildCoachMemoryBlock(2000), '');
});

test('buildCoachMemoryBlock: resumo + fatos dentro do teto de 2000', () => {
  const { sandbox } = makeSandbox();
  sandbox.state.coachMemory = {
    summary: 'x'.repeat(1500),
    facts: Array.from({ length: 30 }, (_, i) => ({ text: `fato durável número ${i} com texto razoável`, source: 'chat', createdAt: '' })),
    updatedAt: '', version: 1,
  };
  const block = sandbox.buildCoachMemoryBlock();
  assert.ok(block.startsWith('MEMÓRIA DO COACH'));
  assert.ok(block.length <= 2000, `bloco com ${block.length} chars`);
});

test('buildCoachMemoryBlock: respeita orçamento menor e some sem folga', () => {
  const { sandbox } = makeSandbox();
  sandbox.state.coachMemory = {
    summary: 'Atleta em preparação para maratona.',
    facts: [{ text: 'Prefere longão no sábado.', source: 'chat', createdAt: '' }],
    updatedAt: '', version: 1,
  };
  const small = sandbox.buildCoachMemoryBlock(260);
  assert.ok(small.length <= 260, `bloco com ${small.length} chars`);
  assert.equal(sandbox.buildCoachMemoryBlock(150), '');
  assert.equal(sandbox.buildCoachMemoryBlock(0), '');
  assert.equal(sandbox.buildCoachMemoryBlock(-500), '');
});

test('mergeCoachFacts: dedupe, ignora inválidos e limita a 30', () => {
  const { sandbox } = makeSandbox();
  const existing = [{ text: 'Não corre na chuva.', source: 'chat', createdAt: 'a' }];
  const merged = sandbox.mergeCoachFacts(existing, [
    'nao corre na chuva.', // duplicado
    'Sente dor no joelho direito em descidas.',
    42, '', null,
  ], '2026-12-11T00:00:00Z');
  assert.equal(merged.added, 1);
  assert.equal(merged.facts.length, 2);
  assert.equal(merged.facts[1].createdAt, '2026-12-11T00:00:00Z');

  const many = sandbox.mergeCoachFacts(
    Array.from({ length: 30 }, (_, i) => ({ text: `antigo ${i}` })),
    ['fato novo'], 't'
  );
  assert.equal(many.facts.length, 30);
  assert.equal(many.facts[29].text, 'fato novo');
});

test('gate de extração: dispara com sinal de fato durável', () => {
  const { sandbox } = makeSandbox();
  const yes = [
    'Estou com dor no joelho direito desde o longão.',
    'Prefiro treinar de manhã bem cedo.',
    'Não gosto de correr na chuva.',
    'Lembra que eu trabalho em escala 2x2.',
    'Só consigo treinar três dias por semana.',
    'Tive tendinite no aquiles ano passado.',
    'Agora passei a trabalhar à noite.',
  ];
  for (const msg of yes) assert.equal(sandbox.shouldExtractCoachFacts(msg), true, msg);
});

test('gate de extração: conversa comum NÃO gasta chamada do proxy', () => {
  const { sandbox } = makeSandbox();
  const no = [
    'Como devo me preparar para o longão de sábado?',
    'Monta o plano da semana que vem, por favor.',
    'Qual pace devo usar no treino de hoje?',
    'Obrigado, coach!',
    'ok',
    '',
    null,
    undefined,
  ];
  for (const msg of no) assert.equal(sandbox.shouldExtractCoachFacts(msg), false, String(msg));
});

test('parseCoachFactsReply: JSON puro, com cerca e com ruído', () => {
  const { sandbox } = makeSandbox();
  assert.deepEqual([...sandbox.parseCoachFactsReply('["a", "b"]')], ['a', 'b']);
  assert.deepEqual([...sandbox.parseCoachFactsReply('```json\n["a"]\n```')], ['a']);
  assert.deepEqual([...sandbox.parseCoachFactsReply('Claro! ["a", 3, ""] fim')], ['a']);
  assert.deepEqual([...sandbox.parseCoachFactsReply('[]')], []);
  assert.deepEqual([...sandbox.parseCoachFactsReply('sem json aqui')], []);
  assert.deepEqual([...sandbox.parseCoachFactsReply(null)], []);
});

test('maybeExtractCoachFacts: sem sinal, zero chamadas ao proxy', async () => {
  const { sandbox, calls } = makeSandbox();
  const done = await sandbox.maybeExtractCoachFacts('Monta o plano da semana?', 'Claro.');
  assert.equal(done, false);
  assert.equal(calls.proxy.length, 0);
});

test('maybeExtractCoachFacts: com sinal, extrai, mescla e salva', async () => {
  const { sandbox, calls } = makeSandbox();
  sandbox.callGeminiViaProxy = async (args) => {
    calls.proxy.push(args);
    return { reply: '["Sente dor no joelho direito."]' };
  };
  const done = await sandbox.maybeExtractCoachFacts('Estou com dor no joelho direito.', 'Vamos reduzir.');
  assert.equal(done, true);
  assert.equal(calls.proxy.length, 1);
  assert.equal(calls.proxy[0].temperature, 0.2);
  assert.equal(sandbox.state.coachMemory.facts.length, 1);
  assert.equal(sandbox.state.coachMemory.facts[0].text, 'Sente dor no joelho direito.');
  assert.ok(sandbox.state.coachMemory.updatedAt);
  assert.equal(calls.saves, 1);
});

test('maybeSummarizeCoachHistory: abaixo do gatilho não chama o proxy', async () => {
  const { sandbox, calls } = makeSandbox();
  sandbox.state.chatHistory = Array.from({ length: 40 }, (_, i) => ({ role: 'user', text: `m${i}` }));
  assert.equal(await sandbox.maybeSummarizeCoachHistory(), false);
  assert.equal(calls.proxy.length, 0);
});

test('maybeSummarizeCoachHistory: resume as 15 mais antigas e remove o lote', async () => {
  const { sandbox, calls } = makeSandbox();
  sandbox.state.chatHistory = Array.from({ length: 41 }, (_, i) => ({
    role: i % 2 ? 'coach' : 'user', text: `mensagem ${i}`,
  }));
  sandbox.state.coachMemory = { summary: 'Resumo anterior.', facts: [], updatedAt: '', version: 1 };
  sandbox.callGeminiViaProxy = async (args) => {
    calls.proxy.push(args);
    return { reply: 'Resumo mesclado e atualizado.' };
  };
  const done = await sandbox.maybeSummarizeCoachHistory();
  assert.equal(done, true);
  assert.equal(calls.proxy.length, 1);
  assert.equal(calls.proxy[0].temperature, 0.3);
  assert.equal(calls.proxy[0].maxOutputTokens, 1024);
  assert.ok(calls.proxy[0].userText.includes('Resumo anterior.'));
  assert.ok(calls.proxy[0].userText.includes('mensagem 0'));
  assert.ok(calls.proxy[0].userText.length <= 4000);
  assert.equal(sandbox.state.coachMemory.summary, 'Resumo mesclado e atualizado.');
  assert.equal(sandbox.state.chatHistory.length, 41 - 15);
  assert.equal(sandbox.state.chatHistory[0].text, 'mensagem 15');
  assert.equal(calls.saves, 1);
});

test('captureCoachMemory: erro do proxy (429/rede) nunca propaga', async () => {
  const { sandbox } = makeSandbox();
  sandbox.state.chatHistory = Array.from({ length: 45 }, (_, i) => ({ role: 'user', text: `m${i}` }));
  sandbox.callGeminiViaProxy = async () => { throw new Error('429 limite'); };
  // Não deve lançar, mesmo com resumo + extração falhando.
  await sandbox.captureCoachMemory('Estou com dor no joelho.', 'resposta');
  assert.equal(sandbox.state.chatHistory.length, 45);
});

test('captureCoachMemory: JSON inválido na extração é ignorado', async () => {
  const { sandbox, calls } = makeSandbox();
  sandbox.callGeminiViaProxy = async () => ({ reply: 'desculpe, não entendi' });
  await sandbox.captureCoachMemory('Prefiro treinar de manhã.', 'ok');
  assert.equal(sandbox.getCoachMemory().facts.length, 0);
  assert.equal(calls.saves, 0);
});

test('guardas de regressão: memória ligada ao prompt, sync e captura', () => {
  // Bloco no system prompt com orçamento dinâmico (proxy rejeita > 8000).
  assert.ok(html.includes('__COACH_MEMORY_BLOCK__'));
  assert.ok(html.includes('buildCoachMemoryBlock(memoryBudget)'));
  // Sync Firestore nos dois sentidos.
  assert.ok(html.includes('coachMemory: getCoachMemory()'));
  assert.ok(/state\.coachMemory\s+= normalizeCoachMemory\(data\.coachMemory\)/.test(html));
  // Captura best-effort no caminho de sucesso do Coach, sem await.
  assert.ok(html.includes('captureCoachMemory(userText, text);'));
  assert.ok(!html.includes('await captureCoachMemory'));
  // clearData() também apaga a memória derivada da conversa.
  assert.ok(/function clearData\(\) \{[\s\S]*?state\.coachMemory =/.test(html));
});

test('clearCoachHistory: confirm diz que só apaga mensagens e a memória continua', () => {
  const src = extract(/function clearCoachHistory\(\) \{[\s\S]*?\n\}/, 'clearCoachHistory()');
  const mem = { summary: 'Resumo.', facts: [{ text: 'Fato.', at: '2026-12-14' }], updatedAt: '2026-12-14', version: 1 };
  let confirmText = '';
  const sandbox = {
    state: { chatHistory: [{ role: 'user', text: 'oi' }], coachMemory: mem },
    confirm: (t) => { confirmText = t; return true; },
    save: () => {}, renderCoachContext: () => {}, showToast: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  sandbox.clearCoachHistory();
  assert.match(confirmText, /Só as mensagens serão apagadas/);
  assert.match(confirmText, /continua lembrando do seu contexto/);
  assert.equal(sandbox.state.chatHistory.length, 0);
  assert.equal(sandbox.state.coachMemory, mem);
});
