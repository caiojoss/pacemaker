# Firebase App Check — guia de ativação (PACEMAKER)

> Projeto Firebase: `pacemaker-85909` (número do projeto: `724345484064`)
> App web: `1:724345484064:web:5935a46bef4e8a3754dd45`
> Data: 10/12/2026 · Branch: `feat/app-check-enterprise`

O código já tem tudo do lado do app e do proxy:

- `index.html` inicializa o App Check com o provedor **reCAPTCHA
  Enterprise** (Fraud Defense) e anexa o token (`X-Firebase-AppCheck`)
  em cada chamada ao proxy;
- `api/gemini/generate.js` verifica o token via JWKS
  (`firebaseappcheck.googleapis.com/v1/jwks`) e, quando a env
  `APP_CHECK_ENFORCE=true`, rejeita chamadas sem token válido
  (401 `APP_CHECK_REQUIRED` / `APP_CHECK_INVALID`). A verificação do
  proxy é **agnóstica ao provedor**: ela valida o JWT do App Check
  (assinatura RS256, `iss`, `aud`, `exp`, `sub`) e não depende de
  reCAPTCHA v3 ou Enterprise — trocar o provedor não exige mudança
  no proxy.

**Mas nada disso protege enquanto o enforcement não estiver ligado.**
Enquanto `APP_CHECK_ENFORCE` não for `true` em Production, o proxy
aceita a chamada sem token (enforcement desligado por padrão, de
propósito, para não quebrar o app antes da ativação).

## Por que Enterprise e não reCAPTCHA v3 clássico

O Google **descontinuou o reCAPTCHA clássico para novos registros**
(desde Q3/2024 não emite mais chaves clássicas novas). Em 10/12/2026
uma chave v3 clássica chegou a ser criada
(`PACEMAKER web`, `6LcVf0QuAAAAANj2jSmP9_i2P8JlsziKZx5tsDp6`), mas o
Firebase Console recusou o registro do app com ela — os campos do
provedor clássico aparecem desabilitados. **Essa chave ficou sem uso
e NÃO deve ser colada no código** (pode ser apagada no Cloud Console
quando convier). O caminho suportado agora é o **reCAPTCHA Enterprise
(Fraud Defense)**.

No plano **Spark (sem billing)**, o Enterprise funciona no tier
**Essentials**: **10.000 avaliações/mês grátis**, sem conta de
faturamento e sem upgrade para Blaze. Acima de 10.000/mês sem billing,
o reCAPTCHA passa a responder 429 e novos tokens deixam de ser
emitidos — com 5 testers, a folga é enorme. No Spark, só 4 níveis de
score estão disponíveis (0.1 / 0.3 / 0.7 / 0.9); os 11 níveis exigem
conta de faturamento (= Blaze).

## Passo a passo no console — ✅ JÁ FEITO em 10/12/2026

### 1. Criar a chave Enterprise no Cloud Console

1. No [Google Cloud Console](https://console.cloud.google.com/security/recaptcha) →
   **Fraud Defense** (reCAPTCHA), projeto `pacemaker-85909`.
2. Criar uma chave do tipo **Web**:
   - **Rótulo:** `PACEMAKER web Enterprise`
   - **Domínios:** `pacemaker-hazel.vercel.app` e `localhost`
     (domínios de Preview da Vercel — `pacemaker-*.vercel.app` — não
     entram aqui: o reCAPTCHA valida domínios exatos; previews novos
     continuam funcionando sem token enquanto o enforcement estiver
     desligado — ver "Limitação" abaixo).
3. Copiar a **chave do site** (a pública, que começa com `6L...`).
   A **chave secreta** fica só no console — **não é usada pelo app
   nem pelo proxy** (a verificação é por JWKS, sem segredo de
   servidor). Não cole a chave secreta em lugar nenhum do repositório.

### 2. Registrar o app web no App Check com o provedor Enterprise

1. No [Firebase Console](https://console.firebase.google.com/project/pacemaker-85909/appcheck) →
   **App Check** (menu lateral, em "Build").
2. Em **Apps**, localizar o app web do PACEMAKER
   (`1:724345484064:web:5935a46bef4e8a3754dd45`) e clicar em
   **Registrar provedores de atestado**.
3. Em **Provedor de atestado**, escolher **Fraud Defense
   (reCAPTCHA Enterprise)** e colar a chave do site do passo 1.
4. Configuração aplicada: **threshold de risco 0.3**, **TTL do token
   1 hora**, tier **Essentials**.

## Passo a passo no código — ✅ FEITO neste PR

Em `index.html`, a inicialização usa o provedor Enterprise:

```js
import { initializeAppCheck, ReCaptchaEnterpriseProvider, getToken as getAppCheckToken }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app-check.js';

const RECAPTCHA_ENTERPRISE_SITE_KEY = '6LeYckQuAAAAAE2K77urH-sS1i9TltWamZtZ8q7n';
// (chave PÚBLICA — pode ir no código-fonte sem problema)
fbAppCheck = initializeAppCheck(fbApp, {
  provider: new ReCaptchaEnterpriseProvider(RECAPTCHA_ENTERPRISE_SITE_KEY),
  isTokenAutoRefreshEnabled: true,
});
```

O SDK do Firebase usado pelo app é o **10.12.0** via CDN, que já
exporta `ReCaptchaEnterpriseProvider` — nenhuma atualização de
versão foi necessária. Sem a chave (ou se a inicialização falhar),
o app segue normalmente, só sem token App Check.

## Ligar o enforcement no proxy (depois do merge deste PR)

1. No [Vercel](https://vercel.com) → projeto `pacemaker-hazel` →
   **Settings → Environment Variables**.
2. Crie `APP_CHECK_ENFORCE` = `true` (ambiente **Production**;
   pode deixar Preview sem ela, para validação manual sem App Check).
3. Faça um redeploy de Production (ou aguarde o próximo deploy).

A partir daí, chamadas ao proxy sem token App Check válido recebem
`401 APP_CHECK_REQUIRED` / `APP_CHECK_INVALID` — e o app mostra o
erro ao usuário em vez de responder com o mock.

## Verificar

1. Abra o app em produção, faça login (anônimo basta) e pergunte
   algo ao Coach — deve responder normalmente.
2. No Firebase Console → App Check → **Métricas**, confirme que
   as requisições aparecem como **verificadas**.
3. Teste o bloqueio: com o enforcement ligado, uma chamada `curl`
   ao proxy sem o header `X-Firebase-AppCheck` deve retornar 401.

## (Opcional, depois) enforcement no Firestore

O Firebase permite também **exigir App Check nas regras do
Firestore** (Console → App Check → APIs → Cloud Firestore →
"Exigir App Check"). **Não faça isso nesta etapa**: as regras
atuais não exigem App Check e o app precisa continuar funcionando
para usuários sem token válido (ex.: navegadores com bloqueadores).
Quando ligar, faça primeiro em modo de monitoramento e observe as
métricas por alguns dias.

## Limitação conhecida — domínios de Preview

O reCAPTCHA Enterprise valida o domínio de origem da página. Cada
Preview Deployment da Vercel tem um domínio próprio
(`pacemaker-<hash>-caiojoss-projects.vercel.app`). Domínios novos
não estão na lista do passo 1, então o token gerado neles pode ser
recusado pelo reCAPTCHA — e, com enforcement ligado em Preview, o
Coach quebraria na validação manual. Por isso:

- **Production:** enforcement ligado (`APP_CHECK_ENFORCE=true`).
- **Preview:** enforcement **desligado** por padrão (a env só existe
  em Production). A validação manual em Preview continua valendo
  para todo o resto (plano, UI, regras), e o bloqueio por App Check
  é verificado em Production no passo de verificação.

Se um dia for preciso enforcement também em Preview, a alternativa é
registrar cada domínio de preview no reCAPTCHA (trabalhoso) ou usar
o provedor **Debug** do App Check em ambiente de teste.

## Rollback

Se o Coach parar de responder em produção após ligar o enforcement:

1. No Vercel, remova a env `APP_CHECK_ENFORCE` (ou ponha `false`)
   e redeploy — o proxy volta a aceitar chamadas sem token
   (o App Check passa a ser só logado).
2. Verifique no App Check → Métricas se os tokens estão sendo
   rejeitados e por quê (domínio, chave errada, threshold, etc.).
