# Processo de release e versionamento

## Versionamento
Semver a partir de 1.0.0: MAJOR = mudança incompatível de dados/fluxo,
MINOR = feature nova, PATCH = correção. A versão vive em `package.json` e
no `CHANGELOG.md`.

## Fluxo
1. PRs mergeados na `main` fazem deploy automático de Production (Vercel).
2. Ao fechar um marco: atualizar `CHANGELOG.md` (mover "Não lançado" para a
   versão com data), bump em `package.json` via PR, e após o deploy criar a
   tag `vX.Y.Z` no commit em produção.
3. Notas de release: resumo do changelog + link do deployment + responsável.

## Go / no-go
- CI verde e checklist de regressão cumprido nos PRs do marco.
- Login Google, Coach e sync validados em produção após o deploy.
- Rules publicadas manualmente se houve mudança em `firestore.rules`.

## Rollback
- Código: promover o deployment anterior saudável na Vercel (instantâneo)
  ou revert do merge via PR.
- Rules: republicar a versão anterior no Firebase Console.
- Dados: restore do dump mais recente (ver `docs/backup-firestore.md`),
  nunca direto em produção sem validar contagens no projeto de teste.
