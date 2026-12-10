# Scripts de backup do Firestore — PACEMAKER

Backup sem Blaze: o export gerenciado do Firestore exige billing
(plano Blaze). Estes scripts fazem o backup por leitura via SDK — só
leituras, dentro da cota gratuita do Spark (50 mil/dia). Detalhes e
decisão sobre o Blaze em `docs/backup-firestore.md`.

## Instalação (só na máquina que roda o backup)

```bash
npm install --no-save firebase-admin@13
```

Com `--no-save` para não alterar o `package.json` do app. Node >= 18.

A versão **13 é o padrão seguro**. A **v14 também funciona** (os scripts
normalizam o namespace, que mudou na v14 — ver `normalizeAdminNamespace`
em `scripts/firestore-dump.js`), mas se quiser zero surpresa, fique na 13.

## Credenciais (uma das duas)

1. **Chave de service account** — Firebase Console → Configurações do
   projeto → Contas de serviço → Gerar nova chave privada. Use com
   `--key ./chave.json`. **A chave NUNCA vai para o repositório**
   (está no `.gitignore`) e nunca deve ser compartilhada.
2. **ADC (Application Default Credentials)** — rode antes:
   `gcloud auth application-default login`. No Cloud Shell, o login do
   usuário já vale como ADC e nenhuma chave é necessária.

Sem nenhuma das duas, os scripts recusam rodar e explicam o motivo.

### Peculiaridades do ADC no Cloud Shell

- **Tela de consentimento do `gcloud auth application-default login`:**
  marque as caixas de **dados do Google Cloud** e **Cloud SQL** (além das
  demais que aparecerem). Sem elas, o fluxo concede só os escopos
  `email`/`openid` e a autenticação falha depois.
- **Arquivo ADC fora do lugar padrão:** se o arquivo
  `application_default_credentials.json` for salvo num diretório
  diferente do padrão (`~/.config/gcloud/`, por exemplo `/tmp`), aponte
  o caminho na sessão antes de rodar o dump:
  ```bash
  export GOOGLE_APPLICATION_CREDENTIALS=/tmp/application_default_credentials.json
  ```
  O script também respeita essa variável.

## Dump (backup)

```bash
# Via ADC (Cloud Shell) — coleções padrão: users, feedback, usage
node scripts/firestore-dump.js

# Via chave de service account
node scripts/firestore-dump.js --key ./pacemaker-85909-chave.json

# Só algumas coleções, outro diretório de saída
node scripts/firestore-dump.js --out ./backups --collections users,feedback
```

Saída: `pacemaker-dump-AAAA-MM-DD-HHmm.json` no diretório `--out`
(padrão `./backups`, gitignorado). O resumo impresso traz só
contagens — nunca o conteúdo dos documentos.

Cadência recomendada: **a cada 2 semanas**, e sempre antes de qualquer
operação de risco (migração, alteração de regras, deploy com mudança
de modelo de dados, exclusão em massa). Registre cada backup (data,
onde o arquivo está, contagens, se o restore foi testado).

## Restore

```bash
# DRY-RUN (padrão): valida e mostra o que seria escrito, sem escrever nada
node scripts/firestore-restore.js --file ./backups/pacemaker-dump-2026-12-10-1430.json

# Aplicar de verdade: exige --apply E --confirm juntos
node scripts/firestore-restore.js --file ./backups/pacemaker-dump-2026-12-10-1430.json --apply --confirm

# Restaurar só algumas coleções
node scripts/firestore-restore.js --file <dump.json> --collections users --apply --confirm
```

Comportamento do restore (merge): documentos com o mesmo ID são
sobrescritos pelo conteúdo do dump; documentos que existem no banco
mas não estão no dump **permanecem** — o restore não apaga nada.
Antes de qualquer `--apply`, faça um dump novo do estado atual.

## O que NÃO fazer

- Não commitar dumps (`backups/`) nem chaves de service account no
  repositório — o repo é público e os dumps contêm dados pessoais.
- Não rodar `--apply` sem um dump prévio do estado atual.
- Não assumir que o backup funciona sem testar o restore ao menos
  uma vez (idealmente num projeto/banco separado).
