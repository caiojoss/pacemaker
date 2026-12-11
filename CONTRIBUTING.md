# Contribuindo com o PACEMAKER

App de arquivo único (`index.html`) + proxy serverless (`api/`) + Firestore.
Produção: https://pacemaker-hazel.vercel.app (deploy automático da `main`).

## Setup
- Node >= 18. Sem dependências: não há `npm install`.
- Testes: `npm test` (node puro, `tests/*.test.js`). A suite precisa estar
  verde antes e depois da sua mudança; teste novo no padrão existente
  (extração verbatim de `index.html` quando testar função do app).
- Rodar local: sirva a pasta com qualquer servidor estático. Coach, login e
  sync dependem do proxy/Firebase de produção — valide no Preview do PR.

## Fluxo
1. Toda tarefa tem uma Issue. Branch própria a partir da `main` atualizada:
   `feat/ID-descricao`, `fix/ID-descricao`, `docs/ID-descricao`,
   `test/ID-descricao`, `ci/ID-descricao`.
2. Nunca commitar direto na `main`. Commits pequenos e descritivos.
3. PR pra `main` usando o template; referencie a Issue (`Closes #ID` só se
   resolver tudo). O Preview da Vercel é gerado automaticamente.
4. Valide no Preview com `docs/checklist-regressao-preview.md`.
5. **Merge é do Caio** (mantenedor), após validação. PR de alto risco
   (auth, CSP, rules, sync) vai separado, nunca em lote.

## Regras que já custaram caro
- `apis.google.com` na CSP é obrigatório (o SDK do Firebase Auth injeta
  script dele em runtime pro popup de login). Não remova.
- Mergear `firestore.rules` NÃO publica as rules: publicação é manual no
  Firebase Console, depois do merge, validando no Playground.
- `systemPrompt` do Coach tem teto no proxy (8.000 chars); o bloco de
  memória usa orçamento dinâmico. Não estoure.
- Nenhum segredo no cliente nem no repo. Chaves só em variáveis de
  ambiente da Vercel (ver `SECURITY.md`).
- Dados de usuário nunca em commit, issue ou print público.
