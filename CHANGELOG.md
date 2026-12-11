# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/);
versionamento semântico a partir de 1.0.0 (ver `docs/release-process.md`).

## [Não lançado]

## [1.0.0] - 2026-12-11
Marco do beta fechado endurecido. Destaques do ciclo 09–11/12/2026:
- Coach via proxy serverless com ID Token + App Check (reCAPTCHA Enterprise,
  enforcement em Production); nenhuma chave no navegador.
- Firestore Rules publicadas (deny-all, dono-only, feedback validado,
  bloqueio de data futura no rate limit) e validação de campos do usuário.
- CSP em enforcement e headers de segurança; correção do login Google
  (`apis.google.com` restaurado).
- Rate limit persistente por usuário/dia (janela America/Sao_Paulo),
  endpoint Strava autenticado, safety settings do Gemini ajustados.
- Coach Memory: resumo contínuo e fatos duráveis com gate de cota.
- Contexto do Coach com data em horário de Brasília e sessões planejadas.
- Backup do Firestore com restore testado em projeto separado.
- Suite de testes automatizada no repositório (110+ testes).
