# 📊 Gantt & Kanban

Ferramenta de acompanhamento de projetos: Kanban próprio (Firestore) com board de colunas configuráveis, Gantt automático a partir das mesmas tasks, e um módulo de burn-up (escopo x concluído ao longo do tempo).

## 🚀 Funcionalidades

*   **Kanban nativo:** board com colunas configuráveis por projeto, drag-and-drop (HTML5 Drag and Drop API) entre colunas.
*   **Gantt automático:** as mesmas tasks do Kanban aparecem como barras de linha do tempo, sem retrabalho de cadastro.
*   **Burn-up:** gráfico de escopo x concluído (em pontos), derivado das datas de criação/conclusão de cada task (Chart.js).
*   **Multi-projeto:** vários boards independentes no mesmo app, com permissão granular por usuário.
*   **Milestones internas:** agrupam tasks, com histórico de sprint e progresso automático.
*   **Visão externa:** link somente-leitura pra compartilhar status com cliente, sem exigir login completo.

## 🛠️ Tecnologias

*   **Frontend:** HTML5, CSS3 (Variáveis, Grid/Flex), JavaScript (ES6+) — sem build step, sem framework.
*   **Backend:** Firebase (Auth + Firestore) — única fonte de dados, sem API externa.
*   **Gráficos:** Chart.js (CDN) no módulo de burn-up.

## 📋 Como usar

1.  **Config do Firebase:** `config.json` na raiz já traz a config do client (pública por design — não é segredo; a segurança real vem das Firestore Security Rules e do Firebase Auth).
2.  **Primeiro acesso:** cadastre-se, um admin aprova seu usuário e libera os projetos/módulos que você pode ver.
3.  **Projetos:** em ⚙ Configurações, crie um projeto novo — já nasce com 3 colunas padrão (A Fazer/Fazendo/Concluído), editáveis em "⊟ Colunas".
4.  **Tasks:** clique em "＋ Nova task" numa coluna do Kanban. Preencha pontos (pra alimentar o burn-up) e datas (pra alimentar o Gantt).
5.  **Burn-up:** aba "Burn-up" — soma pontos criados até cada dia (escopo) e pontos concluídos até cada dia (feito), comparando as duas curvas.

## 🔒 Segurança

Este app não guarda mais nenhum token de serviço externo no client — a integração com GitLab foi removida. A única config exposta no bundle é a do Firebase client, que é pública por design; o acesso real é controlado por Firestore Security Rules + Firebase Auth (aprovação de usuário, permissões por projeto/módulo).

---
*Desenvolvido para acompanhamento de cronogramas e backlog de projetos.*
