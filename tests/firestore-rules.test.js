'use strict';
// Guardas de regressão de firestore.rules (validação de users/{uid}) —
// node puro, sem emulador: lê o arquivo de rules e o index.html e confere
// que os dois continuam falando dos mesmos campos. Se buildCloudPayload()
// ganhar/perder um campo sem a lista da regra acompanhar, o sync de todo
// usuário logado quebra na publicação das rules — este teste reprova antes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rules = fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

// Campos reais gravados por buildCloudPayload() em index.html.
function payloadFields() {
  const m = html.match(/function buildCloudPayload\(\) \{[\s\S]*?\n\}/);
  assert.ok(m, 'buildCloudPayload() não encontrada em index.html');
  const fields = [...m[0].matchAll(/^\s{4}(\w+):/gm)].map(x => x[1]);
  assert.ok(fields.length >= 10, `campos suspeitos em buildCloudPayload: ${fields}`);
  return fields;
}

// Campos permitidos pelo hasOnly de validUserDoc() em firestore.rules.
function ruleFields() {
  const fn = rules.match(/function validUserDoc\(data\) \{[\s\S]*?\n    \}/);
  assert.ok(fn, 'validUserDoc() não encontrada em firestore.rules');
  const list = fn[0].match(/hasOnly\(\[([\s\S]*?)\]\)/);
  assert.ok(list, 'hasOnly não encontrado em validUserDoc()');
  // Só as strings entre aspas da lista (comentários fora das aspas).
  return [...list[1].matchAll(/'(\w+)'/g)].map(x => x[1]);
}

test('rules users: hasOnly cobre exatamente buildCloudPayload + legado', () => {
  const payload = payloadFields();
  const allowed = ruleFields();
  // coachMemory e schemaVersion explicitamente (item 2).
  assert.ok(payload.includes('coachMemory'), 'coachMemory sumiu do payload?');
  assert.ok(payload.includes('schemaVersion'), 'schemaVersion sumiu do payload?');
  assert.deepEqual(
    [...allowed].sort(),
    [...payload, 'geminiKeyEncrypted'].sort(),
    'divergência rules × buildCloudPayload: atualizar os dois juntos ' +
    'e republicar as rules ANTES de o app novo chegar aos usuários'
  );
});

test('rules users: cada campo do payload tem checagem de tipo', () => {
  const fn = rules.match(/function validUserDoc\(data\) \{[\s\S]*?\n    \}/)[0];
  const expected = {
    schemaVersion: /data\.schemaVersion is int/,
    updatedAt: /data\.updatedAt is string/,
    config: /data\.config is map/,
    workouts: /data\.workouts is list/,
    athleteProfile: /data\.athleteProfile is map/,
    stravaConfig: /data\.stravaConfig is map/,
    chatHistory: /data\.chatHistory is list/,
    coachMemory: /data\.coachMemory is map/,
    onboardingDone: /data\.onboardingDone is bool/,
    aiStrategy: /data\.aiStrategy == null[\s\S]*?data\.aiStrategy is map/,
    weeklyTargets: /data\.weeklyTargets is map/,
    healthCheckins: /data\.healthCheckins is map/,
    nutritionDays: /data\.nutritionDays is map/,
  };
  for (const field of payloadFields()) {
    assert.ok(expected[field], `sem expectativa de tipo para ${field} neste teste`);
    assert.match(fn, expected[field], `validUserDoc sem tipo para ${field}`);
    // Validação só se presente (escrita parcial/merge não pode quebrar).
    assert.ok(
      fn.includes(`!('${field}' in data)`),
      `validUserDoc exige ${field} sempre presente — quebra merge parcial`
    );
  }
});

test('rules users: tetos generosos acima do que o app produz', () => {
  const fn = rules.match(/function validUserDoc\(data\) \{[\s\S]*?\n    \}/)[0];
  // App: chatHistory cortado em 60; coachMemory summary 1500 / facts 30.
  assert.match(fn, /data\.chatHistory\.size\(\) <= 1000/);
  assert.match(fn, /data\.coachMemory\.summary\.size\(\) <= 4000/);
  assert.match(fn, /data\.coachMemory\.facts\.size\(\) <= 100/);
  assert.match(fn, /data\.workouts\.size\(\) <= 10000/);
});

test('rules users: legado geminiKeyEncrypted não é criado nem alterado', () => {
  const users = rules.match(/match \/users\/\{userId\} \{[\s\S]*?\n    \}/);
  assert.ok(users, 'match /users/{userId} não encontrado');
  const block = users[0];
  // Create: campo legado proibido.
  assert.match(
    block,
    /allow create:[\s\S]*?validUserDoc\(request\.resource\.data\)[\s\S]*?!\('geminiKeyEncrypted' in request\.resource\.data\)/
  );
  // Update: só persiste intacto (== valor já gravado) ou some (deleteField).
  assert.match(
    block,
    /allow update:[\s\S]*?validUserDoc\(request\.resource\.data\)[\s\S]*?request\.resource\.data\.geminiKeyEncrypted\s*== resource\.data\.geminiKeyEncrypted/
  );
});

test('rules users: dono não-anônimo, delete negado, sem allow genérico', () => {
  const block = rules.match(/match \/users\/\{userId\} \{[\s\S]*?\n    \}/)[0];
  for (const op of ['read', 'create', 'update']) {
    assert.match(block, new RegExp(`allow ${op}:`), `allow ${op} sumiu`);
  }
  assert.equal(
    (block.match(/request\.auth\.uid == userId/g) || []).length, 3,
    'read/create/update precisam exigir o dono'
  );
  assert.equal(
    (block.match(/sign_in_provider != 'anonymous'/g) || []).length, 3,
    'read/create/update precisam barrar anônimo (sync é só logado)'
  );
  assert.match(block, /allow delete: if false;/);
  assert.doesNotMatch(block, /allow (read, )?(write|create, update): if request\.auth != null\s*&& request\.auth\.uid == userId\s*&& request\.auth\.token\.firebase\.sign_in_provider != 'anonymous';/,
    'voltou a regra antiga sem validação de formato');
});

test('rules: usage/feedback/config e padrão negar-tudo intactos', () => {
  assert.match(rules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/);
  assert.match(rules, /match \/usage\/\{userId\} \{/);
  assert.match(rules, /request\.resource\.data\.day <= todayBRT\(\)/);
  assert.match(rules, /match \/feedback\/\{feedbackId\} \{/);
  assert.match(rules, /match \/config\/\{docId\} \{\s*allow read, write: if false;/);
  assert.match(rules, /match \/users\/\{userId\}\/\{subcollection\}\/\{docId\} \{\s*allow read, write: if false;/);
});

test('rules: publicação manual sinalizada e casos do Playground presentes', () => {
  assert.match(rules, /PUBLICAR ESTAS RULES É PASSO SEPARADO/);
  for (const n of [36, 38, 39, 40, 41, 44]) {
    assert.match(rules, new RegExp(`// ${n}\\. \\[(ALLOW|DENY)\\]`), `caso ${n} do Playground sumiu`);
  }
});
