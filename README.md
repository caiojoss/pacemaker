# Pacemaker
### Training Intelligence for Runners

Todo corredor conhece essa sensação.

Você termina um treino, abre o Strava e vê os números: distância, pace, frequência cardíaca, altimetria. Você fecha o aplicativo, mas uma pergunta permanece no ar:

**"O que eu faço amanhã?"**

Foi exatamente para responder a essa pergunta que o Pacemaker nasceu. 

Enquanto ferramentas tradicionais focam em registrar o que já passou, o Pacemaker decide o próximo passo. Ele é o cérebro estratégico que interpreta seus dados, extrai contexto e transforma métricas brutas em decisões inteligentes para o seu próximo quilômetro.

---

## 💎 O que torna o Pacemaker diferente?

Diferente de aplicativos de corrida convencionais ou chatbots genéricos, o Pacemaker não toma decisões isoladas.

*   **Inteligência Contextual:** Nenhuma recomendação é baseada apenas no treino de hoje. Toda orientação considera semanas de histórico, tendências de fadiga e a evolução real do atleta.
*   **Athlete Memory:** Uma base de conhecimento estruturada que garante que o sistema nunca esqueça quem você é, quais são suas lesões passadas e quais são seus objetivos de vida.
*   **Coach IA Especializado:** O Coach (Google Gemini, acessado só pelo proxy do servidor) recebe o contexto do atleta e age como um mentor estratégico, desafiando e guiando com base no histórico completo, não apenas respondendo perguntas.

---

## 🧠 Como o Pacemaker pensa

O Pacemaker funciona como um ciclo contínuo de inteligência. Em poucos segundos, qualquer pessoa consegue entender como a mágica acontece:

**Strava** → **Dados** → **Context Engine** → **Athlete Memory** → **Coach IA** → **Plano** → **Nova Corrida** → **Nova Estratégia**

```mermaid
graph TD
    A[Strava / Atividades] -->|Importação de Dados| B(Dados Brutos)
    B --> C{Context Engine}
    D[(Athlete Memory)] <--> C
    C --> E[Coach IA]
    E -->|Decisão Estratégica| F[Plano de Treino / Orientação]
    F --> G[Nova Corrida]
    G -->|Novos Dados| A
    E -.->|Reavaliação| D
```

---

## 📁 Athlete Memory (Single Source of Truth)

A **Athlete Memory** é o coração da personalização no Pacemaker. Ela atua como a **Single Source of Truth** (Fonte Única de Verdade), garantindo que cada decisão do Coach IA seja consistente.

O sistema mantém uma visão holística e permanente sobre:
*   **Histórico e Evolução:** O que você já conquistou e como seu corpo reage ao volume.
*   **Objetivos e Metas:** Para qual prova você está treinando e qual seu tempo alvo.
*   **Rotina de Vida:** Seus horários, dias de musculação e limitações reais.
*   **Saúde:** Histórico de lesões e observações físicas constantes.

O atleta nunca precisa se explicar duas vezes. O Pacemaker já conhece o caminho.

---

## 🚀 Funcionalidades Atuais

**Current Version:** v1.0.0 (beta fechado)

### Ecossistema de Produto
*   **Coach IA & Context Engine:** Orientação estratégica baseada em análise profunda de tendências.
*   **Planner & Dashboard:** Gestão visual e intuitiva do seu calendário e progresso.
*   **Race IQ:** Inteligência dedicada para planejar e otimizar sua performance em provas.
*   **Weekly Reports:** Resumos automáticos de progresso, destacando acertos e riscos.
*   **Athlete Memory:** Memória estruturada que sustenta toda a personalização do app.
*   **Smart Onboarding:** Mapeamento inicial completo do perfil e objetivos do atleta.

### Infraestrutura e Experiência
*   **Google Login & modo anônimo:** Sem login, o app funciona no dispositivo (dados locais, sem sincronização). Entrando com Google, os dados sincronizam com o Firestore e ficam disponíveis em outros dispositivos.
*   **Firebase Sync & Firestore:** Leitura/escrita do documento do usuário (`getDoc`/`setDoc`, sem listeners em tempo real) e **persistência offline** (IndexedDB). As `firestore.rules` negam tudo por padrão: cada usuário só acessa o próprio documento, e anônimos nunca sincronizam.
*   **Coach IA via proxy serverless:** A chave do Gemini fica só no servidor (Vercel, `api/gemini/generate.js`); o app nunca recebe a chave nem chama o Gemini direto. O proxy valida o ID Token do Firebase, o token do App Check (**reCAPTCHA Enterprise**) e aplica rate limit de 50 mensagens/usuário/dia (contador persistido no Firestore).
*   **Strava via proxy:** A troca de tokens do Strava também passa pelo servidor (`api/strava/token.js`); o segredo do Strava não vai para o cliente.
*   **Segurança e privacidade:** Headers de segurança na Vercel (HSTS, X-Frame-Options, CSP em modo Report-Only), página 404 própria e Política de Privacidade/Termos de Uso dentro do app.
*   **Desktop Experience:** Interface otimizada para análise e planejamento em telas grandes.

---

## ⚙️ Arquitetura e Evolução

O Pacemaker combina tecnologias modernas com uma visão de produto modular e escalável:

*   **Frontend:** Single Page Application (SPA) ágil e responsiva.
*   **Backend/Data:** Ecossistema Firebase (Auth anônima/Google, Firestore com rules deny-all) + proxies serverless na Vercel (`api/gemini/generate.js` e `api/strava/token.js`) com validação de token, App Check (reCAPTCHA Enterprise) e rate limit persistente.
*   **AI Engine:** Google Gemini API com motor de contexto proprietário.
*   **Evolução:** Arquitetura preparada para crescimento contínuo da plataforma e expansão de funcionalidades.

---

## 🧪 Testes e backup

*   **Testes:** `npm test` roda a suíte em `tests/` (Node >= 18, sem dependências de runtime do app).
*   **Backup do Firestore:** no plano Spark não há export gerenciado; o backup é feito pelos scripts de dump/restore em `scripts/` (ver `scripts/README.md` e `docs/backup-firestore.md`). Dumps contêm dados pessoais e nunca vão para este repositório público.
*   **Operação:** runbook de staging/produção/rollback em `docs/runbook.md`; setup do App Check em `docs/app-check-setup.md`.

---

## 🛠️ Engineering Workflow

O fluxo oficial de engenharia — Issues, branches, Pull Requests, Preview Deployments, Definition of Done e Quality Gates — está em [docs/engineering-workflow.md](docs/engineering-workflow.md).

Esse documento diferencia controles **adotados**, **planejados** e **a configurar**. Alterações versionadas devem seguir esse workflow antes de chegar à `main`.

---

## 🗺️ Roadmap de Evolução

### v1.0 — Beta fechado (Atual)
*   Validação com um grupo pequeno de testers, com foco em segurança, estabilidade do Coach e qualidade do plano semanal.

### Public Release (futuro)
*   Abertura para a comunidade de corredores, após a validação do beta.

### v1.1 — Coach Evolution
*   **Coach Socrático:** IA investigativa que aprofunda o contexto antes de sugerir mudanças.
*   **Discordância Inteligente:** Capacidade de negar treinos prejudiciais com base em dados de segurança.

### v2.0 — Automatic Planning
*   **Plano Adaptativo:** Replanejamento dinâmico automático.
*   **Treino Automático:** Sugestões proativas diárias baseadas no seu estado de recuperação.

---

**Cada treino conta uma história. O Pacemaker garante que ela influencie o próximo capítulo.**

© 2026 Pacemaker. Transformando dados de corrida em decisões inteligentes.
