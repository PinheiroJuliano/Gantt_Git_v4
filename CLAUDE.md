# Gantt_Git_v4 — Gantt & Kanban

SPA vanilla JS (sem build, sem framework): `index.html` + `script.js` (~2900 linhas) + `style.css`. Hospedado em Vercel (`vercel.json`) e GitHub Pages (`.github/workflows/deploy.yml`). Backend: Firebase (Auth + Firestore), sem servidor próprio.

## Origem

Nasceu como um visualizador de Gantt que puxava Issues do GitLab (grupo/milestone de um cliente específico, "Porto Seguro - EPC") via API v4, com progresso/status sobreposto manualmente num objeto Firestore separado. Em 2026-12-02/03, virou um sistema de gestão de projetos nativo (Kanban + Gantt + burn-up), sem depender de nenhuma API externa — ver "Histórico de decisões" abaixo.

## Stack e persistência

- **Firebase Auth**: login/registro com aprovação por admin (role `pending`→`user`/`admin`), igual ao padrão usado no projeto `thermal-data-analysis`.
- **Firestore**, coleção `gantt`:
  - `gantt/projects_registry` → `{ projects: [...], activeProjectId }`. Cada projeto: `{ id, name, kanbanColumns, tags, members, archived, firebaseConfig? }`.
  - `gantt/users/items/{email}` → perfil do usuário (`role`, `allowedProjects`, `allowedModules`).
  - `gantt/{projectDocId}` (um por projeto) → `{ milestones (Sprints), phases (Fases), periods (Milestones) }`.
  - `gantt/{projectDocId}/tasks/{taskId}` (subcoleção) → uma task do Kanban por doc.
- Sem backend próprio — todo CRUD é client-side, autenticado via Firebase Auth; segurança real depende das Firestore Security Rules (não auditadas nesta sessão).

## Hierarquia de dados

```
Projeto
 └─ Fase (phases)                    — recorte grande (ex.: "Fase 1"/"Fase 2")
     └─ Milestone (periods)          — corte de tempo dentro da Fase (ex.: trimestre/mês)
         └─ Sprint (internalMilestones, rótulo "Sprint" na UI) — data início/fim, histórico de concluídas
             └─ Task (tasks/{id})    — Kanban + Gantt
```

- `Sprint.periodId` → aponta pro Milestone (period).
- `Milestone (period).phaseId` → aponta pra Fase.
- `Task.internalMilestoneId` → aponta pro Sprint (não mudou desde a criação do Kanban).
- **Nota de nomenclatura**: o conceito que o código chama internamente de `internalMilestones`/`ms*` (funções, variáveis) é hoje rotulado como **"Sprint"** na UI — não foi renomeado no código pra evitar um refactor arriscado. Os dois níveis novos usam nomes sem a palavra "milestone" no código (`phases`/`periods`) justamente pra não colidir com esse legado.

### Modelo de uma Task
```js
{
  title, description, columnId, order,
  comments,                           // texto livre — o que foi feito pra concluir / o que falta (2026-12-08)
  start, end,                         // end = prazo previsto (alimenta o Gantt + flag de atraso), não é data de conclusão
  points,                             // peso Fibonacci (1,2,3,5,8,13,21) — alimenta o burn-up
  status, pct,                        // Andamento/Pausada/Concluída/Aguardando/Não iniciada
  priority,                           // Baixa/Média/Alta/Urgente
  impact,                             // Baixo/Médio/Alto
  assigneeEmail,                      // deve estar em project.members
  labels,                             // array de IDs de tag (project.tags)
  internalMilestoneId,                // Sprint
  createdAt, completedAt, updatedAt,  // Timestamps — createdAt/completedAt alimentam o burn-up; completedAt é a conclusão real (timestamp automático ao entrar numa coluna isDoneColumn/status Concluída)
  iid,                                // numeração cosmética (#12) — id real do Firestore fica em .id
}
```

## Views

`fases` (lista de Fases → `fase`, detalhe de uma Fase com seus Milestones e Sprints agrupados) · `acompanhamento` (**tela inicial**: burn-up no topo + Gantt das Sprints do Milestone atual por data, embaixo — `getCurrentPeriod()`, com dropdown pra trocar) · `tasks` (Gantt flat, com filtros de status/prioridade/"minhas tasks" — sem burn-up, isso ficou só em `acompanhamento`) · `kanban` (board com colunas configuráveis por projeto, drag-and-drop nativo HTML5) · `drill` (Sprint → suas tasks, chegado a partir de `fase` ou `acompanhamento` — "Voltar" devolve pra quem chamou, via `drillOrigin`) · modo externo (`?externo=1`, somente leitura, sem exigir login completo).

## Histórico de decisões

| Data | Decisão |
|------|---------|
| 2026-12-02 | **Remoção total do GitLab.** O repositório (`github.com/PinheiroJuliano/Gantt_Git_v4`) é público e tinha um token real do GitLab exposto em 2 lugares (`config.json` e um `<script>` inline no `index.html`) — achado durante o estudo da estrutura, revogação tratada separadamente pelo usuário. Decisão: construir um Kanban nativo (Firestore) em vez de conectar no Microsoft Planner (exigiria OAuth/MSAL que o app nunca teve, e o Planner tem modelo de progresso pobre — só 3 estados, sem campo de pontos). Removida toda a camada de fetch (`fetchAllPages`/`loadFromAPI`/`mapIssue`/`inferStatus`/`inferProgress`) e o layer `progress[iid]` que existia só pra sobrepor dados do GitLab — `pct`/`status` passaram a ser campos diretos na task. Limpeza adicional: uma segunda chave hardcoded (JSONBin, fallback morto) também foi removida, junto com `database.json`/`.gitlab-ci.yml` legados. Migração dos dados antigos (issues/progress salvos no Firestore) pra tasks novas via botão admin "Importar dados do GitLab" (`runMigration`), com correção de `createdAt` usando a melhor data disponível (`issue.start`) pra não distorcer o burn-up histórico. |
| 2026-12-02 | **Kanban + burn-up nativos.** Colunas configuráveis por projeto (`project.kanbanColumns`, modal "⊟ Colunas"), drag-and-drop via HTML5 Drag and Drop API nativa (primeira vez nesse padrão no projeto — antes só existia arraste manual de mouse/touch pra % de progresso). Burn-up com Chart.js via CDN (primeira dependência externa real do app) — 2 curvas (escopo/concluído em pontos) somadas por `createdAt`/`completedAt` de cada task. |
| 2026-12-02/03 | **8 melhorias incrementais**: (1) Tags cadastráveis pelo admin por projeto (`project.tags`), chips no Kanban/Gantt reaproveitando `buildIssueLabelsHTML` (função que já existia, criada originalmente pras labels do GitLab, estava sem uso). (2) Atribuição de responsável — `project.members` sincronizado automaticamente quando o admin marca/desmarca um usuário nos projetos dele (não lê a coleção global de usuários, por escopo/segurança). (3) Peso Fibonacci substituindo o campo livre de "Pontos". (4) Prioridade (Baixa/Média/Alta/Urgente), com filtro próprio. (6) 4 botões de intervalo rápido no burn-up (último mês/3 meses/semestre/ano). (7) Navegação por arraste (pan) no gráfico de burn-up, via `mousedown`/`mousemove` direto no canvas — sem plugin novo, pra não precisar de um adapter de escala de tempo. (8) Feedback visual no drag-and-drop (coluna de destino destaca, card fica semitransparente arrastando, pisca ao soltar). (9) Arquivar projetos (`project.archived`) — some da lista principal sem apagar nada, tela "Projetos arquivados" só pro admin. *(Item 5, colunas configuráveis, já tinha saído pronto do passo anterior.)* |
| 2026-12-03 | **Hierarquia Fase > Milestone > Sprint > Task.** O que já existia como "Milestone" (data início/fim + histórico de sprint) foi re-rotulado como **"Sprint"** na UI (sem renomear função/variável no código) pra abrir espaço pra dois níveis novos acima: **Fase** (recorte grande, ex. "Fase 1"/"Fase 2") e **Milestone** (novo conceito — corte de tempo dentro da Fase, maior que o Sprint). Decisão de custo: em vez de construir telas de drill-down novas (Fases→Milestones→Sprints), a visão Macro existente ganhou só 2 filtros (Fase/Milestone) + badge — reaproveita 100% da tabela/toolbar que já existia. |
| 2026-12-03 | **Import do backlog da planilha de burn-up do projeto `thermal-data-analysis`** (`docs/burnup_thermal_data_analysis.xlsx`, aba Backlog, 40 itens) pro projeto "TTP - T-DAS". Botão admin-only "Importar backlog TDA" (`runBacklogImport`, mesmo padrão do `runMigration` do GitLab): cria 2 Fases, 1 Milestone + 1 Sprint "importado" por Fase (pra aparecer na visão Macro), 1 tag por categoria da planilha (12 tags), e as 40 tasks na coluna certa por status (Concluído/Em andamento/Pendente → mapeamento direto pras 3 colunas padrão). Datas de `createdAt`/`completedAt` corrigidas pra bater com "Inclusão no escopo"/"Conclusão" da planilha (não a data de hoje), pra não destruir o histórico real no burn-up. Guardado por `project.backlogImportedAt` — não roda duas vezes. |
| 2026-12-04 | **Tela "Acompanhamento" (nova tela inicial).** Usuário achou a visão macro fraca pra acompanhamento executivo: queria burn-up + Gantt juntos, focados no Milestone atual, antes de qualquer outra coisa. Criada a view `acompanhamento` (`renderAcompanhamentoGantt`, `getCurrentPeriod`): burn-up (reaproveitado de `tasks`, que voltou a ser só a lista/Gantt flat sem burn-up) + abaixo dele o Gantt das Sprints do Milestone "atual" (janela de datas contém hoje; senão o próximo futuro; senão o mais recente passado), com dropdown pra trocar o Milestone manualmente. Virou a tela que abre no boot e ao trocar de projeto (antes era `fases`). Ajustes de navegação no mesmo pacote: clicar numa Sprint no Acompanhamento vai direto pro drill (antes ficava renderizado em cima, sobreposto) — `enterDrill` agora também esconde `acompanhamentoWrap`; o botão "← Voltar" do drill não volta mais sempre pra lista de Fases — guarda a origem (`drillOrigin`: `fase`+`faseId` ou `acompanhamento`) em `enterDrill` e devolve pro lugar certo em `exitDrill`. Filtro padrão do burn-up trocado de "desde a task mais antiga" pra **últimos 3 meses** (`setBurnupRange(3)`) — não é mais atrelado ao período do Milestone selecionado; "↺ Resetar" também passou a cair nesse mesmo padrão (antes limpava pros dois extremos em branco). |
| 2026-12-08 | **Sprint do formulário de task + descoberta rápida.** (1) Campo `comments` (textarea "Comentários") — registra o que foi feito pra concluir ou o que falta, separado da `description`; mostra um ícone 💬 (com o texto no tooltip) no card do Kanban quando preenchido. (2) Seletor de Tags trocado de lista de chips sempre visível (ocupava muita altura com muitas tags) pra um dropdown fechado por padrão (`.tag-dropdown-panel.open`, mesmo padrão de toggle+fecha-ao-clicar-fora já usado no menu do usuário) — botão mostra os nomes selecionados. (3) Campo "Título" de task nova vem pré-preenchido com `#<próximo iid> - ` (cursor no final) — o `#iid` que já aparecia separado em todo lugar (card, Gantt, pickers) continua existindo igual, isso só ajuda a digitar o título já no padrão. (4) Botão "＋ Nova Task" visível no topo do Kanban (antes só existia escondido no rodapé de cada coluna, que continua existindo) e no início da toolbar de filtros da view Tasks (que não tinha nenhum atalho de criação antes). |
| 2026-12-10 | **Identificação de Milestone no burn-up.** Usuário queria ver qual Milestone cobre cada trecho do gráfico sem abrir outra tela. Plugin inline do Chart.js (`milestoneBandsPlugin`, registrado só nesse chart): `beforeDraw` pinta uma banda translúcida (12%, cor do Milestone) atrás da linha, de ponta a ponta da altura do chart; `afterDraw` pinta uma faixa sólida de 8px reservada por `layout.padding.top` (não sobrepõe a linha). Posição das bandas calculada por interpolação linear de data→índice da série (`seriesT0`/`dayStepMs` derivados dos 2 primeiros pontos já computados, não duplica o cálculo de `dayStep` de `computeBurnupSeries`) — necessário porque o eixo X é `category` (índices igualmente espaçados), não `time`. Hover: listener de `mousemove` novo no canvas (`setupBurnupPan`), só dispara dentro da faixa de 8px no topo — não conflita com o tooltip nativo do Chart.js (que é por ponto de dado, mode `nearest`/`intersect:true` por padrão). Tooltip custom (`#burnupMsTooltip`, div HTML posicionado via `getBoundingClientRect`, não canvas) mostra nome do Milestone + as 5 tasks de maior peso (`getTasksForPeriod`: soma as tasks de todas as Sprints daquele Milestone, via `internalMilestoneId`→Sprint→`periodId`). |

## Estado atual / pendências

- **Commits** (`origin/main`): `a616013` (Sprint 1 — remoção GitLab, Kanban/burn-up nativos, hierarquia Fase>Milestone>Sprint>Task), `b302a9e` (Sprint 2 — navegação de Fases, fusão Tasks+burn-up, bugs da Sprint 1), `ec9e6ab` (tela Acompanhamento + navegação). O pacote de 2026-12-08 (Comentários, dropdown de Tags, título pré-preenchido, botões "Nova Task") é o próximo a caminho de commit.
- **Testado em navegador real pelo usuário** (Edge) ao longo de várias rodadas — vários bugs reais só apareceram nesse teste (ver histórico de decisões e commits); verificação estática (sintaxe + toda função/ID referenciada existe) é feita a cada mudança, mas não substitui o teste manual.
- **Token do GitLab exposto no histórico do git** — mesmo removido do `HEAD` atual, continua legível nos commits antigos (`29ddeb6` em diante) enquanto o histórico não for reescrito (ação destrutiva, decisão separada do usuário). Revogação do token no GitLab é responsabilidade do usuário, tratada fora do código.
- **Firestore Security Rules não auditadas** — toda a segurança de leitura/escrita hoje depende de regras que não foram revisadas nesta sessão (só o código client-side).
