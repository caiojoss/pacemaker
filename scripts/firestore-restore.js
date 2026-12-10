#!/usr/bin/env node
'use strict';
// Restore do Firestore a partir de um dump — PACEMAKER (plano Spark, sem Blaze).
//
// Lê um arquivo gerado por scripts/firestore-dump.js e escreve os
// documentos de volta no Firestore com semântica de merge (setDoc com
// { merge: true }): documentos com o mesmo ID são SOBRESCRITOS pelo
// conteúdo do dump; documentos que existem no banco mas NÃO estão no
// dump PERMANECEM — o restore não apaga nada por si só. Ou seja: o
// restore não é "voltar o banco ao estado do dump"; é "mesclar o dump
// por cima do estado atual".
//
// SEGURANÇA — o restore é deliberado em dois passos:
//   1) Sem flags, o script roda em DRY-RUN: valida tudo e mostra o
//      que SERIA escrito, sem escrever nada.
//   2) Para escrever de verdade, passe --apply E --confirm juntos.
//      --apply sem --confirm é recusado.
// Antes de qualquer --apply, faça um dump novo do estado atual
// (scripts/firestore-dump.js) — não há "desfazer" no restore.
//
// Credenciais: as mesmas do dump — --key <chave.json> ou ADC
// (`gcloud auth application-default login`). Sem credencial, o script
// recusa rodar (em dry-run a validação do arquivo não precisa de
// credencial e roda sem ela).
//
// Uso:
//   node scripts/firestore-restore.js --file ./backups/pacemaker-dump-2026-12-10-1430.json
//   node scripts/firestore-restore.js --file <dump.json> --apply --confirm
//   node scripts/firestore-restore.js --file <dump.json> --collections users,feedback
//
// Ver docs/backup-firestore.md (seção 5) e scripts/README.md.

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_PROJECT_ID = 'pacemaker-85909';
const DUMP_FORMAT = 'pacemaker-firestore-dump';
const DUMP_VERSION = 1;
const BATCH_LIMIT = 500;

// Marcadores que o dump usa para tipos do Firestore sem equivalente
// em JSON. Qualquer outro __type é rejeitado na validação.
const TYPE_MARKERS = new Set(['timestamp', 'geopoint', 'reference', 'bytes']);

function printHelp() {
  console.log(`Uso: node scripts/firestore-restore.js --file <dump.json> [opções]

Opções:
  --file <dump.json>         Arquivo gerado por scripts/firestore-dump.js (obrigatório).
  --key <arquivo.json>       Chave de service account (só necessária com --apply).
  --project <id>             ID do projeto Firebase (padrão: pacemaker-85909).
  --collections <a,b,c>      Restaura só estas coleções (padrão: todas do dump).
  --apply                    Escreve de verdade (exige --confirm junto).
  --confirm                  Confirmação explícita do --apply.
  --allow-different-project  Permite restaurar um dump de outro projeto.
  --help                     Mostra esta ajuda.

Comportamento:
  Sem --apply: DRY-RUN — valida o arquivo e mostra o que seria escrito,
  sem tocar no banco (não precisa de credencial).
  Com --apply --confirm: escreve com merge (setDoc { merge: true }).
  Documentos com o mesmo ID são sobrescritos; os que não estão no dump
  permanecem. Faça um dump do estado atual ANTES de aplicar.`);
}

function parseArgs(argv) {
  const options = {
    file: null,
    key: null,
    projectId: DEFAULT_PROJECT_ID,
    collections: null,
    apply: false,
    confirm: false,
    allowDifferentProject: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--file') {
      options.file = argv[++i];
      if (!options.file) throw new Error('Falta o valor de --file.');
    } else if (arg.startsWith('--file=')) {
      options.file = arg.slice('--file='.length);
    } else if (arg === '--key') {
      options.key = argv[++i];
      if (!options.key) throw new Error('Falta o valor de --key.');
    } else if (arg.startsWith('--key=')) {
      options.key = arg.slice('--key='.length);
    } else if (arg === '--project') {
      options.projectId = argv[++i];
      if (!options.projectId) throw new Error('Falta o valor de --project.');
    } else if (arg.startsWith('--project=')) {
      options.projectId = arg.slice('--project='.length);
    } else if (arg === '--collections') {
      const value = argv[++i];
      if (!value) throw new Error('Falta o valor de --collections.');
      options.collections = value.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--collections=')) {
      options.collections = arg.slice('--collections='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--apply') {
      options.apply = true;
    } else if (arg === '--confirm') {
      options.confirm = true;
    } else if (arg === '--allow-different-project') {
      options.allowDifferentProject = true;
    } else {
      throw new Error(`Opção desconhecida: ${arg}. Use --help.`);
    }
  }
  if (!options.file && !options.help) throw new Error('Falta --file <dump.json>.');
  return options;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

// Valida recursivamente um valor desserializado do dump. Rejeita
// marcadores desconhecidos e valores com formato inválido.
function validateValue(value, where) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return;
  if (Array.isArray(value)) {
    value.forEach((item, i) => validateValue(item, `${where}[${i}]`));
    return;
  }
  if (isPlainObject(value)) {
    if (typeof value.__type === 'string') {
      if (!TYPE_MARKERS.has(value.__type)) {
        throw new Error(`Marcador desconhecido em ${where}: __type=${JSON.stringify(value.__type)}.`);
      }
      if (value.__type === 'timestamp') {
        if (typeof value.value !== 'string' || Number.isNaN(Date.parse(value.value))) {
          throw new Error(`Timestamp inválido em ${where}.`);
        }
      } else if (value.__type === 'geopoint') {
        if (typeof value.latitude !== 'number' || typeof value.longitude !== 'number') {
          throw new Error(`GeoPoint inválido em ${where}.`);
        }
      } else if (value.__type === 'reference') {
        if (typeof value.path !== 'string' || value.path.length === 0) {
          throw new Error(`Reference inválida em ${where}.`);
        }
      } else if (value.__type === 'bytes') {
        if (typeof value.base64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.base64)) {
          throw new Error(`Bytes inválidos em ${where}.`);
        }
      }
      return;
    }
    for (const [key, item] of Object.entries(value)) validateValue(item, `${where}.${key}`);
    return;
  }
  throw new Error(`Valor não suportado em ${where}: ${typeof value}.`);
}

function validateDocument(doc, collectionName, where) {
  if (!isPlainObject(doc)) throw new Error(`Documento inválido em ${where}: não é um objeto.`);
  if (typeof doc.id !== 'string' || doc.id.length === 0) {
    throw new Error(`Documento sem id válido em ${where}.`);
  }
  if (typeof doc.path !== 'string' || doc.path.length === 0) {
    throw new Error(`Documento sem path válido em ${where} (id=${doc.id}).`);
  }
  if (!isPlainObject(doc.data)) {
    throw new Error(`Documento sem data (objeto) em ${where} (id=${doc.id}).`);
  }
  validateValue(doc.data, `${where} (id=${doc.id}).data`);
  for (const [subName, sub] of Object.entries(doc.subcollections || {})) {
    if (!isPlainObject(sub) || !Array.isArray(sub.documents)) {
      throw new Error(`Subcoleção inválida em ${where} (id=${doc.id}, sub=${subName}).`);
    }
    sub.documents.forEach((subDoc, i) => validateDocument(subDoc, subName, `${where} (id=${doc.id})/${subName}[${i}]`));
  }
}

// Valida o dump inteiro e retorna o plano: lista de { path, data }
// na ordem do arquivo, já filtrada por --collections.
function validateDump(payload, options) {
  if (!isPlainObject(payload)) throw new Error('O dump não é um objeto JSON.');
  if (payload.format !== DUMP_FORMAT) {
    throw new Error(`Formato de dump desconhecido: ${JSON.stringify(payload.format)}. Esperado: ${DUMP_FORMAT}.`);
  }
  if (payload.version !== DUMP_VERSION) {
    throw new Error(`Versão de dump não suportada: ${JSON.stringify(payload.version)}. Esperado: ${DUMP_VERSION}.`);
  }
  if (payload.projectId !== options.projectId && !options.allowDifferentProject) {
    throw new Error(
      `O dump é do projeto ${payload.projectId}, mas o alvo é ${options.projectId}. ` +
      'Confira o arquivo ou passe --allow-different-project se for intencional.'
    );
  }
  if (!isPlainObject(payload.collections)) throw new Error('O dump não tem o campo "collections".');
  const selected = options.collections || Object.keys(payload.collections);
  const plan = [];
  const counts = {};
  for (const name of selected) {
    const node = payload.collections[name];
    if (!node) throw new Error(`Coleção ${name} não existe no dump.`);
    if (!Array.isArray(node.documents)) throw new Error(`Coleção ${name} sem lista de documentos.`);
    counts[name] = 0;
    const walk = (documents, prefix) => {
      documents.forEach((doc, i) => {
        validateDocument(doc, name, `${prefix}[${i}]`);
        plan.push({ path: doc.path, data: doc.data });
        counts[name] += 1;
        for (const sub of Object.values(doc.subcollections || {})) walk(sub.documents, `${prefix}[${i}]/sub`);
      });
    };
    walk(node.documents, name);
  }
  return { plan, counts, total: plan.length };
}

// Reverte os marcadores do dump para valores do Firestore. `adminLib`
// é o módulo firebase-admin (ou um stub de teste com as mesmas classes)
// e `resolveRef` resolve um path ("users/<id>") para DocumentReference.
function deserializeValue(value, adminLib, resolveRef) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => deserializeValue(item, adminLib, resolveRef));
  if (isPlainObject(value) && typeof value.__type === 'string') {
    const firestore = adminLib.firestore;
    if (value.__type === 'timestamp') return firestore.Timestamp.fromDate(new Date(value.value));
    if (value.__type === 'geopoint') return new firestore.GeoPoint(value.latitude, value.longitude);
    if (value.__type === 'reference') {
      if (typeof resolveRef !== 'function') throw new Error('Sem resolvedor de referências para restaurar DocumentReference.');
      return resolveRef(value.path);
    }
    if (value.__type === 'bytes') {
      // Bytes não existe no namespace do firebase-admin (v13 e v14);
      // o cliente Firestore aceita Buffer no lugar.
      if (firestore.Bytes) return firestore.Bytes.fromBase64String(value.base64);
      return Buffer.from(value.base64, 'base64');
    }
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = deserializeValue(item, adminLib, resolveRef);
    return out;
  }
  return value;
}

// Inicializa o Admin SDK (mesma regra do dump). Só é chamado com --apply.
// Reusa loadAdmin() do dump, que normaliza firebase-admin v13/v14.
function initDb(options) {
  const dump = require('./firestore-dump.js');
  const admin = dump.loadAdmin();
  if (options.key) {
    const keyPath = path.resolve(options.key);
    if (!fs.existsSync(keyPath)) throw new Error(`Arquivo de chave não encontrado: ${keyPath}`);
    admin.initializeApp({
      credential: admin.credential.cert(require(keyPath)),
      projectId: options.projectId,
    });
  } else {
    if (!dump.hasAdcCredentials()) {
      throw new Error(
        'Nenhuma credencial encontrada. Use --key <arquivo.json> ou rode\n' +
        '`gcloud auth application-default login` antes (ADC).'
      );
    }
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId: options.projectId,
    });
  }
  const db = admin.firestore();
  return { db, admin };
}

// Executa o restore. Em dry-run (padrão) valida e planeja, sem escrever.
// Retorna { dryRun, counts, total, written }.
async function runRestore(db, adminLib, payload, options, log = console.log) {
  const { plan, counts, total } = validateDump(payload, options);
  if (!options.apply) {
    log('DRY-RUN — nada foi escrito no banco.');
    for (const [name, count] of Object.entries(counts)) log(`  ${name}: ${count} documento(s) seriam escritos`);
    log(`Total: ${total} escrita(s) com merge (setDoc { merge: true }).`);
    log('Documentos com o mesmo ID seriam sobrescritos; os ausentes no dump permaneceriam.');
    log('Para aplicar de verdade: --apply --confirm (faça um dump do estado atual antes).');
    return { dryRun: true, counts, total, written: 0 };
  }
  if (!options.confirm) {
    throw new Error('--apply exige --confirm junto. Sem confirmação explícita, nada é escrito.');
  }
  let written = 0;
  const resolveRef = (docPath) => db.doc(docPath);
  for (let i = 0; i < plan.length; i += BATCH_LIMIT) {
    const batch = db.batch();
    for (const item of plan.slice(i, i + BATCH_LIMIT)) {
      batch.set(db.doc(item.path), deserializeValue(item.data, adminLib, resolveRef), { merge: true });
    }
    await batch.commit();
    written += Math.min(BATCH_LIMIT, plan.length - i);
    log(`  ${written}/${total} documento(s) escritos...`);
  }
  log(`Restore aplicado: ${written} documento(s) escritos com merge.`);
  for (const [name, count] of Object.entries(counts)) log(`  ${name}: ${count}`);
  return { dryRun: false, counts, total, written };
}

function loadDump(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`Arquivo de dump não encontrado: ${resolved}`);
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`Arquivo de dump inválido (JSON): ${err.message}`);
  }
  return payload;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Erro: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  try {
    const payload = loadDump(options.file);
    if (!options.apply) {
      // Dry-run não precisa de credencial nem de conexão.
      await runRestore(null, null, payload, options);
      return;
    }
    if (!options.confirm) {
      throw new Error('--apply exige --confirm junto. Sem confirmação explícita, nada é escrito.');
    }
    const { db, admin } = initDb(options);
    await runRestore(db, admin, payload, options);
  } catch (err) {
    console.error(`Erro: ${err.message}`);
    process.exitCode = 2;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  printHelp,
  validateValue,
  validateDocument,
  validateDump,
  deserializeValue,
  loadDump,
  runRestore,
  DUMP_FORMAT,
  DUMP_VERSION,
  BATCH_LIMIT,
};
