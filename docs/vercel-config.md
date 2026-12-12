# Configuração da Vercel — PACEMAKER (#5)

Formalização da configuração vigente em 12/12/2026. Valores de segredos nunca
ficam aqui; só nomes, escopos e onde conferir.

## Projeto

- Projeto: `pacemaker` (plano Hobby), produção em
  https://pacemaker-hazel.vercel.app
- Deploy automático a cada merge na `main` (squash-only + ruleset
  "Protect main": PR obrigatório, check "Test and lint" verde, branch
  atualizada).
- Cada PR gera um Preview próprio (`pacemaker-git-<branch>-...vercel.app`).

## Ambientes

| Ambiente | Firebase | Observação |
|---|---|---|
| Production | `pacemaker-85909` | Dados reais; App Check com enforcement |
| Preview | `pacemaker-staging` | Selo STAGING na tela; rules próprias publicadas |
| Development | — | Não usado |

A troca é por hostname no front (config pública de staging) e pelas
variáveis `FIREBASE_PROJECT_ID`/`FIREBASE_PROJECT_NUMBER` no escopo Preview
(ver `docs/variaveis-ambiente.md`).

## Variáveis de ambiente (escopos)

- Production: chaves do proxy Gemini, Strava, Firebase Admin, limites.
- Preview: sobrescreve projeto Firebase para staging e reduz
  `GEMINI_USER_DAILY_LIMIT` para 20.
- Risco documentado e aceito: Preview compartilha a chave Gemini e as
  credenciais Strava de produção (limites menores mitigam).

## Headers e CSP

Definidos em `vercel.json` (versionado): CSP em enforcement — **não remover
`apis.google.com` do script-src** (quebra o login Google; PR #49/#52) —,
`browser.sentry-cdn.com` (script) e `*.ingest.us.sentry.io` (connect) para o
Sentry.

## Observabilidade

- Web Analytics ativo (custom events são Pro; código pronto, aguardando
  beta para assinar).
- Speed Insights ativo.
- Sentry (org `pacemaker-av`, projeto `pacemaker`, plano Developer):
  environment production/preview, release da versão do app, scrub de dados
  pessoais no `beforeSend`. Ver runbook.

## Checklist ao mudar algo no painel

1. Mudou variável? Anotar nome+escopo em `docs/variaveis-ambiente.md`.
2. Mudou domínio/redirect? Testar login Google e Strava em seguida.
3. Preview novo? Confirmar selo STAGING antes de qualquer teste de escrita.
