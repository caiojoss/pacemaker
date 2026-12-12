# Variáveis de ambiente por ambiente (issue #6)

Auditoria feita a partir do código em 11/12/2026 (`api/`, `scripts/`,
`index.html`). **Nenhum valor secreto neste documento** — só nomes, onde
são lidas, o que acontece sem elas e o que deve existir em cada
ambiente da Vercel (Production / Preview / Development).

Regra geral: o front (`index.html`) **não lê env var nenhuma** — config
pública do Firebase e site key do App Check vão no código por design
(identificam o projeto, não são segredo; o acesso é imposto por rules +
auth server-side). Todo segredo vive só nas funções serverless.

## Inventário

| Variável | Lida em | Segredo? | Sem ela | Production | Preview |
|---|---|---|---|---|---|
| `GEMINI_API_KEY` | `api/gemini/generate.js` | **Sim** | Coach responde `500 SERVER_CONFIG` | Obrigatória | Ver risco abaixo |
| `STRAVA_CLIENT_ID` | `api/strava/token.js` | Não (id público do app) | Strava responde `500` | Obrigatória p/ Strava | Idem |
| `STRAVA_CLIENT_SECRET` | `api/strava/token.js` | **Sim** | Strava responde `500` | Obrigatória p/ Strava | Ver risco abaixo |
| `APP_CHECK_ENFORCE` | `api/_auth.js` (`=== 'true'`) | Não | Enforcement desligado (token inválido só loga) | **`true`** | **Não definir** (ou `false`) |
| `FIREBASE_PROJECT_ID` | `api/_auth.js`, `api/gemini/generate.js` | Não | Fallback `pacemaker-85909` no código | Recomendada explícita | Idem |
| `FIREBASE_PROJECT_NUMBER` | `api/_auth.js` | Não | Fallback no código | Opcional | Opcional |
| `GEMINI_USER_DAILY_LIMIT` | `api/gemini/generate.js` | Não | Default `50`/usuário/dia | Opcional (só p/ ajustar) | Opcional — ver nota |
| `GEMINI_GLOBAL_DAILY_LIMIT` | `api/gemini/generate.js` | Não | Default `1000`/dia (em memória, best-effort) | Opcional | Opcional — ver nota |
| `GOOGLE_APPLICATION_CREDENTIALS` | `scripts/firestore-dump.js` (+ restore) | Caminho p/ credencial | Scripts usam ADC do ambiente (Cloud Shell) | Não se aplica (script local/Cloud Shell) | Não se aplica |
| `VERCEL_GIT_COMMIT_SHA`, `VERCEL_ENV` | `api/_log.js` (issue #14) | Não | Release/env viram `local` nos logs | Automáticas da Vercel | Automáticas da Vercel |

## Staging Firebase no Preview

O Preview da Vercel usa o projeto Firebase `pacemaker-staging` (Spark),
enquanto Production continua em `pacemaker-85909`. A seleção acontece no
front por hostname:

- Hostname terminado em `-caiojoss-projects.vercel.app`, `localhost` ou
  `127.0.0.1`: config pública do Firebase de staging.
- Qualquer outro hostname: config pública de produção (fallback seguro).

As variáveis de **Preview** já devem apontar o backend para staging:
`FIREBASE_PROJECT_ID=pacemaker-staging`,
`FIREBASE_PROJECT_NUMBER=650799308502` e `GEMINI_USER_DAILY_LIMIT=20`.

Quando staging está ativo, o app mostra o selo discreto `STAGING` e não
inicializa App Check: a site key existente pertence ao domínio de produção e
o backend de Preview roda sem `APP_CHECK_ENFORCE`. Production não muda esse
comportamento e continua inicializando App Check normalmente.

## O que muda entre Production e Preview

- **App Check**: enforcement só em Production (`APP_CHECK_ENFORCE=true`
  só lá — ver `docs/app-check-setup.md` e `docs/runbook.md`). Em
  Preview, chamada sem token App Check válido passa (com log), o que
  permite testar o Coach no Preview sem o reCAPTCHA do domínio de
  produção. **Não** copiar essa variável para Preview sem antes
  registrar o domínio do Preview no App Check, senão o Coach do
  Preview quebra com `401 APP_CHECK_REQUIRED`.
- **Firebase**: Preview e desenvolvimento local usam
  `pacemaker-staging`; login, sync e contadores persistentes desses
  ambientes não escrevem no projeto de produção.
- **Rate limit**: o contador persistente por usuário do Preview vive no
  Firestore de staging. O limite diário de Preview é configurado para 20
  pelo `GEMINI_USER_DAILY_LIMIT`; o contador global continua em memória por
  instância.

## Riscos de Preview com credencial de produção

1. **Cota e custo**: `GEMINI_API_KEY` em Preview significa que qualquer
   Preview (URL pública, sem login para abrir a página) pode consumir
   a cota do Gemini — mitigado por auth obrigatória no proxy + rate
   limit, mas a chave é a mesma de produção: vazamento/abuso num
   Preview afeta produção. Ideal futuro: chave Gemini separada (e com
   cota menor) só para Preview.
2. **Strava**: `STRAVA_CLIENT_SECRET` em Preview idem — o segredo é do
   app Strava único; não há app Strava de staging. O fluxo OAuth em
   Preview também esbarra no domínio de callback cadastrado no Strava
   (issue #8).
3. **Regras e migrações**: o isolamento de dados resolve o risco de Preview
   escrever em produção, mas não substitui a revisão de rules/migrações.
   Publicação de rules continua fora do fluxo de Preview e exige validação
   própria.

## Checklist de conferência (painel da Vercel, manual)

- [ ] Production: `GEMINI_API_KEY`, `STRAVA_CLIENT_ID`,
      `STRAVA_CLIENT_SECRET`, `APP_CHECK_ENFORCE=true` presentes.
- [ ] Preview: `APP_CHECK_ENFORCE` **ausente** ou `false`.
- [ ] Preview: `FIREBASE_PROJECT_ID=pacemaker-staging`,
      `FIREBASE_PROJECT_NUMBER=650799308502` e
      `GEMINI_USER_DAILY_LIMIT=20` presentes.
- [ ] Preview/local exibem o selo `STAGING`; Production não o exibe.
- [ ] Nenhuma env var com prefixo de exposição ao cliente
      (`NEXT_PUBLIC_`/`VITE_` etc.) — o front não precisa de nenhuma.
- [ ] Ao rotacionar `GEMINI_API_KEY`/`STRAVA_CLIENT_SECRET`, trocar em
      todos os ambientes onde ela existe e redeployar (ver `SECURITY.md`).
