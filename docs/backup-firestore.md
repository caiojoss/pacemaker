# Backup e restore do Firestore — PACEMAKER

> **Documento de operação do repositório**
> Data: 10/12/2026 · Projeto: `pacemaker-85909` · Banco: Cloud Firestore (modo Native, database `(default)`)
> Plano atual: **Spark (gratuito)** · Dados: `users/{uid}`, `feedback/` e `usage/{uid}` (contador diário do Coach)
> **Nenhuma alteração foi feita em billing ou plano para produzir este documento.**

---

## ⚠️ Achado principal — leia antes de tudo

A documentação oficial do Google é explícita: **o serviço gerenciado de export/import do Firestore só funciona em projetos com billing ativado** — ou seja, no Firebase isso significa o plano **Blaze**. Isso vale tanto para o export pelo console quanto para o `gcloud firestore export`.

> "Enable billing for your Google Cloud project. Only Google Cloud projects with billing enabled can use the export and import functionality."
> — [Exporting and importing data | Google Cloud](https://docs.cloud.google.com/firestore/native/docs/manage-data/export-import)

**Consequência prática para o PACEMAKER (hoje, no Spark): o export oficial NÃO está disponível sem upgrade para o Blaze.** Não existe "export manual gratuito pelo console" no Spark. As seções 1 e 2 abaixo descrevem o procedimento oficial (que passa a valer após o upgrade), e a seção 5 apresenta a única alternativa viável **sem** Blaze: um dump via script (leitura pela SDK), que não é o export gerenciado do Google.

---

## 1. Export manual pelo console (oficial — exige Blaze)

Pré-requisitos (todos obrigatórios, segundo a documentação oficial):

1. **Billing ativado no projeto** (plano Blaze no Firebase).
2. **Um bucket do Cloud Storage** no projeto, de preferência na mesma região do banco Firestore. Não pode ser bucket *Requester Pays* nem *Rapid bucket*.
3. **Permissão**: ser *Owner* do projeto, ou ter os papéis `Cloud Datastore Import Export Admin` (Firestore) + `Storage Admin` (bucket). Se o bucket estiver no mesmo projeto do Firestore, o service agent do Firestore (`service-<NÚMERO-DO-PROJETO>@gcp-sa-firestore.iam.gserviceaccount.com`) já tem acesso por padrão.

### Passo a passo

1. Abra o [Google Cloud Console](https://console.cloud.google.com/) (não o Firebase Console — a tela de Import/Export fica no Cloud Console).
2. No menu, vá em **Firestore → Databases** (ou pesquise "Databases" na barra superior).
3. Selecione o banco na lista (no PACEMAKER: o banco `(default)`).
4. No menu lateral do banco, clique em **Import/Export**.
5. Clique em **Export**.
6. Escolha **Export entire database** (exporta tudo) — ou **Export one or more collection groups** para exportar só `users` e/ou `feedback`.
7. Em **Choose Destination**, informe o nome do bucket (ex.: `gs://pacemaker-85909-backups`) ou use **Browse** para selecioná-lo. Dica: inclua um prefixo de pasta com a data, ex.: `gs://pacemaker-85909-backups/2026-12-10/`.
8. Clique em **Export**.

A tela volta para **Import/Export** e mostra a operação em andamento na lista de imports/exports recentes. O export roda em segundo plano; fechar o navegador não cancela a operação.

### Para onde vai e em que formato

- **Destino**: arquivos dentro do bucket do Cloud Storage informado, numa pasta criada automaticamente (com o timestamp, se nenhum prefixo for informado).
- **Formato**: conjunto de arquivos no formato interno do Firestore (LevelDB / arquivos de export gerenciado), **não é JSON legível**. O arquivo principal é o `<nome-da-pasta>.overall_export_metadata`, que aponta para os demais arquivos. Esses arquivos só servem para (a) importar de volta no Firestore ou (b) carregar no BigQuery — não dá para abrir e ler os documentos diretamente.
- **Consistência**: o export **não** é um snapshot exato do instante de início — pode incluir alterações feitas durante a operação. Para um estado consistente, o ideal é pausar escritas no app durante o export (ou usar export a partir de um timestamp PITR, ver seção 3).

Fonte: [Exporting and importing data — Google Cloud](https://docs.cloud.google.com/firestore/native/docs/manage-data/export-import)

---

## 2. Export manual via gcloud CLI (oficial — exige Blaze)

### Pré-requisitos

- Google Cloud SDK (`gcloud`) instalado, ou usar o **Cloud Shell** no navegador (já vem com `gcloud`).
- Projeto selecionado: `gcloud config set project pacemaker-85909`
- Autenticação com uma conta que tenha os papéis citados na seção 1.
- **Billing ativado (Blaze)** — mesma exigência da seção 1. Sem isso o comando falha.
- Bucket de destino já criado (ex.: `gsutil mb gs://pacemaker-85909-backups` ou pela tela de Cloud Storage).

### Comando exato

```bash
# Exportar o banco inteiro (database padrão do PACEMAKER)
gcloud firestore export gs://pacemaker-85909-backups/manual/2026-12-10 \
  --database='(default)' \
  --project=pacemaker-85909
```

Variações úteis:

```bash
# Não esperar o término (retorna imediatamente; acompanhe depois no console)
gcloud firestore export gs://pacemaker-85909-backups/manual/2026-12-10 \
  --database='(default)' --async --project=pacemaker-85909

# Exportar só as coleções que importam (users e feedback)
gcloud firestore export gs://pacemaker-85909-backups/manual/2026-12-10 \
  --collection-ids=users,feedback \
  --database='(default)' --project=pacemaker-85909

# Listar operações em andamento / acompanhar
gcloud firestore operations list --project=pacemaker-85909
```

### Funciona no plano Spark sem custo novo?

**Não.** A operação em si é o serviço gerenciado de export, que exige billing ativado. Não é uma questão de custo — é um bloqueio: no Spark o comando é recusado. (Fontes: documentação oficial de export/import e de agendamento de exports; ver links ao final.)

Sobre os custos **depois** do upgrade para o Blaze, para um banco do tamanho do PACEMAKER (poucos usuários, documentos < 1 MiB cada, total estimado bem abaixo de 1 GiB):

| Item | Custo esperado para este tamanho | Observação |
|---|---|---|
| A operação de export em si | Sem cobrança direta listada; o custo vem das leituras e do storage | O export lê os documentos (cada documento exportado conta como leitura do Firestore) |
| Leituras do Firestore | Dentro da cota gratuita (50 mil leituras/dia no Spark; a mesma cota continua no Blaze) | Poucos usuários = poucas centenas de leituras por export |
| Armazenamento no Cloud Storage | Dentro da cota gratuita (5 GB-meses, válida para buckets nas regiões `us-central1`, `us-east1`, `us-west1`) | Cada export do PACEMAKER deve ter poucos MB |
| Operações de upload no bucket | Dentro da cota gratuita (5 mil uploads/mês) | Um export gera poucos arquivos |

Ou seja: **no Blaze, um export manual do PACEMAKER provavelmente custa US$ 0,00** (tudo dentro das cotas gratuitas), mas isso é uma estimativa — **confirmar no console de billing** após o primeiro export. O que o Blaze exige é o cadastro de um cartão; não há mensalidade fixa do plano.

> ⚠️ Observação de contexto (dez/2026): há relatos de que o Cloud Storage passou a exigir Blaze até para o bucket padrão a partir de fev/2026. Não foi possível confirmar isso na documentação oficial durante esta pesquisa — **confirmar no console** antes de assumir qualquer comportamento.

Fonte: [gcloud firestore export — referência](https://docs.cloud.google.com/sdk/gcloud/reference/firestore/export) · [Firebase Pricing](https://firebase.google.com/pricing)

---

## 3. Export agendado (Cloud Scheduler + Cloud Functions, ou backups nativos)

Há duas formas de automatizar:

### Opção A — Cloud Function + Cloud Scheduler (método clássico)

1. Uma Cloud Function (2ª geração, `onSchedule`, ou 1ª geração via tópico Pub/Sub) chama `admin.firestore().exportDocuments()` (ou a API `exportDocuments`) apontando para `gs://<bucket>/daily/AAAA-MM-DD`.
2. O Cloud Scheduler dispara a função na frequência desejada (ex.: `0 2 * * *` — todo dia às 02:00).
3. A função precisa dos papéis `Cloud Datastore Import Export Admin` e `Storage Admin` no bucket.

**O que exige**: Blaze (Cloud Functions e Cloud Scheduler são Blaze-only; o export gerenciado também exige billing). Além disso: Firebase CLI, código da função versionado no repo e deploy (`firebase deploy --only functions`).

### Opção B — Backups agendados nativos do Firestore (sem escrever código)

O Firestore passou a oferecer **scheduled backups** configuráveis no console ou por `gcloud`, sem Cloud Function:

```bash
# Um backup diário, retido por 14 dias
gcloud firestore backups schedules create --database='(default)' \
  --recurrence=daily --retention=14d --project=pacemaker-85909

# Listar agendamentos e backups existentes
gcloud firestore backups schedules list --database='(default)' --project=pacemaker-85909
gcloud firestore backups list --project=pacemaker-85909
```

Limites (documentação): até **1 agendamento diário + 1 semanal por banco**, retenção de até **14 semanas**. Os backups ficam no mesmo local do banco e o restore cria um **novo banco** (não sobrescreve o existente).

**O que exige**: também **Blaze** (backups e PITR são cobrados por storage, sem cota gratuita) e billing ativado.

### Opção complementar — PITR (Point-in-Time Recovery)

O PITR mantém o histórico de versões dos documentos e permite restaurar o banco para qualquer minuto dos últimos **7 dias** (retention padrão). Não é um arquivo de backup: é uma rede de segurança contra exclusões/escritas erradas recentes. Ativação:

```bash
gcloud firestore databases update --database='(default)' --enable-pitr --project=pacemaker-85909
```

Também exige Blaze e é cobrado por storage — **confirmar no console**.

### Estimativa honesta de custo mensal (banco pequeno, Blaze)

Valores abaixo são **estimativas baseadas nas páginas de preços consultadas em 10/12/2026 e devem ser confirmados no console de billing** — preços do Google Cloud mudam e variam por região.

| Componente | Estimativa para o PACEMAKER | Base da estimativa |
|---|---|---|
| Cloud Scheduler (1 job diário) | US$ 0,00 | 3 jobs gratuitos por conta Google; acima disso, ~US$ 0,10/job/mês |
| Cloud Function (1 execução/dia) | US$ 0,00 | Cota gratuita: 2 milhões de invocações/mês; 1 execução/dia é irrelevante |
| Storage dos exports no Cloud Storage | US$ 0,00 | Banco < 1 GiB; cota gratuita de 5 GB-meses |
| Leituras do export diário | US$ 0,00 | Dentro dos 50 mil reads/dia gratuitos |
| Backups agendados nativos | ~US$ 0,00 a poucos centavos | Cobrado por GiB-mês de backup (~US$ 0,03/GiB-mês, valor de terceiros — **confirmar no console**) |
| PITR | ~US$ 0,00 a poucos centavos | Cobrado por GiB-mês (~US$ 0,15/GiB-mês, valor de terceiros — **confirmar no console**) |
| **Total mensal estimado** | **US$ 0,00 (provável) a < US$ 1,00** | Para o tamanho atual do banco; o custo real só aparece na fatura |

Atenção: o Blaze **não tem teto de gastos** — só alertas de orçamento. Recomenda-se criar um alerta de billing (ex.: US$ 1 e US$ 5) no momento do upgrade. E lembre-se: contas novas elegíveis podem ter **US$ 300 de crédito gratuito** — **confirmar no console**.

Fontes: [Scheduling data exports — Google Cloud](https://cloud.google.com/firestore/docs/solutions/schedule-export) · [Firebase Pricing](https://firebase.google.com/pricing)

---

## 4. Restore a partir de um export

### O que é preciso

- O export completo no bucket (pasta com o arquivo `<nome>.overall_export_metadata` **com o nome igual ao da pasta-mãe** — se mover/copiar os arquivos, mantenha essa correspondência, senão o import falha).
- Billing ativado (Blaze) e as mesmas permissões da seção 1.
- O banco de destino (pode ser o mesmo ou outro projeto/banco).

### Pelo console

1. Cloud Console → **Firestore → Databases** → selecione o banco → **Import/Export**.
2. Clique em **Import**.
3. Em **Filename**, informe o caminho do arquivo `.overall_export_metadata` do export (use **Browse** para localizar).
4. Clique em **Import**.

### Via gcloud

```bash
gcloud firestore import gs://pacemaker-85909-backups/manual/2026-12-10/2026-12-10T00-00-00_00000.overall_export_metadata \
  --database='(default)' --project=pacemaker-85909

# Ou importar só coleções específicas de um export completo:
gcloud firestore import gs://pacemaker-85909-backups/manual/2026-12-10/<arquivo>.overall_export_metadata \
  --collection-ids=users,feedback --database='(default)' --project=pacemaker-85909
```

(Atenção: o nome exato do arquivo `.overall_export_metadata` é gerado no export — copie-o do bucket, não adivinhe.)

### Comportamento e riscos do restore

- **Sobrescrita**: documentos com o mesmo ID no destino são **sobrescritos** pelo conteúdo do export. Documentos que existem no banco mas **não** estão no export **permanecem** — o import não apaga nada por si só. Ou seja: restore não é "voltar o banco ao estado do export"; é "mesclar o export por cima do estado atual".
- **Sem volta automática**: se o import trouxer dados errados, só outro export/import (ou PITR) desfaz. **Faça um export do estado atual antes de qualquer restore.**
- **Índices**: o export não contém definições de índices; o import usa os índices atuais do banco de destino.
- **Não dispara Cloud Functions** durante o import (listeners de snapshot, sim, recebem as atualizações).
- **Não edite os arquivos do export** (não adicione nem remova documentos dos arquivos no bucket) — o import falha.
- **Restore de backup nativo agendado**: restaura para um **novo banco**, não para o existente — exige depois apontar o app para o novo banco ou importar dele.
- **Teste o restore**: um backup nunca testado é só uma esperança. O ideal é testar o import ao menos uma vez num banco/projeto separado (ou após o beta) antes de precisar dele de verdade.

Fonte: [Exporting and importing data — Google Cloud](https://docs.cloud.google.com/firestore/native/docs/manage-data/export-import)

---

## 5. Recomendação prática

### Cadência mínima viável SEM Blaze (situação atual)

Como o export gerenciado exige Blaze, a única opção de backup **sem upgrade** é um **dump via script**, fora do serviço gerenciado do Google:

1. **Scripts de dump e restore (implementados, `scripts/`)**: `scripts/firestore-dump.js` (Node.js + Firebase Admin SDK) lê todas as coleções (`users`, `feedback`, `usage` e subcoleções, recursivamente) e grava um arquivo **JSON com data no nome** (ex.: `pacemaker-dump-2026-12-10-1430.json`), guardado fora do Firestore — ex.: no Google Drive do dono ou em armazenamento local com cópia externa. `scripts/firestore-restore.js` escreve os documentos de volta com merge. Uso completo em `scripts/README.md`.
   - Credenciais (uma das duas): `--key <chave-de-service-account.json>` (Firebase Console → Configurações do projeto → Contas de serviço → Gerar nova chave privada) ou ADC (`gcloud auth application-default login`; no Cloud Shell o login do usuário já vale). Os scripts recusam rodar sem credencial. Instalar antes: `npm install --no-save firebase-admin`.
   - Usa apenas **leituras** do Firestore, que estão dentro da cota gratuita do Spark (50 mil/dia) — não exige billing nem Cloud Function.
   - Não é um export oficial: o restore é feito pelo script correspondente (merge — sobrescreve mesmos IDs, não apaga os ausentes no dump). Deve ser testado ao menos uma vez.
   - Atenção: o dump contém dados pessoais dos usuários — tratar como dado sensível (não commitar em repo público; o repo do PACEMAKER é público). O diretório `backups/` e as chaves de service account estão no `.gitignore`.
2. **Cadência recomendada sem Blaze: export/dump manual a cada 2 semanas** (quinzenal), e **sempre antes de qualquer operação de risco** (migração, alteração de regras, deploy com mudança de modelo de dados, exclusão em massa). Semanal seria melhor, mas quinzenal é o mínimo realista para um processo manual que depende de alguém lembrar de fazê-lo.
3. **Registrar cada backup**: data, quem fez, onde o arquivo está, quantos documentos continham `users` e `feedback`, e se o restore foi testado. Uma linha numa planilha ou num arquivo `backups-log.md` no repo interno basta — o que não pode acontecer é o backup existir e ninguém saber onde está.
4. **Regra de ouro**: nenhum delete em massa e nenhuma migração sem um dump imediatamente antes.

### Decisão registrada (10/12/2026) — manter o Spark por enquanto

O dono do projeto decidiu **não fazer o upgrade para o Blaze neste momento** e rodar gratuitamente no Spark, usando os scripts de dump/restore (`scripts/`) como backup. O upgrade continua sendo uma opção futura — os fatos abaixo seguem válidos para quando (e se) for reconsiderado.

- **Custo**: não há mensalidade; o Blaze mantém as mesmas cotas gratuitas do Spark e cobra só o excedente. Para o tamanho atual do PACEMAKER, o custo mensal estimado do backup automatizado é **provavelmente US$ 0,00** (ver tabela da seção 3) — mas é preciso **confirmar no console de billing**, e o Blaze exige cartão cadastrado e não tem teto de gastos (só alertas).
- **Benefício**: desbloqueia o export gerenciado (console e `gcloud`), os backups agendados nativos, o PITR e as Cloud Functions — ou seja, backup automático diário sem depender de memória humana, e recuperação a qualquer minuto dos últimos 7 dias.
- **Risco de não fazer**: hoje, no Spark, **não há nenhum backup** — uma exclusão acidental ou um bug de escrita significa perda definitiva de dados de usuários e feedbacks.
- **Risco de fazer**: cobrança inesperada se o uso explodir (mitigável com alertas de orçamento em US$ 1 / US$ 5) e a necessidade de acompanhar a primeira fatura.

**Esta seção apresenta os fatos; a decisão de migrar para o Blaze é do dono do projeto e não é recomendada aqui como feita.**

---

## 6. O que NÃO fazer

- **Não apagar dados sem export/dump prévio** — nem documentos isolados ("só um teste"), nem coleções inteiras, nem via console, nem via script. Sem backup, exclusão no Firestore é definitiva.
- **Não confiar no localStorage como backup.** O localStorage é armazenamento local do navegador/app, por dispositivo, sem sincronização, com limite pequeno (~5–10 MB), apagável pelo usuário ou pelo navegador a qualquer momento, e invisível para qualquer processo de restore. Ele é cache/estado local — nunca cópia de segurança do banco.
- **Não tratar o Firestore como "auto-backup".** Por padrão o Firestore não faz backup nenhum: sem export, sem backup agendado e sem PITR, não existe cópia dos dados em lugar nenhum.
- **Não guardar o único backup no mesmo lugar que o dado original** (ex.: só dentro do próprio app ou só no dispositivo de uma pessoa). Backup sem cópia externa não protege contra perda do dispositivo/conta.
- **Não commitar dumps com dados de usuários em repositório público.** O repo do PACEMAKER é público — qualquer arquivo com dados reais de `users`/`feedback` precisa ficar fora dele (repo privado, Drive com acesso restrito, ou storage com controle de acesso).
- **Não editar os arquivos de um export gerenciado** no bucket antes de importar — o import falha.
- **Não assumir que o backup funciona sem testar o restore.** Um export nunca importado de volta é uma hipótese, não uma garantia.
- **Não rodar restore no banco de produção sem antes exportar o estado atual** — o import sobrescreve documentos e não tem "desfazer".
- **Não deixar o export sem data/identificação.** Exports sem nome de data se confundem; use sempre `AAAA-MM-DD` no caminho do bucket ou no nome do arquivo.

---

## Links oficiais (para confirmar valores e procedimentos)

- Export/import gerenciado (console e gcloud): <https://docs.cloud.google.com/firestore/native/docs/manage-data/export-import>
- Agendamento de exports (Cloud Functions + Cloud Scheduler): <https://cloud.google.com/firestore/docs/solutions/schedule-export>
- Referência `gcloud firestore export`: <https://docs.cloud.google.com/sdk/gcloud/reference/firestore/export>
- Preços do Firebase (Spark vs Blaze, cotas gratuitas): <https://firebase.google.com/pricing>
- Calculadora de preços do Google Cloud: <https://cloud.google.com/products/calculator>

> **Nota sobre preços**: todos os valores em dólares citados neste documento são estimativas com base nas páginas consultadas em 10/12/2026. Preços do Google Cloud variam por região e mudam com o tempo — **confirmar no console de billing** antes de qualquer decisão.
