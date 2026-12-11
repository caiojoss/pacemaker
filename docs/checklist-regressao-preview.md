# Checklist de regressão e aprovação de Preview

Usar em todo PR antes do merge. Marcar só o que o PR toca; login/CSP/Coach são
obrigatórios quando o PR mexe em `index.html`, `vercel.json` ou `api/`.

## Sempre
- [ ] CI verde (suite completa, sem teste novo falhando)
- [ ] Preview abre sem erro visível; console sem violação de CSP nova
- [ ] Dashboard carrega com dados existentes (não só sessão limpa)

## Login e conta (incidente 11/12: CSP sem `apis.google.com` quebrou o popup)
- [ ] Login Google pelo popup conclui no aparelho real
- [ ] Logout e login de novo mantêm os dados sincronizados
- [ ] Sessão anônima continua 100% local (nada sobe pro Firestore)

## Coach
- [ ] Resposta real e contextual (não mock, não "indisponível")
- [ ] Data/dia da semana corretos; não duplica treino já planejado
- [ ] Pedir plano da semana: modal abre quando deve e fecha sem salvar
- [ ] Confirmar plano salva no Planner; cancelar não salva nada

## Planner e treinos
- [ ] Semana atual e próxima mostram planejado vs executado certos
- [ ] Registrar/editar treino persiste após recarregar

## Strava
- [ ] Sync puxa atividade recente; desconectado mostra estado correto

## Offline e erros
- [ ] Offline: Coach responde em modo offline marcado, sem travar o input
- [ ] Erro do proxy aparece como erro, nunca como resposta do Coach

## Rules (quando o PR toca `firestore.rules`)
- [ ] Casos validados no Playground do Firebase Console
- [ ] Publicação manual no console feita DEPOIS do merge e confirmada
      recarregando o editor (merge não publica rules)

## Aprovação
- Merge é do Caio. PR de alto risco (auth, CSP, rules, sync) vai separado,
  nunca em lote, com rollback conhecido antes do merge.
