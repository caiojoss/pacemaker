// /api/_proxy.js
//
// Infra compartilhada dos proxies Gemini (/api/gemini/generate — Coach —
// e /api/food/analyze — análise de refeição por foto): CORS allowlist,
// janela diária America/Sao_Paulo, limite em memória e limite por
// usuário persistente no Firestore (doc usage/{uid}, via REST com o ID
// Token do próprio usuário — sem credencial de servidor).
//
// A cota persistente é a MESMA para Coach e Food: um único contador
// usage/{uid} com teto GEMINI_USER_DAILY_LIMIT (default 50/dia). Isso é
// deliberado: contador separado exigiria coleção/rules novas, e o teto
// compartilhado já protege custo/quota da chave. As rules da coleção
// usage só permitem ao dono criar com count==1 e incrementar de 1 em 1
// (ou resetar para 1 quando o dia muda), rejeitando dia futuro.

const { logEvent } = require('./_log');

// ── CORS: allowlist explícita (launch hardening) ─────────────────────────
// Produção + previews do projeto + localhost (dev). Previews da Vercel têm
// host dinâmico (pacemaker-<hash>-caiojoss-projects.vercel.app), por isso o
// padrão cobre pacemaker-*.vercel.app — qualquer outro *.vercel.app (de
// outro projeto) continua bloqueado. Tradeoff documentado: a allowlist não
// pode ser uma lista fechada de hosts, senão cada Preview Deployment novo
// quebraria a validação manual; o padrão restrito ao prefixo do projeto é
// o meio-termo. O endpoint continua exigindo ID Token válido, então CORS
// aqui é defesa em profundidade, não a única barreira.
const ALLOWED_ORIGINS = [
  'https://pacemaker-hazel.vercel.app',
];
const ALLOWED_ORIGIN_PATTERNS = [
  /^https:\/\/pacemaker-[a-z0-9-]+\.vercel\.app$/,
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];

function isAllowedOrigin(origin) {
  if (!origin || typeof origin !== 'string') return false;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  return ALLOWED_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Firebase-AppCheck');
}

// ── Limite de uso (em memória, best-effort) ─────────────────────────────
// Chave: `${uid}:${yyyy-mm-dd}` e `global:${yyyy-mm-dd}`. Instâncias
// serverless novas começam zeradas — o limite é uma proteção contra abuso
// casual, não contabilidade exata. Desde o launch hardening, o limite por
// usuário também é persistido no Firestore (ver seção abaixo); o contador
// em memória continua como segunda camada e o global continua só aqui.
const _usage = new Map();

// Janela diária em America/Sao_Paulo (antes era UTC: o "dia" virava às
// 21h de Brasília). Docs antigos gravados com dia UTC fazem rollover
// normalmente — dia passado reseta a contagem para 1 no bump.
const _dayPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Sao_Paulo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
function todayKey(now = new Date()) {
  const parts = {};
  for (const p of _dayPartsFmt.formatToParts(now)) parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function usageCount(key) {
  const entry = _usage.get(key);
  if (!entry || entry.day !== todayKey()) return 0;
  return entry.count;
}

function usageBump(key) {
  const entry = _usage.get(key);
  if (!entry || entry.day !== todayKey()) {
    _usage.set(key, { day: todayKey(), count: 1 });
  } else {
    entry.count += 1;
  }
}

// ── Limite por usuário persistente no Firestore (launch hardening) ───────
// O proxy não tem credencial de servidor (sem Admin SDK, sem service
// account no repo), então ele fala com o Firestore REST usando o próprio
// ID Token do usuário da chamada — o mesmo token que já autentica o
// proxy. As regras em firestore.rules (coleção `usage`) garantem que cada
// usuário só lê/escreve o próprio doc `usage/{uid}` e só com o formato
// exato { day, count }, create com count==1 e update incrementando de 1
// em 1 (ou reset para 1 quando o dia muda). Se o Firestore falhar, as
// funções abaixo retornam null e o handler cai para o limite em memória
// (fail-open por disponibilidade — o Coach não pode cair porque o
// contador falhou). Concorrência: leitura+escrita sem transação — duas
// chamadas simultâneas podem estourar o limite em 1; aceitável para um
// limitador (o contador em memória cobre a mesma instância).
function firestoreProjectId() {
  return process.env.FIREBASE_PROJECT_ID || 'pacemaker-85909';
}

function firestoreRestBase() {
  return `https://firestore.googleapis.com/v1/projects/${firestoreProjectId()}/databases/(default)/documents`;
}

async function readUserUsage(idToken, uid) {
  const url = `${firestoreRestBase()}/usage/${encodeURIComponent(uid)}`;
  let r;
  try {
    r = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  } catch (e) {
    throw new Error(`firestore-network: ${e.message}`);
  }
  if (r.status === 404) return null; // doc ainda não existe: cota zerada
  if (!r.ok) throw new Error(`firestore HTTP ${r.status}`);
  const doc = await r.json();
  const day = doc && doc.fields && doc.fields.day && doc.fields.day.stringValue;
  const count = doc && doc.fields && doc.fields.count
    ? Number(doc.fields.count.integerValue) : NaN;
  if (typeof day !== 'string' || !Number.isFinite(count)) {
    throw new Error('firestore-doc-invalido');
  }
  return { day, count };
}

async function writeUserUsage(idToken, uid, day, count, exists) {
  const fields = {
    day: { stringValue: day },
    count: { integerValue: String(count) },
  };
  const url = exists
    ? `${firestoreRestBase()}/usage/${encodeURIComponent(uid)}?updateMask.fieldPaths=count&updateMask.fieldPaths=day`
    : `${firestoreRestBase()}/usage?documentId=${encodeURIComponent(uid)}`;
  let r;
  try {
    r = await fetch(url, {
      method: exists ? 'PATCH' : 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields }),
    });
  } catch (e) {
    throw new Error(`firestore-network: ${e.message}`);
  }
  if (!r.ok) {
    const err = new Error(`firestore-write HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
}

// Lê a cota persistente do usuário. Retorna null se o Firestore estiver
// indisponível (o handler usa o limite em memória) ou
// { limited, current } — current é { day, count } | null (sem doc ainda).
async function checkUserUsagePersistent(idToken, uid, limit, service = 'gemini/generate') {
  let current;
  try {
    current = await readUserUsage(idToken, uid);
  } catch (e) {
    logEvent('warn', service, 'USAGE_PERSISTENT_UNAVAILABLE', { stage: 'usage-read', upstreamStatus: e.status });
    return null;
  }
  const today = todayKey();
  if (current && current.day > today) {
    // Dia futuro no doc: usuário legítimo nunca tem isso (o proxy só
    // grava hoje ou dias passados). É o bypass clássico — gravar um dia
    // futuro direto no Firestore para o contador nunca reconhecer o doc
    // como de hoje. Fail-closed SÓ neste caso anômalo: trata como limite
    // atingido em vez de uso zero. Falha de rede/Firestore continua
    // fail-open (retorno null acima). As rules também rejeitam escrita
    // com dia futuro — defesa em profundidade.
    logEvent('warn', service, 'USAGE_FUTURE_DAY', { stage: 'usage-read' });
    return { limited: true, current };
  }
  if (current && current.day === today && current.count >= limit) {
    return { limited: true, current };
  }
  return { limited: false, current: current || null };
}

// Grava o uso após uma resposta válida. `prior` é o retorno de
// checkUserUsagePersistent. Nunca lança — falha de escrita só gera log
// (a resposta do Coach já foi gerada; perder 1 contagem é melhor que
// falhar a chamada).
async function bumpUserUsagePersistent(idToken, uid, prior, service = 'gemini/generate') {
  const today = todayKey();
  const exists = !!(prior && prior.current);
  const nextCount = exists && prior.current.day === today ? prior.current.count + 1 : 1;
  try {
    await writeUserUsage(idToken, uid, today, nextCount, exists);
  } catch (e) {
    if (e.status === 409 && !exists) {
      // Corrida: o doc foi criado entre a leitura e a escrita — tenta update.
      try {
        await writeUserUsage(idToken, uid, today, nextCount, true);
        return;
      } catch (e2) {
        logEvent('warn', service, 'USAGE_PERSISTENT_UNAVAILABLE', { stage: 'usage-write-retry', upstreamStatus: e2.status });
        return;
      }
    }
    if (e.status === 404 && exists) {
      // Corrida inversa: o doc sumiu entre a leitura e a escrita — recria.
      try {
        await writeUserUsage(idToken, uid, today, nextCount, false);
        return;
      } catch (e2) {
        logEvent('warn', service, 'USAGE_PERSISTENT_UNAVAILABLE', { stage: 'usage-write-retry', upstreamStatus: e2.status });
        return;
      }
    }
    logEvent('warn', service, 'USAGE_PERSISTENT_UNAVAILABLE', { stage: 'usage-write', upstreamStatus: e.status });
  }
}


module.exports = {
  isAllowedOrigin,
  setCorsHeaders,
  todayKey,
  usageCount,
  usageBump,
  checkUserUsagePersistent,
  bumpUserUsagePersistent,
};
