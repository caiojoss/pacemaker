# Firebase App Check — guia de ativação (PACEMAKER)

> Projeto Firebase: `pacemaker-85909` (número do projeto: `724345484064`)
> App web: `1:724345484064:web:5935a46bef4e8a3754dd45`
> Data: 10/12/2026 · Branch: `feat/launch-hardening`

O código desta branch já tem tudo do lado do app e do proxy:

- `index.html` inicializa o App Check com reCAPTCHA v3 e anexa o token
  (`X-Firebase-AppCheck`) em cada chamada ao proxy;
- `api/gemini/generate.js` verifica o token via JWKS
  (`firebaseappcheck.googleapis.com/v1/jwks`) e, quando a env
  `APP_CHECK_ENFORCE=true`, rejeita chamadas sem token válido
  (401 `APP_CHECK_REQUIRED` / `APP_CHECK_INVALID`).

**Mas nada disso protege enquanto o console não estiver configurado.**
Enquanto a chave do site reCAPTCHA não existir, o frontend não gera
token — e o proxy aceita a chamada sem token (enforcement desligado
por padrão, de propósito, para não quebrar o app antes da ativação).

## Passo a passo no console (o Caio executa — nada aqui é automático)

### 1. Registrar o app web no App Check

1. Abra o [Firebase Console](https://console.firebase.google.com/project/pacemaker-85909/appcheck) →
   **App Check** (menu lateral, em "Build").
2. Em **Apps**, localize o app web do PACEMAKER
   (`1:724345484064:web:5935a46bef4e8a3754dd45`). Se ele não aparecer,
   clique em **Registrar app** e selecione o app web.
3. Em **Provedor de atestado**, escolha **reCAPTCHA v3**.

### 2. Criar a chave do site reCAPTCHA v3

1. Na mesma tela, clique em **Criar chave do site** (ou abra o
   [Google reCAPTCHA Admin](https://www.google.com/recaptcha/admin/create)
   e crie uma chave do tipo **reCAPTCHA v3**).
2. Preencha:
   - **Rótulo:** `PACEMAKER web`
   - **Tipo:** reCAPTCHA v3
   - **Domínios:** `pacemaker-hazel.vercel.app` e `localhost`
     (domínios de Preview da Vercel — `pacemaker-*.vercel.app` — não
     entram aqui: o reCAPTCHA v3 aceita domínios exatos; previews
     novos continuam funcionando sem token enquanto o enforcement
     estiver desligado, e com token inválido… ver "Limitação" abaixo).
3. Copie a **chave do site** (a pública, que começa com `6L...`).
   A **chave secreta** fica só no console do reCAPTCHA — **não é
   usada pelo app nem pelo proxy** (a verificação é por JWKS, sem
   segredo de servidor). Não cole a chave secreta em lugar nenhum
   do repositório.

### 3. Colar a chave do site no código

Em `index.html`, localize:

```js
const RECAPTCHA_V3_SITE_KEY = ''; // [PREENCHER] chave do site reCAPTCHA v3
```

Substitua `''` pela chave do site copiada no passo 2 (é uma chave
**pública** — pode ir no código-fonte sem problema). Commit + push
para a branch/main; o Preview da Vercel já nasce com a chave.

### 4. Ligar o enforcement no proxy (só depois do passo 3)

1. No [Vercel](https://vercel.com) → projeto `pacemaker-hazel` →
   **Settings → Environment Variables**.
2. Crie `APP_CHECK_ENFORCE` = `true` (ambiente **Production**;
   pode deixar Preview sem ela, para validação manual sem App Check).
3. Faça um redeploy de Production (ou aguarde o próximo deploy).

A partir daí, chamadas ao proxy sem token App Check válido recebem
`401 APP_CHECK_REQUIRED` / `APP_CHECK_INVALID` — e o app mostra o
erro ao usuário em vez de responder com o mock.

### 5. Verificar

1. Abra o app em produção, faça login (anônimo basta) e pergunte
   algo ao Coach — deve responder normalmente.
2. No Firebase Console → App Check → **Métricas**, confirme que
   as requisições aparecem como **verificadas**.
3. Teste o bloqueio: com o enforcement ligado, uma chamada `curl`
   ao proxy sem o header `X-Firebase-AppCheck` deve retornar 401.

### 6. (Opcional, depois) enforcement no Firestore

O Firebase permite também **exigir App Check nas regras do
Firestore** (Console → App Check → APIs → Cloud Firestore →
"Exigir App Check"). **Não faça isso nesta etapa**: as regras
atuais não exigem App Check e o app precisa continuar funcionando
para usuários sem token válido (ex.: navegadores com bloqueadores).
Quando ligar, faça primeiro em modo de monitoramento e observe as
métricas por alguns dias.

## Limitação conhecida — domínios de Preview

O reCAPTCHA v3 valida o domínio de origem da página. Cada Preview
Deployment da Vercel tem um domínio próprio
(`pacemaker-<hash>-caiojoss-projects.vercel.app`). Domínios novos
não estão na lista do passo 2, então o token gerado neles pode ser
recusado pelo reCAPTCHA — e, com enforcement ligado em Preview, o
Coach quebraria na validação manual. Por isso:

- **Production:** enforcement ligado (`APP_CHECK_ENFORCE=true`).
- **Preview:** enforcement **desligado** por padrão (a env só existe
  em Production). A validação manual em Preview continua valendo
  para todo o resto (plano, UI, regras), e o bloqueio por App Check
  é verificado em Production no passo 5.

Se um dia for preciso enforcement também em Preview, a alternativa é
registrar cada domínio de preview no reCAPTCHA (trabalhoso) ou usar
o provedor **Debug** do App Check em ambiente de teste.

## Rollback

Se o Coach parar de responder em produção após ligar o enforcement:

1. No Vercel, remova a env `APP_CHECK_ENFORCE` (ou ponha `false`)
   e redeploy — o proxy volta a aceitar chamadas sem token
   (o App Check passa a ser só logado).
2. Verifique no App Check → Métricas se os tokens estão sendo
   rejeitados e por quê (domínio, chave errada, etc.).
