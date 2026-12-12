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

## O que muda entre Production e Preview hoje

- **App Check**: enforcement só em Production (`APP_CHECK_ENFORCE=true`
  só lá — ver `docs/app-check-setup.md` e `docs/runbook.md`). Em
  Preview, chamada sem token App Check válido passa (com log), o que
  permite testar o Coach no Preview sem o reCAPTCHA do domínio de
  produção. **Não** copiar essa variável para Preview sem antes
  registrar o domínio do Preview no App Check, senão o Coach do
  Preview quebra com `401 APP_CHECK_REQUIRED`.
- **Firebase**: Preview e Production apontam para o **mesmo** projeto
  (`pacemaker-85909`) — não há projeto Firebase de staging. Ou seja,
  login/sync/usage feitos num Preview escrevem nos dados reais.
  Testar Preview logado com a conta real é testar em produção no
  banco; para dados descartáveis, usar sessão anônima/local.
- **Rate limit**: o contador persistente por usuário vive no Firestore
  (mesmo projeto), então uso do Coach em Preview consome a cota diária
  real do usuário. O contador global é em memória por instância e
  separado por deployment.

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
3. **Dados reais**: como o Firebase é compartilhado (acima), Preview
   não é sandbox. Nunca testar migração/rules destrutiva "só no
   Preview" achando que o banco está isolado.

## Checklist de conferência (painel da Vercel, manual)

- [ ] Production: `GEMINI_API_KEY`, `STRAVA_CLIENT_ID`,
      `STRAVA_CLIENT_SECRET`, `APP_CHECK_ENFORCE=true` presentes.
- [ ] Preview: `APP_CHECK_ENFORCE` **ausente** ou `false`.
- [ ] Nenhuma env var com prefixo de exposição ao cliente
      (`NEXT_PUBLIC_`/`VITE_` etc.) — o front não precisa de nenhuma.
- [ ] Ao rotacionar `GEMINI_API_KEY`/`STRAVA_CLIENT_SECRET`, trocar em
      todos os ambientes onde ela existe e redeployar (ver `SECURITY.md`).
