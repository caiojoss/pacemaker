# Runbook — staging, produção e rollback (PACEMAKER)

> **Documento de operação do repositório**
> Data: 10/12/2026 · Projeto Firebase: `pacemaker-85909` (Spark, gratuito)
> Produção: `https://pacemaker-hazel.vercel.app` · Repositório: `caiojoss/pacemaker`
> Estado no momento da escrita: `main` em `5083637` (merge dos PRs #37, #38 e #39).
> Baseado em `docs/engineering-workflow.md`. Itens marcados **a verificar** não foram
> confirmados no painel — não devem ser tratados como verdadeiros até serem checados.

---

## 1. Ambientes — como distinguir Production de Preview

| | Production | Preview |
|---|---|---|
| Origem | `main` (única fonte de mudanças de produção) | Cada Pull Request aberto |
| URL | `https://pacemaker-hazel.vercel.app` | `https://pacemaker-<hash>-caiojoss-projects.vercel.app` (uma por PR) |
| App Check (proxy) | Enforcement **ligado** (`APP_CHECK_ENFORCE=true`) | Enforcement **desligado** (a variável só existe em Production) |
| Uso | Usuários e testers do beta | Validação manual antes do merge |

Como confirmar no painel Vercel (projeto `pacemaker` → **Deployments**): cada deployment
mostra a branch e o ambiente (`Production` ou `Preview`). O deployment marcado como
**Current** em Production é o que está no ar em `pacemaker-hazel.vercel.app`.

**Não existe ambiente de staging dedicado.** Os Preview Deployments por PR fazem o papel
de staging: toda validação manual (UI, fluxos de autenticação, Coach) acontece na URL de
Preview antes do merge, conforme `docs/engineering-workflow.md`.

> **A verificar (Issue #2):** a configuração efetiva de Production Branch, Preview
> Deployments, ambientes e rollback no painel Vercel ainda precisa ser confirmada e
> exercitada em PR de teste. O workflow cita isso explicitamente; este runbook descreve
> o procedimento padrão da Vercel, não uma configuração já validada neste projeto.

---

## 2. Fluxo normal de deploy

1. Branch a partir de `main` atualizada → PR para `main` (nunca trabalhar direto em `main`).
2. A Vercel cria um Preview Deployment do PR → validar manualmente na URL de Preview.
3. Merge do PR em `main` → a Vercel faz auto-deploy de Production a partir de `main`.
4. Conferir em **Deployments** que o deployment de Production ficou **Ready** e que o
   commit corresponde ao merge.

Variáveis de ambiente em Production (não expor valores — só nomes, para conferência):

- `GEMINI_API_KEY` (chave de servidor, criada em 09/12/2026)
- `FIREBASE_PROJECT_ID` = `pacemaker-85909`
- `APP_CHECK_ENFORCE` = `true` (só Production)
- `STRAVA_CLIENT_ID` / `STRAVA_CLIENT_SECRET`

---

## 3. Como checar a saúde

Checar nesta ordem quando algo parecer errado:

1. **Vercel → Deployments:** o deployment de Production está **Ready**? O commit é o
   esperado? Se estiver `Error` ou `Canceled`, ver os logs do deployment.
2. **Vercel → Logs (função `/api/gemini/generate`):** erros `401` (`NO_TOKEN`,
   `INVALID_TOKEN`, `APP_CHECK_REQUIRED`, `APP_CHECK_INVALID`), `429` (limite) ou
   `5xx` (`AUTH_PROVIDER_UNAVAILABLE`, `SERVER_CONFIG`) indicam onde está o problema.
3. **Firebase Console → App Check → Métricas:** conferir se há requisições **verificadas**
   recentes. Se tudo estiver "não verificado" de repente, o frontend pode não estar
   enviando o token (chave errada, provider errado ou registro perdido).
4. **Firebase Console → Firestore → Regras → histórico de versões:** conferir qual
   versão está publicada e quando. Versão atual em 10/12/2026: publicada às 14:42,
   incluindo a coleção `usage` (regras de `users`, `feedback`, `config` e `usage`).
5. **Teste rápido no app:** abrir a produção, usar o Coach de forma anônima e confirmar
   que responde. Erro visível no chat (em vez de resposta automática silenciosa) é o
   comportamento esperado quando o proxy falha — ver `docs/app-check-setup.md`.

---

## 4. Rollback de deploy (Vercel)

Use quando um deploy de Production quebrou o app e a correção não é imediata:

1. Vercel → projeto `pacemaker` → **Deployments**.
2. Localize o deployment anterior conhecido como saudável (commit e data/hora ajudam a
   identificar; o deployment atual problemático estará no topo como **Current**).
3. Abra o deployment anterior → **⋯ → Promote to Production** (ou **Redeploy** do
   deployment anterior, conforme a opção disponível no painel).
4. Aguarde o novo deployment ficar **Ready** e confirme que ele virou o **Current**.
5. Teste o app em produção (Coach anônimo respondendo).
6. Registre no PR/Issue o que quebrou e por que o rollback foi feito.

> **A verificar (Issue #2):** o caminho exato do botão no painel (rótulo e posição)
> ainda não foi exercitado neste projeto. Na primeira vez, faça com calma e anote aqui
> o passo exato que funcionou.

Regras de ouro:

- Rollback não apaga o deploy problemático: ele continua listado e pode ser
  inspecionado depois.
- Nunca faça rollback "no escuro": identifique o commit do deployment saudável antes.
- Se o problema for de **dados** (Firestore), rollback de deploy não resolve — ver
  seção 6.

---

## 5. Rollback do App Check (enforcement do proxy)

Sintoma típico: o Coach passa a devolver `401 APP_CHECK_REQUIRED` / `APP_CHECK_INVALID`
para usuários legítimos (inclusive anônimos) em produção.

1. Vercel → projeto `pacemaker` → **Settings → Environment Variables**.
2. Remova a variável `APP_CHECK_ENFORCE` (ou altere o valor para `false`) **em
   Production**. Não toque em outras variáveis.
3. Faça um **Redeploy** do deployment de Production e aguarde ficar **Ready**.
4. Com a variável removida, o proxy volta a aceitar chamadas sem token App Check
   (o App Check passa a ser só logado, sem bloquear).
5. Verifique no **Firebase Console → App Check → Métricas** se os tokens estão sendo
   rejeitados e por quê (domínio, chave errada, threshold etc.) antes de ligar o
   enforcement de novo.

**Não ligar o enforcement do App Check nas regras do Firestore.** O Firebase permite
exigir App Check em Cloud Firestore (Console → App Check → APIs → Cloud Firestore →
"Exigir App Check"), mas isso está deliberadamente desligado: as regras atuais não
exigem App Check e o app precisa continuar funcionando para usuários sem token válido
(ex.: navegadores com bloqueadores). O estado atual é **Monitoring** (só métricas, sem
bloqueio). Se um dia for ligar, faça primeiro em modo de monitoramento e observe as
métricas por alguns dias.

---

## 6. Backup e restore (Firestore)

Procedimento completo em `docs/backup-firestore.md`. Resumo operacional:

- **Ferramenta:** `scripts/firestore-dump.js` (dump) e `scripts/firestore-restore.js`
  (restore), com uso detalhado em `scripts/README.md`. Só leituras no dump, dentro da
  cota gratuita do Spark — sem Blaze, sem Cloud Function.
- **Cadência:** dump manual **a cada 2 semanas** e **sempre antes de qualquer operação
  de risco** (migração, alteração de regras, deploy com mudança de modelo de dados,
  exclusão em massa).
- **Primeiro dump real:** 10/12/2026 — `pacemaker-dump-2026-12-10-1536.json` (7
  documentos: `users` 3, `feedback` 4, `usage` 0), guardado fora do repo público.
- **Restore:** o script usa merge (`setDoc { merge: true }`) — sobrescreve documentos
  com o mesmo ID e **não apaga** os ausentes no dump. O padrão é **dry-run** (valida
  tudo, não escreve nada); `--apply` exige `--confirm` junto.
- **Antes de qualquer restore em produção:** faça um dump do estado atual primeiro.
  Restore não tem "desfazer".
- **Teste de restore:** o dry-run foi validado em 10/12/2026 (7 escritas simuladas, sem
  erro). O teste de restore **real** (escrever de fato) ainda **não foi executado** —
  deve ser feito num projeto/banco separado, nunca na produção. **(A verificar /
  pendente.)**
- **O que NÃO fazer:** nunca commitar dumps com dados de usuários no repo público;
  nunca apagar dados sem dump prévio; nunca tratar o localStorage como backup.

---

## 7. Checklist rápido de incidente (Coach fora do ar)

1. O deployment de Production está **Ready** com o commit certo? (Se não, ver logs.)
2. As variáveis `GEMINI_API_KEY` e `FIREBASE_PROJECT_ID` existem em Production?
3. O App Check está rejeitando tokens? (Métricas no Firebase Console.)
4. As regras do Firestore publicadas são as atuais (com `usage`)?
5. O erro é transitório da IA ("temporarily unavailable")? Tente de novo antes de
   qualquer rollback — em 10/12/2026 houve um caso assim e o retry funcionou.
6. Se for App Check bloqueando usuários legítimos → rollback da seção 5.
7. Se for deploy quebrado → rollback da seção 4.

---

## 8. O que este runbook NÃO cobre (a verificar)

- **Issue #2:** confirmação da configuração de Production Branch, Preview Deployments,
  ambientes e rollback no painel Vercel (inclui exercitar o rollback uma vez).
- **Issue #1:** proteção de `main` e checks obrigatórios no GitHub.
- **Issue #3:** inventário e validação dos escopos de variáveis por ambiente.
- **Teste de restore real** em projeto/banco separado (ver seção 6).
- **Monitoramento/alertas:** hoje só existem Vercel Analytics/Speed Insights e logs das
  functions — não há uptime check, alerta nem rastreador de erros configurado.


## Sentry (issue #14, desde 12/12/2026)

- Org `pacemaker-av`, projeto `pacemaker`, plano Developer (gratuito).
- Front carrega o bundle oficial pinado com SRI e inicializa com
  `environment` (production/preview/local) e `release` do app.
- Só erros: `tracesSampleRate: 0`, `sendDefaultPii: false`,
  breadcrumbs descartados e `beforeSend` removendo usuário, request,
  breadcrumbs e extra (e-mails e query strings redigidos na mensagem).
- Alertas de novo issue chegam por e-mail ao Caio (padrão do Sentry).
- Validação pós-merge: gerar erro de teste no Preview/staging e
  conferir o issue no painel + e-mail de alerta.
