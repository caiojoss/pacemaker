# Política de segurança

## Reportar vulnerabilidade
Envie para [PREENCHER: e-mail de disclosure do mantenedor] com descrição,
impacto e passos de reprodução. Não abra issue pública com detalhe
explorável antes da correção. Resposta inicial em até 7 dias.

## Inventário de segredos (sem valores)
| Segredo | Onde fica | Owner | Ambiente | Rotação |
|---|---|---|---|---|
| `GEMINI_API_KEY` | Env var na Vercel (só servidor, `api/gemini/generate.js`) | Caio | Production/Preview | Revogar no Google AI Studio e trocar a env var; redeploy |
| Strava client secret | Env var na Vercel (só servidor, `api/strava/token.js`) | Caio | Production/Preview | Resetar no painel de API do Strava e trocar a env var |
| Firebase config (apiKey web) | Cliente, pública por design | Caio | Produção | Não é segredo; acesso imposto pelas Firestore Rules |
| App Check (reCAPTCHA Enterprise) | Console Firebase + site key no cliente | Caio | Enforcement só em Production | Rotacionar chave no console e atualizar o cliente |
| Credenciais de conta (Google/Vercel/GitHub) | Conta pessoal do mantenedor, 2FA | Caio | — | Troca de senha + revogar sessões |

## Princípios
- Nenhum segredo no cliente nem no repositório (histórico incluído).
- Proxy valida ID Token + App Check no servidor; cliente nunca decide acesso.
- Firestore Rules: deny-all por padrão, dono-only em `users/{uid}`,
  `feedback` create-only validado. Publicação manual pós-merge.
- Rate limit por usuário/dia no proxy (janela America/Sao_Paulo).

## Resposta a incidente
1. Conter: revogar/rotacionar o segredo afetado e redeployar.
2. Avaliar: logs da Vercel (estruturados, sem dados pessoais) e uso no
   console Firebase/Gemini.
3. Corrigir via PR separado de alto risco, com smoke test no Preview.
4. Registrar o ocorrido e a lição na issue correspondente.
