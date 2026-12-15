'use strict';
// Testes de XSS — escapeHtml()/escJsStr() e os pontos de renderização
// que interpolam dados do usuário, do Coach (IA) ou do Strava em
// innerHTML. As funções são extraídas VERBATIM de index.html (mesma
// técnica dos outros testes): se o código do app mudar, os testes testam
// o código novo, sem duplicação de lógica.
//
// Cobertura:
//  - escapeHtml(): os 5 caracteres perigosos e os payloads clássicos
//    (<img onerror>, <script>, <svg onload>, javascript:).
//  - escJsStr(): o valor sobrevive intacto ao ciclo atributo HTML ->
//    parser -> literal JS (decodifica entidades e JSON.parse devolve o
//    original), sem aspas cruas que permitiriam fechar a string.
//  - renderChatMsgs()/renderChatText(): mensagens do usuário e do Coach
//    com payload renderizam como texto inerte; quebras de linha viram
//    <br/> e o mini-markdown (escape primeiro) renderiza **negrito**,
//    *itálico*, `código`, títulos e listas sem gerar links.
//  - extractCoachPlan(): um <plano> válido continua sendo extraído e o
//    texto visível continua sem o bloco — o escape não quebra o fluxo
//    "Revisar e salvar plano".
//  - workoutItemHTML(): notas e grupo muscular maliciosos não viram
//    markup; treino benigno continua renderizando igual.
//  - Guardas de regressão no fonte: os pontos corrigidos continuam
//    chamando escapeHtml()/escJsStr() e as interpolações cruas antigas
//    não voltam.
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

function extractBetween(startMarker, endMarker, label) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start !== -1, `não encontrei ${label} em index.html`);
  assert.ok(end !== -1, `não encontrei o fim de ${label} em index.html`);
  return html.slice(start, end);
}

const escapeHtmlSrc = extract(/function escapeHtml\(value\) \{[\s\S]*?\n\}/, 'escapeHtml()');
const escJsStrSrc = extract(/function escJsStr\(value\) \{[\s\S]*?\n\}/, 'escJsStr()');
const typeLabelSrc = extract(/function typeLabel\(t, w\) \{[\s\S]*?\n\}/, 'typeLabel()');
const typeChipClassSrc = extract(/function typeChipClass\(t\) \{[\s\S]*?\n\}/, 'typeChipClass()');
const isCompletedSrc = extract(/function isCompleted\(w\) \{[^\n]*\}/, 'isCompleted()');
const formatDateSrc = extract(/function formatDate\(d\) \{[\s\S]*?\n\}/, 'formatDate()');
const workoutItemHTMLSrc = extractBetween('function workoutItemHTML(w) {', '\nfunction editWorkout(id) {', 'workoutItemHTML()');
const renderChatTextSrc = extractBetween('function renderChatText(text) {', '\nfunction renderChatMsgs() {', 'renderChatText()');
const renderChatMsgsSrc = extractBetween('function renderChatMsgs() {', '\nfunction addTypingIndicator() {', 'renderChatMsgs()');
// Dependências de validateCoachPlan()/extractCoachPlan() (idem coach-plan.test.js).
const todaySrc = extract(/function today\(now\) \{[^\n]*\}/, 'today()');
const weekStartSrc = extract(/function weekStart\(d\) \{[\s\S]*?\n\}/, 'weekStart()');
const addDaysStrSrc = extract(/function addDaysStr\(dateStr, n\) \{[\s\S]*?\n\}/, 'addDaysStr()');
const coachRunTypesSrc = extract(/const COACH_RUN_TYPES = \[[^\]]*\];/, 'COACH_RUN_TYPES');
const coachPlanTypesSrc = extract(/const COACH_PLAN_TYPES = \[[^\]]*\];/, 'COACH_PLAN_TYPES');
const coachDayNamesSrc = extract(/const COACH_DAY_NAMES = \[[^\]]*\];/, 'COACH_DAY_NAMES');
const validateCoachPlanSrc = extract(/function validateCoachPlan\(raw\) \{[\s\S]*?\n\}/, 'validateCoachPlan()');
const extractCoachPlanSrc = extract(/function extractCoachPlan\(reply\) \{[\s\S]*?\n\}/, 'extractCoachPlan()');

const baseSandbox = { console };
vm.createContext(baseSandbox);
for (const src of [escapeHtmlSrc, escJsStrSrc, typeLabelSrc, typeChipClassSrc,
  isCompletedSrc, formatDateSrc, workoutItemHTMLSrc,
  todaySrc, weekStartSrc, addDaysStrSrc, coachRunTypesSrc, coachPlanTypesSrc,
  coachDayNamesSrc, validateCoachPlanSrc, extractCoachPlanSrc]) {
  vm.runInContext(src, baseSandbox);
}
const { escapeHtml, escJsStr, workoutItemHTML, validateCoachPlan, extractCoachPlan, weekStart, today, addDaysStr } = baseSandbox;

function renderChat(history) {
  const el = { innerHTML: '', scrollTop: 0, scrollHeight: 0 };
  const sandbox = {
    console,
    document: { getElementById: () => el },
    state: { chatHistory: history },
    detectCoachPlanInText: () => null,
    getCoachPlanSessions: () => [],
  };
  vm.createContext(sandbox);
  vm.runInContext(escapeHtmlSrc, sandbox);
  vm.runInContext(renderChatTextSrc, sandbox);
  vm.runInContext(renderChatMsgsSrc, sandbox);
  sandbox.renderChatMsgs();
  return el.innerHTML;
}

function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

const PAYLOADS = [
  '<img src=x onerror=alert(1)>',
  '<script>alert(1)</script>',
  '<svg onload=alert(1)>',
  '"><img src=x onerror=alert(1)>',
  "<img src=x onerror='alert(1)'>",
];

test('escapeHtml escapa os 5 caracteres perigosos e deixa texto normal intacto', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
  assert.equal(escapeHtml('Treino normal 6km'), 'Treino normal 6km');
  assert.equal(escapeHtml('Peito & Tríceps'), 'Peito &amp; Tríceps');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('escapeHtml neutraliza os payloads clássicos (nada de tag viva)', () => {
  for (const p of PAYLOADS) {
    const out = escapeHtml(p);
    // Nenhum < ou > cru sobrevive: não há tag nem atributo para executar.
    assert.ok(!/[<>]/.test(out), `markup vivo: ${p}`);
    assert.ok(out.includes('&lt;'), `payload deveria aparecer escapado: ${p}`);
  }
  // javascript: como texto é inerte — sem < ou > não há markup para executar.
  assert.equal(escapeHtml('javascript:alert(1)'), 'javascript:alert(1)');
  assert.ok(!/[<>]/.test(escapeHtml('javascript:alert(1)')));
});

test('escJsStr sobrevive ao ciclo atributo HTML -> parser -> literal JS', () => {
  // Simula o que o parser HTML faz com o valor do atributo onclick.
  const decodeAttrs = (s) => s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  const adversarial = [
    "x');alert(1);//",
    'a"b',
    "a'b",
    'a\\b',
    '<img src=x onerror=alert(1)>',
    '";alert(1);//',
    'plan_2026-12-10_z2',
    'edit_1765400000000',
  ];
  for (const id of adversarial) {
    const encoded = escJsStr(id);
    // Nenhuma aspa crua no valor: não há como fechar a string do handler.
    assert.ok(!encoded.includes('"'), `aspa dupla crua: ${encoded}`);
    assert.ok(!encoded.includes("'"), `aspa simples crua: ${encoded}`);
    // Decodificado e interpretado como literal JS, volta o valor original.
    assert.equal(JSON.parse(decodeAttrs(encoded)), id);
  }
});

test('renderChatMsgs: mensagem do usuário com payload vira texto inerte', () => {
  const out = renderChat([{ role: 'user', text: 'oi <img src=x onerror=alert(1)> tudo bem?' }]);
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), out);
  assert.ok(!out.includes('<img src=x'), out);
  assert.ok(out.includes('oi '), out);
  assert.ok(out.includes(' tudo bem?'), out);
});

test('renderChatMsgs: resposta do Coach com <script> vira texto inerte', () => {
  const out = renderChat([{ role: 'coach', text: 'Semana pronta!\n<script>alert(1)</script>\nBons treinos!' }]);
  assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), out);
  assert.ok(!out.includes('<script>'), out);
  // Quebras de linha continuam virando <br/> (comportamento preservado).
  assert.ok(out.includes('Semana pronta!<br/>'), out);
});

test('renderChatMsgs: **negrito** vira <strong> e quebras de linha preservadas', () => {
  const out = renderChat([{ role: 'coach', text: 'Faça **6km** em Z2\nDepois alongue.' }]);
  assert.ok(out.includes('<strong>6km</strong>'), out);
  assert.ok(!out.includes('**6km**'), out);
  assert.ok(out.includes('Z2<br/>Depois alongue.'), out);
});

test('renderChatMsgs: itálico, código, título e lista do mini-markdown', () => {
  const out = renderChat([{ role: 'coach', text: '### Semana\n- **Seg**: Z2 *leve*\n• Use `pace 6:30`' }]);
  assert.ok(out.includes('<strong>Semana</strong>'), out);
  assert.ok(out.includes('• <strong>Seg</strong>: Z2 <em>leve</em>'), out);
  assert.ok(out.includes('• Use <code>pace 6:30</code>'), out);
});

test('renderChatMsgs: markdown não reativa payload (escape primeiro)', () => {
  const out = renderChat([{ role: 'coach', text: '**<script>alert(1)</script>** e <img src=x onerror=alert(1)>' }]);
  assert.ok(out.includes('<strong>&lt;script&gt;alert(1)&lt;/script&gt;</strong>'), out);
  assert.ok(!out.includes('<script>'), out);
  assert.ok(!out.includes('<img src=x'), out);
  assert.ok(out.includes('&lt;img src=x onerror=alert(1)&gt;'), out);
});

test('renderChatMsgs: texto não vira link clicável e asterisco solto fica literal', () => {
  const out = renderChat([{ role: 'coach', text: 'Veja https://exemplo.com e 3 * 4 = 12' }]);
  assert.ok(!out.includes('<a '), out);
  assert.ok(out.includes('3 * 4 = 12'), out);
});

test('extractCoachPlan: <plano> válido continua extraído e o texto visível não vaza o bloco', () => {
  const start = weekStart(today());
  const plan = {
    semana: start,
    dias: [
      { data: start, tipo: 'z2', km: 6 },
      { data: addDays(start, 2), tipo: 'long', km: 12 },
    ],
  };
  const reply = `Semana pronta! <script>alert(1)</script>\n<plano>${JSON.stringify(plan)}</plano>`;
  const { text, plan: parsed } = extractCoachPlan(reply);
  assert.ok(parsed, 'plano deveria ser extraído');
  assert.equal(parsed.dias.length, 2);
  assert.equal(parsed.dias[0].km, 6);
  assert.ok(!text.includes('<plano>'), 'texto visível não pode conter o bloco');
  assert.ok(text.includes('Semana pronta!'), text);
  // E o texto visível, ao renderizar no chat, escapa o payload.
  const out = renderChat([{ role: 'coach', text }]);
  assert.ok(!out.includes('<script>'), out);
  assert.ok(out.includes('&lt;script&gt;'), out);
});

test('workoutItemHTML: notas e grupo muscular maliciosos não viram markup', () => {
  const w = {
    id: "x');alert(1);//",
    type: 'strength',
    muscle_group: 'Peito"><img src=x onerror=alert(1)>',
    notes: '<script>alert(1)</script> treino bom',
    date: '2026-12-10',
    duration: 40,
    planned: false,
    missed: false,
  };
  const out = workoutItemHTML(w);
  assert.ok(!out.includes('<img'), out);
  assert.ok(!out.includes('<script>'), out);
  // 'onerror=' só aparece como texto escapado dentro de &lt;...&gt; — inerte.
  assert.ok(!out.includes('<img src=x'), out);
  assert.ok(out.includes('&lt;script&gt;alert(1)&lt;/script&gt; treino bom'), out);
  assert.ok(out.includes('Peito&quot;&gt;&lt;img'), out);
  // O id malicioso não fecha a string do onclick: não há editWorkout('x');
  assert.ok(!out.includes("editWorkout('x')"), out);
  assert.ok(out.includes('editWorkout(&quot;'), out);
});

test('workoutItemHTML: treino benigno continua renderizando igual', () => {
  const w = {
    id: 'edit_1765400000000',
    type: 'strength',
    muscle_group: 'Peito & Tríceps',
    notes: 'Senti o peito bem hoje',
    date: '2026-12-10',
    duration: 40,
    planned: false,
    missed: false,
  };
  const out = workoutItemHTML(w);
  assert.ok(out.includes('Musculação · Peito &amp; Tríceps'), out);
  assert.ok(out.includes('"Senti o peito bem hoje"'), out);
  assert.ok(out.includes("editWorkout(&quot;edit_1765400000000&quot;)"), out);
});

test('guardas de regressão: os pontos corrigidos continuam escapando', () => {
  const mustCall = [
    'renderChatText(m.text)',
    'escapeHtml(text)',
    'escapeHtml(w.notes.substring(0,120))',
    'escapeHtml(typeLabel(w.type, w))',
    'escapeHtml(content.text)',
    'escapeHtml(s.text)',
    'escapeHtml(s.detail)',
    'escapeHtml(runStep.text)',
    'escapeHtml(runStep.detail)',
    'escapeHtml(a.name',
    'escapeHtml(targetLabel)',
    'escapeHtml(_obData.name)',
    'escapeHtml(aiPlan.rationale)',
    'escapeHtml(state.config.raceName',
    'escJsStr(w.id)',
    'escJsStr(String(a.id))',
    'escapeHtml(t)',
  ];
  for (const call of mustCall) assert.ok(html.includes(call), `falta a chamada: ${call}`);
  const mustNotHave = [
    '${m.text.replace(',
    '${w.notes.substring(0,120)}',
    '${a.name||',
    '${content.text}',
    // ${targetLabel} ainda existe em textContent (seguro); a interpolação
    // crua em innerHTML era `>${targetLabel}</strong>` e não pode voltar.
    '>${targetLabel}</strong>',
    '${_obData.name}',
    '${aiPlan.rationale}',
    "t.replace(/&/g,'&amp;').replace(/</g,'&lt;')",
    "editWorkout('${w.id}')",
    "toggleStravaSelect(${a.id})",
  ];
  for (const raw of mustNotHave) assert.ok(!html.includes(raw), `interpolação crua voltou: ${raw}`);
});
