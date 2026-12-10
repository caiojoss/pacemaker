#!/usr/bin/env node
'use strict';
// Dump de backup do Firestore — PACEMAKER (plano Spark, sem Blaze).
//
// Lê TODOS os documentos das coleções informadas (por padrão users,
// feedback e usage, incluindo subcoleções, recursivamente) e grava um
// arquivo JSON com data no nome. Usa apenas LEITURAS do Firestore, que
// estão dentro da cota gratuita do Spark (50 mil/dia) — não exige
// billing, Cloud Function nem upgrade de plano.
//
// ATENÇÃO: o dump contém dados pessoais dos usuários. Nunca commite o
// arquivo no repositório (o repo é público) nem o compartilhe sem
// controle de acesso. O diretório de saída padrão (./backups) já está
// no .gitignore, assim como arquivos de chave de service account.
//
// Credenciais (uma das duas — o script recusa rodar sem nenhuma):
//   --key <caminho-da-chave.json>  chave de service account (Firebase
//       Console → Configurações do projeto → Contas de serviço → Gerar
//       nova chave privada). O arquivo NUNCA vai para o repo.
//   ADC (Application Default Credentials): rode `gcloud auth
//       application-default login` antes (no Cloud Shell já funciona
//       sem chave). O script detecta o arquivo de credenciais padrão.
//
// Uso:
//   npm install --no-save firebase-admin@13   # só na máquina do dump
//       (padrão seguro; v14+ também funciona — ver normalizeAdminNamespace)
//   node scripts/firestore-dump.js --key ./chave.json
//   node scripts/firestore-dump.js                    # via ADC
//   node scripts/firestore-dump.js --out ./backups --collections users,feedback
//
// O script NUNCA imprime o conteúdo dos documentos — só contagens e o
// caminho do arquivo gerado. Ver docs/backup-firestore.md (seção 5) e
// scripts/README.md.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_PROJECT_ID = 'pacemaker-85909';
const DEFAULT_DATABASE = '(default)';
const DEFAULT_COLLECTIONS = ['users', 'feedback', 'usage'];
const DUMP_FORMAT = 'pacemaker-firestore-dump';
const DUMP_VERSION = 1;

// Marcadores usados para serializar tipos do Firestore que não existem
// em JSON. O restore (scripts/firestore-restore.js) os reverte.
const TYPE_MARKERS = new Set(['timestamp', 'geopoint', 'reference', 'bytes']);

function printHelp() {
  console.log(`Uso: node scripts/firestore-dump.js [opções]

Opções:
  --key <arquivo.json>       Chave de service account (Firebase Console →
                             Configurações do projeto → Contas de serviço).
                             Sem ela, usa ADC (Application Default
                             Credentials); veja abaixo.
  --out <diretório>          Diretório do arquivo gerado (padrão: ./backups).
  --collections <a,b,c>      Coleções a incluir (padrão: users,feedback,usage).
  --project <id>             ID do projeto Firebase (padrão: pacemaker-85909).
  --help                     Mostra esta ajuda.

Credenciais (uma é obrigatória):
  1) --key com o JSON da chave de service account, OU
  2) ADC: \`gcloud auth application-default login\` (no Cloud Shell o
     login do usuário já vale como ADC; sem arquivo de chave).

Saída: pacemaker-dump-AAAA-MM-DD-HHmm.json no diretório --out.
O resumo impresso traz só contagens — nunca o conteúdo dos documentos.`);
}

function parseArgs(argv) {
  const options = {
    key: null,
    out: './backups',
    collections: [...DEFAULT_COLLECTIONS],
    projectId: DEFAULT_PROJECT_ID,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--key') {
      options.key = argv[++i];
      if (!options.key) throw new Error('Falta o valor de --key.');
    } else if (arg.startsWith('--key=')) {
      options.key = arg.slice('--key='.length);
    } else if (arg === '--out') {
      options.out = argv[++i];
      if (!options.out) throw new Error('Falta o valor de --out.');
    } else if (arg.startsWith('--out=')) {
      options.out = arg.slice('--out='.length);
    } else if (arg === '--collections') {
      const value = argv[++i];
      if (!value) throw new Error('Falta o valor de --collections.');
      options.collections = value.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--collections=')) {
      options.collections = arg.slice('--collections='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg === '--project') {
      options.projectId = argv[++i];
      if (!options.projectId) throw new Error('Falta o valor de --project.');
    } else if (arg.startsWith('--project=')) {
      options.projectId = arg.slice('--project='.length);
    } else {
      throw new Error(`Opção desconhecida: ${arg}. Use --help.`);
    }
  }
  if (options.collections.length === 0) throw new Error('Nenhuma coleção informada em --collections.');
  return options;
}

// Local padrão das credenciais ADC (Application Default Credentials).
function adcCredentialPath() {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  return path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json');
}

function hasAdcCredentials() {
  try {
    return fs.existsSync(adcCredentialPath());
  } catch {
    return false;
  }
}

// ── Compatibilidade firebase-admin v13/v14 ────────────────────────────
// A v13 devolve, no require(), o namespace clássico: admin.credential
// ({ cert, applicationDefault }) e admin.firestore().
// A v14 mudou o namespace: o require() devolve um objeto "achatado",
// sem `credential` nem `firestore` — as credenciais estão em
// admin.applicationDefault / admin.cert e o Firestore em
// require('firebase-admin/firestore').getFirestore().
// (Na v13 existe um `admin.default`, mas ele é o próprio namespace —
// não é por ele que se detecta a v14.)
// A detecção abaixo é por capacidade, não por número de versão, e
// normaliza tudo para a forma clássica (v13), que é a que initDb usa.
function normalizeAdminNamespace(raw, firestoreLibOverride) {
  if (raw && raw.credential && typeof raw.firestore === 'function') {
    return raw; // v13 (ou anterior): namespace clássico, nada a fazer.
  }
  if (raw && typeof raw.applicationDefault === 'function' && typeof raw.cert === 'function') {
    // v14+: reconstrói a forma clássica sobre o namespace achatado.
    // O 2º parâmetro só existe para os testes injetarem o submódulo.
    const firestoreLib = firestoreLibOverride || require('firebase-admin/firestore');
    const firestoreFn = () => firestoreLib.getFirestore();
    firestoreFn.Timestamp = firestoreLib.Timestamp;
    firestoreFn.GeoPoint = firestoreLib.GeoPoint;
    if (firestoreLib.Bytes) firestoreFn.Bytes = firestoreLib.Bytes;
    return {
      initializeApp: raw.initializeApp.bind(raw),
      credential: {
        cert: raw.cert.bind(raw),
        applicationDefault: raw.applicationDefault.bind(raw),
      },
      firestore: firestoreFn,
    };
  }
  throw new Error(
    'Versão do firebase-admin não reconhecida (esperado v13 ou v14). ' +
    'Instale uma versão conhecida: npm install --no-save firebase-admin@13'
  );
}

// Carrega o firebase-admin (qualquer versão suportada) ou explica como
// instalá-lo. Só é chamado quando uma credencial é realmente necessária.
function loadAdmin() {
  let raw;
  try {
    raw = require('firebase-admin');
  } catch {
    throw new Error(
      'firebase-admin não está instalado. Rode na máquina do backup:\n' +
      '  npm install --no-save firebase-admin@13\n' +
      '(com --no-save para não alterar o package.json do app)'
    );
  }
  return normalizeAdminNamespace(raw);
}

// Inicializa o Admin SDK. Retorna o objeto `db` (Firestore). Recusa
// rodar sem credencial, com mensagem clara sobre como obtê-la.
function initDb(options) {
  const admin = loadAdmin();
  if (options.key) {
    const keyPath = path.resolve(options.key);
    if (!fs.existsSync(keyPath)) {
      throw new Error(`Arquivo de chave não encontrado: ${keyPath}`);
    }
    admin.initializeApp({
      credential: admin.credential.cert(require(keyPath)),
      projectId: options.projectId,
      databaseId: DEFAULT_DATABASE,
    });
  } else if (hasAdcCredentials()) {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId: options.projectId,
      databaseId: DEFAULT_DATABASE,
    });
  } else {
    throw new Error(
      'Nenhuma credencial encontrada. Use uma das duas opções:\n' +
      '  1) --key <arquivo.json> com a chave de service account\n' +
      '     (Firebase Console → Configurações do projeto → Contas de\n' +
      '     serviço → Gerar nova chave privada), ou\n' +
      '  2) ADC: rode `gcloud auth application-default login` antes\n' +
      '     (no Cloud Shell, o login do usuário já vale como ADC).\n' +
      'A chave NUNCA deve ser commitada no repositório.'
    );
  }
  return admin.firestore();
}

// ── Serialização ────────────────────────────────────────────────────────
// Converte valores do Firestore para JSON. Tipos sem equivalente em JSON
// viram marcadores { __type, ... } que o restore reverte.

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function serializeValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) return value.map(serializeValue);
  if (Buffer.isBuffer(value)) {
    return { __type: 'bytes', base64: value.toString('base64') };
  }
  if (typeof value === 'object') {
    // Timestamp do Firestore: tem toDate() e seconds/nanoseconds.
    if (typeof value.toDate === 'function' && typeof value.seconds === 'number') {
      return { __type: 'timestamp', value: value.toDate().toISOString() };
    }
    // GeoPoint: latitude/longitude numéricos.
    if (typeof value.latitude === 'number' && typeof value.longitude === 'number') {
      return { __type: 'geopoint', latitude: value.latitude, longitude: value.longitude };
    }
    // DocumentReference: tem path (string) e get().
    if (typeof value.path === 'string' && typeof value.get === 'function') {
      return { __type: 'reference', path: value.path };
    }
    // Objeto comum: serializa cada campo recursivamente.
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = serializeValue(item);
    return out;
  }
  throw new Error(`Tipo não serializável no dump: ${typeof value}`);
}

async function dumpDocument(docRef, readCounter) {
  const snap = await docRef.get();
  readCounter.count += 1;
  if (!snap.exists) return null;
  const data = serializeValue(snap.data() || {});
  const subcollections = {};
  // listCollections() não consome leituras; só os get() contam.
  const subcolRefs = await docRef.listCollections();
  for (const subRef of subcolRefs) {
    const dumped = await dumpCollectionRefs(subRef, readCounter);
    subcollections[subRef.id] = dumped;
  }
  const doc = { id: snap.id, path: docRef.path, data };
  if (Object.keys(subcollections).length > 0) doc.subcollections = subcollections;
  return doc;
}

async function dumpCollectionRefs(collectionRef, readCounter) {
  const docRefs = await collectionRef.listDocuments();
  const documents = [];
  for (const docRef of docRefs) {
    const doc = await dumpDocument(docRef, readCounter);
    if (doc) documents.push(doc);
  }
  return { count: documents.length, documents };
}

function countDocuments(node) {
  let total = node.count || 0;
  for (const doc of node.documents || []) {
    for (const sub of Object.values(doc.subcollections || {})) total += countDocuments(sub);
  }
  return total;
}

// Executa o dump contra um `db` já inicializado (ou stub de teste).
// Retorna { filePath, dumpedAt, collections, totalDocuments, estimatedReads, sizeBytes }.
async function runDump(db, options, log = console.log) {
  const dumpedAt = new Date();
  const outDir = path.resolve(options.out);
  fs.mkdirSync(outDir, { recursive: true });
  // dumpedAt ISO (UTC): AAAA-MM-DDTHH:mm:ss.sssZ → nome: pacemaker-dump-AAAA-MM-DD-HHmm.json
  const iso = dumpedAt.toISOString();
  const stamp = `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`;
  const fileName = `pacemaker-dump-${stamp}.json`;
  const filePath = path.join(outDir, fileName);

  const readCounter = { count: 0 };
  const collections = {};
  for (const name of options.collections) {
    collections[name] = await dumpCollectionRefs(db.collection(name), readCounter);
  }

  const payload = {
    format: DUMP_FORMAT,
    version: DUMP_VERSION,
    projectId: options.projectId,
    database: DEFAULT_DATABASE,
    dumpedAt: dumpedAt.toISOString(),
    collections,
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  const sizeBytes = fs.statSync(filePath).size;

  let totalDocuments = 0;
  for (const [name, node] of Object.entries(collections)) {
    const count = countDocuments(node);
    totalDocuments += count;
    log(`  ${name}: ${count} documento(s)`);
  }
  log(`Dump concluído: ${totalDocuments} documento(s) em ${options.collections.length} coleção(ões).`);
  log(`Leituras estimadas do Firestore: ${readCounter.count} (cota gratuita: 50 mil/dia).`);
  log(`Arquivo: ${filePath} (${(sizeBytes / 1024).toFixed(1)} KB)`);
  log('Guarde este arquivo fora do repositório, com cópia externa.');
  return { filePath, dumpedAt: payload.dumpedAt, collections, totalDocuments, estimatedReads: readCounter.count, sizeBytes };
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
    const db = initDb(options);
    await runDump(db, options);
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
  hasAdcCredentials,
  normalizeAdminNamespace,
  loadAdmin,
  serializeValue,
  dumpCollectionRefs,
  countDocuments,
  runDump,
  DEFAULT_COLLECTIONS,
  DEFAULT_PROJECT_ID,
  DUMP_FORMAT,
  DUMP_VERSION,
};
