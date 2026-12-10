'use strict';
// Testes dos scripts de backup scripts/firestore-dump.js e
// scripts/firestore-restore.js — node puro, sem dependências e sem
// tocar no Firestore de produção. O Firestore é um stub em memória
// (coleções users/feedback/usage, com subcoleção e todos os tipos
// especiais: Timestamp, GeoPoint, Reference e Bytes).
//
// Cobre: formato do dump (coleções, contagens, subcoleções, nome do
// arquivo com data, marcadores de tipos), resumo sem vazar conteúdo
// dos documentos, dry-run do restore (valida sem escrever), apply com
// --confirm (merge, desserialização, lotes), recusa de --apply sem
// --confirm e rejeição de dumps inválidos (formato, versão, projeto,
// marcador desconhecido, documento sem id), normalização do namespace
// do firebase-admin v13/v14 e fallback de bytes para Buffer.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dumpScript = require('../scripts/firestore-dump.js');
const restoreScript = require('../scripts/firestore-restore.js');

// ── Stubs do Firestore ──────────────────────────────────────────────────

class FakeTimestamp {
  constructor(date) {
    this._date = date instanceof Date ? date : new Date(date);
    this.seconds = Math.floor(this._date.getTime() / 1000);
    this.nanoseconds = (this._date.getTime() % 1000) * 1e6;
  }

  static fromDate(date) {
    return new FakeTimestamp(date);
  }

  toDate() {
    return this._date;
  }
}

class FakeGeoPoint {
  constructor(latitude, longitude) {
    this.latitude = latitude;
    this.longitude = longitude;
  }
}

class FakeBytes {
  static fromBase64String(base64) {
    return Buffer.from(base64, 'base64');
  }
}

class FakeDocRef {
  constructor(collectionRef, id, data, subcollections = {}) {
    this.id = id;
    this.path = `${collectionRef.path}/${id}`;
    this._data = data;
    this._subcollections = subcollections;
    this.parent = collectionRef;
    this.setCalls = [];
  }

  async get() {
    return { exists: true, id: this.id, data: () => this._data, ref: this };
  }

  async listCollections() {
    return Object.values(this._subcollections);
  }

  async set(data, options) {
    this.setCalls.push({ data, options });
  }
}

class FakeCollectionRef {
  constructor(db, name) {
    this.id = name;
    this.path = name;
    this._db = db;
    this._docs = [];
  }

  addDoc(id, data, subcollections = {}) {
    const ref = new FakeDocRef(this, id, data, subcollections);
    this._docs.push(ref);
    this._db._register(ref);
    return ref;
  }

  async listDocuments() {
    return [...this._docs];
  }
}

class FakeDb {
  constructor() {
    this._collections = new Map();
    this._refs = new Map();
    this._batchSets = [];
  }

  _register(ref) {
    this._refs.set(ref.path, ref);
    for (const sub of Object.values(ref._subcollections)) {
      for (const doc of sub._docs) this._register(doc);
    }
  }

  collection(name) {
    if (!this._collections.has(name)) this._collections.set(name, new FakeCollectionRef(this, name));
    return this._collections.get(name);
  }

  doc(docPath) {
    if (!this._refs.has(docPath)) {
      const parts = docPath.split('/');
      const id = parts[parts.length - 1];
      const parentPath = parts.slice(0, -1).join('/');
      const parent = { id: parentPath.split('/').pop(), path: parentPath };
      const ref = new FakeDocRef(parent, id, null);
      ref.path = docPath;
      this._refs.set(docPath, ref);
    }
    return this._refs.get(docPath);
  }

  batch() {
    const self = this;
    return {
      set(ref, data, options) {
        self._batchSets.push({ ref, data, options });
      },
      async commit() {
        for (const call of self._batchSets) await call.ref.set(call.data, call.options);
      },
    };
  }
}

const fakeAdmin = {
  firestore: {
    Timestamp: FakeTimestamp,
    GeoPoint: FakeGeoPoint,
    Bytes: FakeBytes,
  },
};

function buildFakeDb() {
  const db = new FakeDb();
  const sessions = new FakeCollectionRef(db, 'sessions');
  const sessionRef = new FakeDocRef(
    { id: 'sessions', path: 'users/u1/sessions' },
    's1',
    { startedAt: new FakeTimestamp('2026-12-09T10:00:00.000Z'), km: 5 }
  );
  sessions._docs.push(sessionRef);
  db._register(sessionRef);

  const users = db.collection('users');
  users.addDoc('u1', {
    name: 'SEGREDO-DO-USUARIO-12345',
    createdAt: new FakeTimestamp('2026-12-01T08:00:00.000Z'),
    home: new FakeGeoPoint(-23.55, -46.63),
    avatar: Buffer.from('bytes-de-teste', 'utf8'),
    friend: null,
  }, { sessions });
  users.addDoc('u2', {
    name: 'Outro usuário',
    friend: users._docs[0],
  });

  const feedback = db.collection('feedback');
  feedback.addDoc('f1', {
    type: 'sugestao',
    message: 'mensagem secreta de feedback 98765',
    version: 'v1.0',
    screen: 'coach',
    browser: 'chrome',
    device: 'desktop',
    uid: 'u1',
    createdAt: '2026-12-09T12:00:00.000Z',
  });

  const usage = db.collection('usage');
  usage.addDoc('u1', { day: '2026-12-09', count: 3 });

  return db;
}

function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  return Promise.resolve()
    .then(fn)
    .finally(() => { console.log = original; })
    .then((result) => ({ result, lines }));
}

// ── Dump ────────────────────────────────────────────────────────────────

test('dump: gera JSON datado com coleções, contagens e subcoleções', async () => {
  const db = buildFakeDb();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pacemaker-dump-'));
  try {
    const { result, lines } = await captureLogs(() => dumpScript.runDump(db, {
      projectId: 'pacemaker-85909',
      out: outDir,
      collections: ['users', 'feedback', 'usage'],
    }));
    assert.match(path.basename(result.filePath), /^pacemaker-dump-\d{4}-\d{2}-\d{2}-\d{4}\.json$/);
    assert.equal(result.totalDocuments, 5); // 2 users + 1 feedback + 1 usage + 1 doc na subcoleção
    assert.equal(result.estimatedReads, 5);
    const payload = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
    assert.equal(payload.format, 'pacemaker-firestore-dump');
    assert.equal(payload.version, 1);
    assert.equal(payload.projectId, 'pacemaker-85909');
    assert.equal(payload.collections.users.count, 2);
    assert.equal(payload.collections.feedback.count, 1);
    assert.equal(payload.collections.usage.count, 1);
    const u1 = payload.collections.users.documents.find((d) => d.id === 'u1');
    assert.equal(u1.path, 'users/u1');
    assert.equal(u1.subcollections.sessions.count, 1);
    assert.equal(u1.subcollections.sessions.documents[0].id, 's1');
    assert.deepEqual(u1.data.createdAt, { __type: 'timestamp', value: '2026-12-01T08:00:00.000Z' });
    assert.deepEqual(u1.data.home, { __type: 'geopoint', latitude: -23.55, longitude: -46.63 });
    assert.deepEqual(u1.data.avatar, { __type: 'bytes', base64: Buffer.from('bytes-de-teste', 'utf8').toString('base64') });
    const u2 = payload.collections.users.documents.find((d) => d.id === 'u2');
    assert.deepEqual(u2.data.friend, { __type: 'reference', path: 'users/u1' });
    // O resumo impresso nunca vaza conteúdo dos documentos.
    const joined = lines.join('\n');
    assert.ok(!joined.includes('SEGREDO-DO-USUARIO-12345'), 'resumo vazou dado do usuário');
    assert.ok(!joined.includes('mensagem secreta de feedback 98765'), 'resumo vazou dado do feedback');
    assert.ok(joined.includes('users: 3 documento(s)'));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('dump: parseArgs entende --help, --collections e rejeita opção desconhecida', () => {
  assert.equal(dumpScript.parseArgs(['--help']).help, true);
  assert.deepEqual(dumpScript.parseArgs(['--collections', 'users,feedback']).collections, ['users', 'feedback']);
  assert.throws(() => dumpScript.parseArgs(['--nada']), /Opção desconhecida/);
  assert.throws(() => dumpScript.parseArgs(['--key']), /Falta o valor/);
});

test('dump: respeita --collections', async () => {
  const db = buildFakeDb();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pacemaker-dump-'));
  try {
    const { result } = await captureLogs(() => dumpScript.runDump(db, {
      projectId: 'pacemaker-85909',
      out: outDir,
      collections: ['feedback'],
    }));
    assert.equal(result.totalDocuments, 1);
    const payload = JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
    assert.deepEqual(Object.keys(payload.collections), ['feedback']);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

// ── Restore ─────────────────────────────────────────────────────────────

async function makeDumpPayload() {
  const db = buildFakeDb();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pacemaker-dump-'));
  try {
    const { result } = await captureLogs(() => dumpScript.runDump(db, {
      projectId: 'pacemaker-85909',
      out: outDir,
      collections: ['users', 'feedback', 'usage'],
    }));
    return JSON.parse(fs.readFileSync(result.filePath, 'utf8'));
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

test('restore: dry-run valida e planeja sem escrever nada', async () => {
  const payload = await makeDumpPayload();
  const db = new FakeDb();
  const { result, lines } = await captureLogs(() => restoreScript.runRestore(db, fakeAdmin, payload, {
    projectId: 'pacemaker-85909',
    apply: false,
    confirm: false,
  }));
  assert.equal(result.dryRun, true);
  assert.equal(result.written, 0);
  assert.equal(result.total, 5);
  assert.equal(db._batchSets.length, 0);
  assert.ok(lines.join('\n').includes('DRY-RUN'));
});

test('restore: --apply sem --confirm é recusado', async () => {
  const payload = await makeDumpPayload();
  const db = new FakeDb();
  await assert.rejects(
    () => restoreScript.runRestore(db, fakeAdmin, payload, { projectId: 'pacemaker-85909', apply: true, confirm: false }),
    /--apply exige --confirm/
  );
  assert.equal(db._batchSets.length, 0);
});

test('restore: --apply --confirm escreve com merge e desserializa os tipos', async () => {
  const payload = await makeDumpPayload();
  const target = new FakeDb();
  // Registra os refs de destino para conferir a referência restaurada.
  const targetU1 = target.collection('users').addDoc('u1', {});
  const { result } = await captureLogs(() => restoreScript.runRestore(target, fakeAdmin, payload, {
    projectId: 'pacemaker-85909',
    apply: true,
    confirm: true,
  }));
  assert.equal(result.dryRun, false);
  assert.equal(result.written, 5);
  assert.equal(target._batchSets.length, 5);
  for (const call of target._batchSets) {
    assert.deepEqual(call.options, { merge: true });
  }
  const u1Write = target._batchSets.find((c) => c.ref.path === 'users/u1');
  assert.ok(u1Write.data.createdAt instanceof FakeTimestamp);
  assert.equal(u1Write.data.createdAt.toDate().toISOString(), '2026-12-01T08:00:00.000Z');
  assert.ok(u1Write.data.home instanceof FakeGeoPoint);
  assert.equal(u1Write.data.home.latitude, -23.55);
  assert.ok(Buffer.isBuffer(u1Write.data.avatar));
  assert.equal(u1Write.data.avatar.toString('utf8'), 'bytes-de-teste');
  const u2Write = target._batchSets.find((c) => c.ref.path === 'users/u2');
  assert.equal(u2Write.data.friend, targetU1);
  const sessionWrite = target._batchSets.find((c) => c.ref.path === 'users/u1/sessions/s1');
  assert.ok(sessionWrite, 'subcoleção também é restaurada');
  assert.equal(sessionWrite.data.km, 5);
});

test('restore: rejeita dumps inválidos', async () => {
  const good = await makeDumpPayload();
  const db = new FakeDb();
  const base = { projectId: 'pacemaker-85909', apply: false, confirm: false };

  const badFormat = { ...good, format: 'outro-formato' };
  await assert.rejects(() => restoreScript.runRestore(db, fakeAdmin, badFormat, base), /Formato de dump desconhecido/);

  const badVersion = { ...good, version: 99 };
  await assert.rejects(() => restoreScript.runRestore(db, fakeAdmin, badVersion, base), /Versão de dump não suportada/);

  const wrongProject = { ...good, projectId: 'outro-projeto' };
  await assert.rejects(() => restoreScript.runRestore(db, fakeAdmin, wrongProject, base), /outro-projeto/);
  // ... salvo com --allow-different-project.
  const ok = await captureLogs(() => restoreScript.runRestore(db, fakeAdmin, wrongProject, { ...base, allowDifferentProject: true }));
  assert.equal(ok.result.dryRun, true);

  const badMarker = JSON.parse(JSON.stringify(good));
  badMarker.collections.users.documents[0].data.createdAt = { __type: 'inexistente', value: 'x' };
  await assert.rejects(() => restoreScript.runRestore(db, fakeAdmin, badMarker, base), /Marcador desconhecido/);

  const noId = JSON.parse(JSON.stringify(good));
  delete noId.collections.feedback.documents[0].id;
  await assert.rejects(() => restoreScript.runRestore(db, fakeAdmin, noId, base), /sem id válido/);

  const noCollection = JSON.parse(JSON.stringify(good));
  await assert.rejects(
    () => restoreScript.runRestore(db, fakeAdmin, noCollection, { ...base, collections: ['inexistente'] }),
    /não existe no dump/
  );
});

test('restore: parseArgs exige --file e entende --apply/--confirm', () => {
  assert.throws(() => restoreScript.parseArgs([]), /Falta --file/);
  const opts = restoreScript.parseArgs(['--file', 'dump.json', '--apply', '--confirm']);
  assert.equal(opts.apply, true);
  assert.equal(opts.confirm, true);
  assert.equal(restoreScript.parseArgs(['--help']).help, true);
});

test('admin: normalizeAdminNamespace passa a v13 sem tocar', () => {
  const fakeV13 = {
    credential: { cert: () => 'cert', applicationDefault: () => 'adc' },
    firestore: () => 'db',
    initializeApp: () => {},
  };
  assert.equal(dumpScript.normalizeAdminNamespace(fakeV13), fakeV13);
});

test('admin: normalizeAdminNamespace reconstrói a forma clássica na v14', () => {
  const fakeDb = { marker: 'db' };
  const fakeV14 = {
    initializeApp() {},
    applicationDefault: () => ({ kind: 'adc' }),
    cert: () => ({ kind: 'cert' }),
  };
  const fakeFirestoreLib = {
    getFirestore: () => fakeDb,
    Timestamp: FakeTimestamp,
    GeoPoint: FakeGeoPoint,
    Bytes: FakeBytes,
  };
  const admin = dumpScript.normalizeAdminNamespace(fakeV14, fakeFirestoreLib);
  assert.equal(admin.credential.applicationDefault().kind, 'adc');
  assert.equal(admin.credential.cert().kind, 'cert');
  assert.equal(admin.firestore(), fakeDb);
  assert.equal(admin.firestore.Timestamp, FakeTimestamp);
  assert.equal(admin.firestore.GeoPoint, FakeGeoPoint);
  assert.equal(admin.firestore.Bytes, FakeBytes);
});

test('admin: normalizeAdminNamespace rejeita namespace desconhecido', () => {
  assert.throws(() => dumpScript.normalizeAdminNamespace({}), /não reconhecida/);
  assert.throws(() => dumpScript.normalizeAdminNamespace(null), /não reconhecida/);
});

test('restore: bytes sem firestore.Bytes vira Buffer', () => {
  const noBytes = { firestore: { Timestamp: FakeTimestamp, GeoPoint: FakeGeoPoint } };
  const out = restoreScript.deserializeValue({ __type: 'bytes', base64: 'aGk=' }, noBytes, () => {});
  assert.ok(Buffer.isBuffer(out));
  assert.equal(out.toString(), 'hi');
});
