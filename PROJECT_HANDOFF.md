# PROJECT_HANDOFF.md

> Documento gerado a partir do código real e de validações efetivamente executadas (build, typecheck, testes, `EXPLAIN ANALYZE`, browser real) na sessão que implementou os Milestones 3–6, corrigido após auditoria preparatória pós-M6 e atualizado com o M7-A Foundation em 2026-08-20. O projeto agora é um repositório Git; `main` contém o baseline aprovado até o Product M6 e o M7 está sendo desenvolvido na branch `m7-job-lifecycle-reliability`. Não existem `task.md` ou `implementation_plan.md`. Se algo aqui divergir do código, **o código vence**.
>
> **Regra de leitura:** as seções marcadas como **comportamento atual confirmado** descrevem exclusivamente o que já existe. Seções marcadas como **arquitetura desejada/futura** são propostas ainda não implementadas e não autorizam o início automático de um milestone.

---

## 1. Visão do produto

Estamos construindo uma plataforma **source-agnostic de Social & Media Intelligence** — não um "monitor de Instagram". O objetivo é consolidar conteúdos e interações de múltiplas fontes públicas sob um modelo de dados único. **Instagram é apenas a primeira source.** Facebook, X/Twitter, TikTok, YouTube, portais de notícias, RSS e blogs são fontes futuras potenciais — o schema e a arquitetura de ingestão foram desenhados para acomodá-las sem reescrita estrutural (com uma ressalva real documentada na seção 7).

**Stack atual:**
- Next.js (App Router, Turbopack) + React + TypeScript
- Supabase (Postgres) via `pg` direto (`DATABASE_URL`) — não via Supabase client para dados, só para Auth
- Apify (provider de coleta atual)
- Vercel (deploy alvo)
- Vitest (suíte de testes, ambiente Node — sem `jsdom`/`@testing-library`)

---

## 2. Arquitetura atual (schema real, `supabase/migrations/`)

Migrations, em ordem de aplicação:
1. `20260820193000_initial_schema.sql` — todas as tabelas base
2. `20260820193100_indexes_and_triggers.sql` — índices + trigger de `updated_at`
3. `20260820203000_organization_memberships.sql`
4. `20260820220000_feed_indexes.sql` (M4)
5. `20260821090000_content_detail_indexes.sql` (M5)
6. `20260821140000_collection_jobs_created_index.sql` (M6)
7. `20260822090000_migration_checksums.sql` (M7-A)
8. `20260822100000_job_lifecycle_foundation.sql` (M7-A)
9. `20260822110000_job_lifecycle_backfill.sql` (M7-A)
10. `20260822120000_job_lifecycle_constraints.sql` (M7-A)
11. `20260822130000_rls_default_deny.sql` (M7-A)

Aplicadas via `npx tsx scripts/apply-migrations.ts` (runner próprio, tabela `_migrations` de controle — não é o Supabase CLI).

**Estado remoto confirmado após o M7-A:** as 11 migrations estão registradas em `_migrations`, todas com checksum SHA-256 correspondente aos bytes dos arquivos locais. As 15 tabelas `public` esperadas estão com RLS habilitado e sem policies. A migration `20260822130000_rls_default_deny.sql` agora reproduz explicitamente essa postura default-deny para os papéis do Data API. O app continua acessando dados server-side por `DATABASE_URL`; RLS não é `FORCE` para não bloquear o papel direto do banco.

**Runner atual confirmado:** `scripts/apply-migrations.ts` calcula SHA-256 dos bytes exatos de cada arquivo, serializa runners concorrentes com advisory lock de sessão, falha quando uma migration aplicada não existe localmente ou quando o checksum diverge, e grava SQL + registro do checksum na mesma transação. O upgrade legado é determinístico: cria/detecta `_migrations`, adiciona `checksum` nullable, preenche somente hashes nulos por trust-on-first-use e só então aplica `NOT NULL`, tudo numa transação; falha no bootstrap faz rollback integral e uma nova execução é segura. `scripts/register-migration.ts` usa o mesmo lock/bootstrap e recusa arquivos inexistentes ou hashes divergentes.

### Tabelas e relações

- **`organizations`** (`id, name, slug`) — tenant raiz.
- **`organization_memberships`** (`id, organization_id, user_id, role`) — liga `auth.users` (Supabase Auth) a uma organização. `UNIQUE(organization_id, user_id)`. É a base de toda autorização por workspace.
- **`workspaces`** (`id, organization_id, name, slug`) — `UNIQUE(organization_id, slug)`.
- **`sources`** (`id, workspace_id, type, name, config, is_active`) — `UNIQUE(workspace_id, type)`. Hoje só `type='instagram'` é produzido pelo app, mas o campo é texto livre (sem CHECK) — testes já usam tipos arbitrários como `mock_overview` sem problema.
- **`monitored_entities`** (`id, workspace_id, entity_type, name, description, metadata, is_active`) — a entidade do mundo real (ex.: "NASA").
- **`entity_source_links`** (`id, monitored_entity_id, source_id, platform_identifier, actor_id, collection_config, is_active`) — `UNIQUE(source_id, platform_identifier)`. Representa a presença de uma entidade numa source (ex.: "NASA no Instagram = @nasa"). **`actor_id` nunca é populado por nenhum código do projeto** (ver seção 7).
- **`actors`** (`id, source_id, external_id, platform_username, display_name, bio, avatar_url, profile_url, is_verified, current_followers, current_following, current_posts_count, platform_data`) — `UNIQUE(source_id, external_id)`. O perfil normalizado, resolvido por ID interno estável da plataforma.
- **`contents`** (`id, source_id, actor_id, external_id, content_type, url, body, hashtags[], mentions[], media_type, media_urls[], current_likes, current_comments_count, current_views, current_shares, platform_data, published_at, first_collected_at, last_collected_at`) — `UNIQUE(source_id, external_id)`. **Não tem `workspace_id`** — todo escopo por workspace passa por `source_id → sources.workspace_id`.
- **`interactions`** (`id, source_id, content_id, actor_id (nullable), external_id, interaction_type, body, author_external_id, author_username, parent_interaction_id, current_likes, platform_data, published_at, first_collected_at, last_collected_at`) — `UNIQUE(source_id, external_id)`. `parent_interaction_id` existe no schema mas **é sempre `null` na prática** (o normalizador do Instagram nunca resolve threading).
- **`collection_jobs`** (`id, workspace_id, source_id, job_type, status, target_identifier, input_params, provider, provider_run_id, result_summary, retry_count, max_retries, error_message, scheduled_at, started_at, completed_at, next_attempt_at, last_transition_at, terminal_reason_code, created_at`) — **sem `updated_at`**. CHECK permite `pending|dispatching|dispatched|running|processing|completed|failed|partial`, mas o lifecycle legado ainda só escreve `pending|dispatched|processing|completed|failed` (ver seção 3). `max_retries` significa retries adicionais: `3` permite 1 tentativa inicial + até 3 retries. Contadores negativos ou `retry_count > max_retries` são rejeitados.
- **`collection_job_attempts`** — histórico por tentativa com número one-based, estado, identidade de provider/run, timestamps por estágio, lease/heartbeat, erro, retryability, resumo e metadata. `(collection_job_id, attempt_number)` e `(provider, provider_run_id)` são únicos; só uma tentativa ativa é permitida por job. `provider_run_id` pode passar de `NULL` a um valor uma vez e depois é imutável. **`provider` permanece nullable no M7-A exclusivamente para backfill legado incompleto; attempts criados pelo lifecycle novo no M7-B deverão obrigatoriamente ter provider conhecido e essa regra deve ser promovida a invariant/constraint compatível.**
- **`collection_job_events`** — stream de auditoria por job/attempt com `event_key` idempotente opcional. É **append-only por contrato da camada de aplicação**: não há trigger bloqueando UPDATE/DELETE para preservar cascades; o repository futuro deve expor apenas INSERT e leitura, nunca update genérico.
- **`raw_payloads`** (`id, collection_job_id, source_id, external_id, content_type, payload jsonb, is_processed, processing_error, collected_at`) — `UNIQUE(collection_job_id, source_id, external_id)`. Idempotente por job **somente quando `external_id` não é `NULL`**; no PostgreSQL, a constraint atual permite múltiplas linhas com `external_id = NULL`. O mesmo item pode ser salvo de novo em jobs diferentes (preserva histórico de observações — intencional). `is_processed` e `processing_error` existem no schema, mas nenhum código atual os atualiza.
- **`metric_snapshots`** (`id, source_id, entity_type, entity_id, metric_name, value, previous_value, collection_job_id, captured_at`) — CHECK `entity_type IN ('actor','content','interaction')`. `entity_id` é polimórfico, sem FK formal (convenção de aplicação, não de schema).

---

## 3. Pipeline de ingestão (fluxo real implementado)

```
Monitored Entity → Entity Source Link → Collection Job → CollectorProvider → Apify
    → Webhook (/api/webhooks/apify) → RAW (raw_payloads) → Normalizer
    → Actors / Contents / Interactions (upsert) → Metric Snapshots (change-only)
```

### Comportamento atual confirmado

**Disparo manual** (`src/app/api/workspaces/[workspaceId]/monitored-entities/[entityId]/collect/route.ts`):
1. Auth (`getUserFromRequest`) + authorization (`checkWorkspaceAuthorization`).
2. Valida entidade ativa e busca o primeiro `entity_source_link` ativo. A query não verifica `sources.type`; o fluxo e as mensagens tratam esse link como Instagram.
3. **Idempotência/concorrência**: `pg_advisory_xact_lock(hashtext(workspace-source), hashtext(target))` dentro de transação, `SELECT` de job ativo (`status IN ('pending','dispatched','running','processing')`) + `INSERT` atômico — testado com `Promise.all` de requisições simultâneas reais (`src/__tests__/manual-collection.test.ts`), garante 1 job/1 chamada ao Apify mesmo sob concorrência real.
4. `await orchestrator.dispatchJob(job.id)` — aguardado, mas **só até a Apify aceitar o run** (`ApifyCollector.startRun` usa `waitSecs: 0`), não até o scraping terminar. Responde `202` com `{job_id, status:'dispatched'}`.

**`ApifyCollector.startRun`** (`src/collectors/apify/client.ts`) configura `webhooks: [{eventTypes, requestUrl: APP_BASE_URL+'/api/webhooks/apify', headersTemplate com x-webhook-secret, idempotencyKey: job.id}]` — essa configuração foi **adicionada no M3** depois de descoberto que a infraestrutura de webhook (idempotência, lock) existia mas não havia rota HTTP nem configuração de callback (jobs ficariam presos em `dispatched` para sempre).

**Webhook** (`src/app/api/webhooks/apify/route.ts`): valida secret (comparação constant-time), extrai `eventData.actorRunId`/`resource.status`, delega 100% para `JobOrchestratorService.processWebhook` — sem duplicar lógica.

**`processWebhook`** (`src/services/job-orchestrator.service.ts`):
- Encontra job por `(provider, provider_run_id)`.
- **Idempotência no caminho de sucesso**: `SELECT ... FOR UPDATE` dentro de transação; se já `processing|completed|failed`, ignora entrega duplicada (`processed:false`). Testado com 3 webhooks `SUCCEEDED` concorrentes reais — exatamente 1 processado.
- **Idempotência incompleta no caminho retryable/failure**: em falha do provider, o lock é liberado (`COMMIT`) antes de `handleJobError`. Se o erro for retryable, o job volta para `pending`; `pending` não está na guarda de duplicidade. Um replay do mesmo webhook de timeout pode ser processado novamente e consumir outra tentativa, e entregas retryable concorrentes atravessam uma janela entre o `COMMIT` e o update. Não há teste cobrindo esse caso.
- Sucesso: transiciona para `processing`, libera o lock, e **fora da transação** roda `fetchResults` → `RawIngestionService.ingestRawItems` → `NormalizedIngestionService.ingestJobPayloads` → `status='completed'` com `result_summary`.
- Falha reportada pelo provider: passa por `handleJobError`, que classifica retryable versus fatal.
- **Falha global de fetch/RAW/ingestão após entrar em `processing`**: não passa por `handleJobError`; o `catch` grava diretamente `status='failed'`, `completed_at` e `error_message='Ingestion failed: ...'`, sem retry.

**Fluxo RAW/normalização real:**
- `RawIngestionService` persiste `results.items` com `ON CONFLICT DO NOTHING`, sujeito à ressalva de `external_id = NULL` acima.
- A normalização **não relê `raw_payloads`**. `processWebhook` reconstrói `{contentType, payload}` diretamente de `results.items` e passa esse array a `NormalizedIngestionService`.
- `raw_payloads.is_processed` permanece `false` e `processing_error` permanece `NULL`; não existe atualização desses campos em nenhum serviço/repository.
- `NormalizedIngestionService` captura erros individualmente por profile/post/comment, loga e continua. Consequentemente, um job pode terminar `completed` apesar de processamento parcial. `result_summary` informa apenas contagens processadas; não lista falhas de normalização.
- `MetricSnapshotRepository.recordChange` transforma falhas em retorno `{status:'failed'}`; o normalizador não inspeciona esse retorno. Uma falha de snapshot também não impede `completed`.

**Estados realmente usados pelo lifecycle legado**: `pending` (criação e retry), `dispatched`, `processing`, `completed`, `failed`. `dispatching` foi adicionado ao schema para o claim do M7-B, mas ainda não é escrito pelo código funcional. **`running` e `partial` também ainda não são escritos**.

**`result_summary`** (só setado em `completed`, nunca em `failed`): `{rawReceived, rawCreated, rawSkipped, rawFailed, actorsProcessed, contentsProcessed, interactionsProcessed}`. **Não existe contagem de "atualizados"** separada de "criados" nem contagem/descrição de erros individuais de normalização ou snapshots.

**Retries** (`handleJobError`): erro retryable (timeout, rate limit, 429, 5xx) + `retry_count < max_retries` → `retry_count++`, `status='pending'`. Senão → `status='failed'`. `max_retries` conta retries adicionais (`3` = até 4 attempts no total). **Ainda não existe nada que redespache um job `pending` depois disso** (ver seção 7 — gap crítico); o código legado também ainda não preenche `next_attempt_at` nas novas falhas.

**Attempts/provider runs após M7-A:** as tabelas e colunas de foundation existem, mas o dispatch/webhook legado ainda não cria nem atualiza attempts/events. O backfill remoto criou 2 attempts e 2 eventos de auditoria a partir dos 2 jobs `completed`, marcados com `legacyBackfill=true` e `historyIncomplete=true`; os `provider_run_id` existentes ficaram preservados por tentativa. Novos jobs ainda usam apenas `collection_jobs.provider_run_id`, portanto redispatch, claim/lease, backoff e heartbeat só se tornam reais quando o M7-B integrar o lifecycle ao foundation.

**Acoplamento atual a Instagram:** apesar das interfaces e tabelas genéricas, `dispatchJob` envia sempre `sourceType: 'instagram'`; RAW detection importa `detectApifyItemType` do conector Instagram; a normalização importa diretamente `normalizeInstagramProfile/Post/Comment`; e a coleta manual trata o primeiro link ativo como Instagram sem consultar `sources.type`. Esse é comportamento atual, não apenas uma ressalva futura.

**Metric snapshots change-only** (`MetricSnapshotRepository.recordChange`): `pg_advisory_xact_lock` + compara com o snapshot mais recente da entidade/métrica; só insere se for a primeira observação ou o valor mudou.

**Tratamento de null**: `current_views` é `null` para posts sem vídeo (não `0`); `current_shares` é sempre `null` para Instagram (não exposto pela Apify); `current_likes`/`current_comments_count` são `0` reais quando a Apify não reporta (nunca `null`) — o pipeline nunca transforma ausência de dado em zero fabricado, nem zero real em ausência.

---

## 4. Milestones concluídos

### Pipeline Core — Milestones 1–8
`organizations` → `metric_snapshots` (schema completo), `CollectorProvider`/`ApifyCollector`, schemas Zod (`src/connectors/instagram/schemas.ts`), RAW ingestion idempotente para `external_id` não nulo, upsert normalizado idempotente, resolução de actor/content/interaction, metric snapshots change-only, advisory locks, orquestração de job, retries classificados (retryable vs fatal), webhook idempotente no caminho de sucesso (lógica **e** rota HTTP — a rota foi um gap fechado no M3), logs estruturados via `src/lib/logger.ts` (console/runtime, não persistente). As limitações de failure/retry, RAW e processamento parcial estão documentadas nas seções 3 e 7. **Divergência conhecida**: "correlation IDs" citados em handoffs anteriores não existem como conceito — usa-se `jobId` como contexto de log.

### Product M1 — Application Shell
Layout/sidebar/header (`src/app/layout-shell.tsx`), `WorkspaceProvider` (`src/context/workspace-context.tsx`), Supabase Auth verificado no backend (`getUserFromRequest`), `checkWorkspaceAuthorization(userId, workspaceId)` (`src/lib/auth.ts`) usado em toda rota. `service_role` key declarada no schema de env mas **nunca instanciada em nenhum código** (dead config, não é risco de segurança). **Não existe tela de login** — nenhuma foi construída em nenhum milestone.

### Product M2 — Overview (`src/app/api/workspaces/[workspaceId]/overview/route.ts`)
Entidades/sources ativas, conteúdo 24h vs janela anterior, jobs recentes, crescimento de seguidores 7d, `topEngagementContent`. Decisões explícitas:
- **Top Engagement ≠ Trending**: `likes + comments_count`, nomeado `topEngagementContent`, nunca `trendingContent`. Trending real (evolução temporal) é escopo futuro.
- **Job Success Rate**: denominador só `completed`+`failed` (calculado client-side em `overview/page.tsx`, sobre os últimos 10 jobs retornados).
- **Follower growth 7d**: baseline = último snapshot **em ou antes de** `NOW() - INTERVAL '7 days'` (`DISTINCT ON (entity_id) ... WHERE captured_at <= NOW() - INTERVAL '7 days' ORDER BY captured_at DESC`), não o primeiro snapshot dentro da janela.

### Product M3 — Monitored Entities
CRUD completo (`src/app/api/workspaces/[workspaceId]/monitored-entities/`), normalização de handle Instagram (`src/lib/normalization.ts::normalizeInstagramHandle`, aceita `nasa`/`@nasa`/URL completa), coleta manual com dedup por advisory lock + dispatch aguardado-mas-rápido (ambos validados com teste de concorrência real), rota de webhook Apify (gap fechado nesta sessão).

**Limitação operacional da UI M3:** `pending|dispatched|running|processing` são tratados como ativos e registrados para polling a cada 3 segundos. Um retry preso em `pending` é consultado indefinidamente. `activePolls` não é usado para impedir registro duplicado e os intervals não têm cleanup geral no unmount/troca de workspace; reloads internos podem criar polling duplicado.

### Product M4 — Unified Feed (`src/app/feed/page.tsx` + `.../feed/route.ts`)
Paginação cursor/keyset (`(chave, id) < (cursor.v, cursor.id)`), busca full-text via `to_tsvector('portuguese', body) @@ plainto_tsquery(...)` (índice GIN já existente, sem extensão nova), filtros (source/monitored entity/actor/tipo/período/busca), 3 ordenações (`recent`/`oldest`/`engagement`). **Achado crítico validado com `EXPLAIN ANALYZE` real**: `source_id = ANY($array)` — mesmo com 1 elemento — faz o Postgres descartar o índice composto e cair num Sort completo; a correção é despachar `source_id = $1` (escalar) quando há exatamente 1 source, caindo pra `ANY()` só com múltiplas. Resolução de monitored entity → actors via `LOWER(actors.platform_username) = entity_source_links.platform_identifier` (não via `actor_id`, que nunca é populado). Filtros só passaram a sincronizar com a URL no M5 (retrofit).

### Product M5 — Content Detail (`src/app/feed/[contentId]/page.tsx`)
Rota dedicada (não modal) + retrofit do Feed pra sincronizar filtros na URL via `router.replace`. Galeria de mídia completa (não só a 1ª), histórico de métricas via `MetricSnapshotRepository.findByEntity` reaproveitado, `hasSufficientHistory` (`points.length >= 2`) evita fabricar tendência com 0-1 pontos. Comentários paginados (`recent`/`top`, cursor/keyset), autor com fallback (`author_username`/`author_external_id` quando `actor_id` é nulo). Deep link funciona sem passar pelo Feed. `EXPLAIN ANALYZE` confirmou que `content_id` escalar (nunca `ANY()` aqui) usa os índices perfeitamente.

### Product M6 — Collection Jobs (`src/app/collection-jobs/` + `.../jobs/`)
Lista paginada (cursor/keyset por `created_at`, `workspace_id` sempre escalar — mais simples que o Feed, sem o dance de resolução de sources), filtros (status/source/provider/target/período), detalhe do job com `result_summary` estruturado, duração/elapsed calculados só com timestamps suficientes, `provider_run_id` como informação técnica secundária, `retry_count`/`max_retries` visíveis, resolução de monitored entity via `target_identifier ↔ entity_source_links.platform_identifier` (documentada como reflexo do estado **atual** do vínculo, não garantia histórica). **Indicador visual explícito de job "preso"** (`pending` com `retry_count > 0` → badge "Awaiting retry N/max — no auto-redispatch") — decisão confirmada com o usuário para tornar visível, sem implementar, o gap de scheduler (seção 7).

### M7-A — Job Lifecycle Foundation
Foundation concluído sem alterar dispatch, webhook, processamento ou UI: migration tracking com checksum/lock/bootstrap legado; expansão de `collection_jobs`; tabelas `collection_job_attempts` e `collection_job_events`; backfill legado auditável; constraints, índices e triggers; RLS default-deny formalizado; tipos centrais em `src/domain/job-lifecycle.ts`; verificador read-only `scripts/verify-m7-a.ts`; e rollbacks manuais em `supabase/rollbacks/`.

O backfill do banco remoto preservou os 2 `provider_run_id` existentes em 2 attempts e criou 2 eventos `attempt.legacy_backfilled`; ambos os históricos estão marcados como incompletos. Os 4 RAW existentes ficaram deliberadamente inalterados. `provider` nullable e ausência de trigger append-only nos eventos são decisões explícitas de compatibilidade do M7-A, com invariants da aplicação documentados para o M7-B. O índice único de job lógico ativo exigiu apenas separar dois alvos simultaneamente ativos numa fixture antiga de `collection-jobs.test.ts`.

---

## 5. Testes (estado real, verificado nesta sessão)

- **17 arquivos** de teste em `src/__tests__/`.
- **127 testes**, todos passando após o M7-A.
- `npx tsc --noEmit` — limpo.
- `npx next build` — limpo (Turbopack), todas as rotas compilam (ver seção 9 para lista completa).
- Ambiente de teste é **Node puro** (sem `jsdom`/`@testing-library`) — toda a suíte testa rotas de API diretamente (`GET`/`POST` importadas e chamadas com `Request` real, contra banco Postgres real com seed/cleanup por teste). **Comportamento de frontend (sincronização de URL, cliques, navegação) não é coberto por teste automatizado** — só por validação manual em browser real (ver padrão na seção 10).

**Revalidação pós-auditoria em 2026-08-20:** `npx tsc --noEmit` limpo; `npx vitest run` com acesso ao Supabase remoto = **15/15 arquivos e 110/110 testes passando**. A primeira tentativa dentro de sandbox sem acesso de rede falhou por DNS (`ENOTFOUND`), não por regressão do código.

**Validação M7-A em 2026-08-20:** baseline anterior confirmado em **15/15 arquivos e 110/110 testes**; testes específicos de checksum/foundation em **2 arquivos e 17/17 testes**; suíte final em **17/17 arquivos e 127/127 testes**. O bootstrap cobre banco legado sem coluna, coluna nullable parcial, instalação limpa, segunda execução no-op, falha + repetição segura, mismatch, concorrência e bytes exatos. `scripts/verify-m7-a.ts` confirmou 11 checksums, 2/2 attempts/eventos de backfill, zero attempts inválidos e RLS default-deny nas 15 tabelas.

**Lacunas de cobertura confirmadas:** não há testes para replay/concorrência de webhook retryable, claim concorrente de scheduler/worker, recuperação após crash, criação de attempts pelo lifecycle real, atualização de `raw_payloads.is_processed`, falhas individuais de normalização refletidas no status/resumo ou lifecycle dos intervals de polling no frontend. `strictNullChecks` está explicitamente `false` em `tsconfig.json`, apesar de `null` versus `0` ser uma distinção importante do domínio.

---

## 6. Decisões arquiteturais importantes (estabelecidas e a manter)

- **Source-agnostic é objetivo arquitetural, não estado completo do pipeline** — schema, domínio e nomenclatura são majoritariamente genéricos; execução atual continua acoplada a Instagram em `dispatchJob`, RAW detection, normalização e coleta manual. Uma segunda source não deve ser habilitada até existir dispatch explícito por `sources.type` em todas essas camadas.
- **Nenhuma `service_role` no browser** — todas as queries de dados passam por `pg` direto (`DATABASE_URL`) via `src/lib/db.ts`, nunca por um client Supabase privilegiado.
- **Authorization server-side por workspace** — `getUserFromRequest` → `checkWorkspaceAuthorization` em toda rota, sempre antes de qualquer query.
- **Cursor/keyset em datasets com potencial de grande volume** (`contents`, `interactions`, `collection_jobs`) — nunca offset/`LIMIT...OFFSET`.
- **Evitar N+1** — resolução de dados relacionados (source, autor, entidade) sempre feita em 1-2 queries extras por página, stitch em memória via `Map`, nunca uma query por linha.
- **SQL de leitura/agregação fica nas rotas**, não em repositories — convenção herdada de `overview/route.ts` e mantida em `feed`, `contents`, `jobs`. Repositories são para a camada de escrita/ingestão (upsert idempotente).
- **RAW sempre preservado** — `raw_payloads.payload` nunca é sobrescrito. No comportamento atual, os campos de processamento **não são marcados**: `is_processed` permanece `false` e `processing_error` permanece `NULL`; a normalização usa os itens retornados pelo provider, não relê a tabela RAW.
- **Normalização idempotente** — todo upsert em `actors`/`contents`/`interactions` é `ON CONFLICT DO UPDATE`, seguro para reprocessamento.
- **Metric snapshots change-only** — nunca grava um snapshot se o valor não mudou.
- **Nunca transformar `null` em `0`** (nem o inverso) — ausência de dado e zero real são estados distintos, sempre preservados como tal na API e na UI.
- **Top Engagement ≠ Trending** — `likes+comments`, nomenclatura explícita, nunca "trending" sem evolução temporal real.
- **Tendências nunca fabricadas com histórico insuficiente** — limiar explícito (`hasSufficientHistory`, ≥2 pontos), abaixo disso só mostra o valor atual.
- **Filtros navegáveis sincronizados na URL** quando a página tem estado de filtro relevante pra deep-link/voltar (`Feed`, `Collection Jobs`) — via `useSearchParams`/`router.replace`, sem poluir o histórico a cada tecla.

---

## 7. Dívidas e gaps conhecidos (confirmados no código)

### Comportamento atual confirmado

### Scheduler / Retry execution inexistente — **gap principal**
Não existe scheduler, cron, worker ou qualquer mecanismo que redespache jobs automaticamente. Fluxo real quando um erro é retryable:
```
erro retryable → retry_count++ → status='pending' → NADA redespacha esse job depois
```
A rota de coleta manual trata `pending` como job ativo (`status IN ('pending','dispatched','running','processing')`), então clicar "Coletar" de novo para o mesmo alvo só devolve o job preso (`202`, "already in progress") **sem nunca redespachá-lo de fato**. Na prática, todo job visto em `pending` fora do instante de criação está preso indefinidamente. **O M6 apenas tornou isso visível na UI** (badge "Awaiting retry N/max — no auto-redispatch" na lista e no detalhe) — não implementou nenhuma correção. O tooltip da lista que diz "until it is manually re-triggered" é impreciso, pois a rota bloqueia esse redispatch manual enquanto o job continuar `pending`.

Na tela de Monitored Entities, o mesmo job `pending` continua classificado como ativo, mantém o botão de coleta desabilitado e pode ser consultado a cada 3 segundos indefinidamente. O registro de `activePolls` não deduplica intervalos e não existe cleanup geral desses intervals.

### Correção de lifecycle necessária antes de automatizar redispatch
- **Failure webhook não é idempotente para retries:** o mesmo timeout pode incrementar `retry_count` novamente depois que o job volta a `pending`.
- **Não há claim atômico para dispatch:** `dispatchJob` lê `pending` e chama o provider antes de qualquer transição/lease exclusiva; múltiplos workers futuros poderiam iniciar runs duplicados.
- **Foundation de attempts ainda não está integrada:** o schema preserva o backfill legado, mas o código funcional continua consultando e sobrescrevendo apenas `collection_jobs.provider_run_id`. Webhooks atrasados e novos custos por tentativa ainda não usam a representação durável.
- **Não há recuperação de crash:** as colunas de lease/heartbeat existem, mas ainda não há claim, renovação ou regras executáveis para jobs abandonados em `dispatched` ou `processing`.
- **Semântica de falha é inconsistente:** failure do provider passa por `handleJobError`; falha global de ingestão vai direto a `failed`; falhas individuais de normalização/snapshot podem terminar como `completed` parcial sem indicação estruturada.

### Outras limitações reais confirmadas
- **`entity_source_links.actor_id` nunca é populado** por nenhum código do projeto, apesar de existir na tabela com FK e um comentário na migration dizendo que seria preenchido após a primeira coleta. Todo o M4/M5/M6 resolve monitored entity ↔ actor/job via `platform_identifier`/`target_identifier` casados com `platform_username` (case-insensitive), não via essa FK.
- **Associação por handle pode quebrar se o username mudar na plataforma** — `entity_source_links.platform_identifier` só é atualizado quando o usuário reedita a entidade; se a conta for renomeada na Instagram e uma nova coleta trouxer o novo `platform_username`, a resolução por match de string para de funcionar até o vínculo ser reeditado. Limitação pré-existente do modelo de vínculo, documentada, não corrigida.
- **Relação histórica `collection_job → monitored_entity` não é garantida** — a resolução via `target_identifier ↔ platform_identifier` reflete o estado **atual** do vínculo. Se um handle for desvinculado de uma entidade e revinculado a outra depois, jobs antigos mostrariam a entidade errada. Não há como resolver isso de forma confiável sem um snapshot histórico do vínculo (que não existe).
- **Não existe tela de login** — toda validação manual em browser nesta sessão precisou criar usuário/sessão real via Supabase Admin API (`service_role`) e injetar cookie `sb-access-token`, porque não há fluxo de sign-in construído em nenhum milestone.
- **`result_summary` não distingue "criado" de "atualizado"** — só `rawReceived/rawCreated/rawSkipped/rawFailed` (camada RAW) e `actorsProcessed/contentsProcessed/interactionsProcessed` (totais, camada normalizada). Não fabricar uma métrica de "atualizado" que não existe no pipeline real.
- **RAW processing state é inerte** — `is_processed`/`processing_error` nunca são atualizados, a fila/índice parcial de RAW não representa progresso real e `external_id = NULL` escapa da deduplicação por job.
- **Pipeline não é source-agnostic de fato** — `dispatchJob` fixa Instagram; RAW detection e normalização importam o conector Instagram; coleta manual não verifica `sources.type`. Funciona hoje porque só existe Instagram; precisará de dispatch por source antes de habilitar uma segunda.
- **`interactions.parent_interaction_id` sempre `null`** — não há dado real de threading; o Content Detail (M5) deliberadamente renderiza comentários como lista plana, não fabrica hierarquia.
- **`SUPABASE_SERVICE_ROLE_KEY`** é exigida no schema de env (`src/lib/env.ts`) mas nunca referenciada em nenhum código — não é risco (não exposta), mas é configuração morta.
- **`collection_jobs` não tem índice composto incluindo `status`/`provider`** — o índice novo do M6 (`workspace_id, created_at, id`) é suficiente no volume atual (validado com `EXPLAIN ANALYZE` contra ~23k linhas sintéticas), mas deve ser reavaliado se o volume de jobs por workspace crescer ordens de magnitude.
- **RLS default-deny agora está versionado, mas não substitui autorização da aplicação** — não existem policies; os papéis do Data API ficam bloqueados, enquanto todas as rotas ainda devem validar usuário e workspace antes de usar a conexão direta do servidor.
- **`strictNullChecks = false`** — reduz a capacidade do TypeScript de proteger a regra de domínio `null ≠ 0` e já permite contratos frontend mais estreitos que as colunas nullable retornadas pelas APIs.
- **Exceção temporária de provider no attempt** — `collection_job_attempts.provider` é nullable apenas para backfill legado. O M7-B deve impedir na aplicação attempts novos sem provider e promover a regra para constraint compatível quando assumir integralmente a criação.

### Arquitetura desejada/futura — **M7-B a M7-E ainda não implementados**

O M7 foi aprovado em cinco fases e somente o M7-A está concluído. O foundation já representa tentativa, provider run imutável, agenda, lease e eventos no schema; ainda faltam os comportamentos executáveis: M7-B integra claim atômico, dispatch por attempt, webhook replay-safe e backoff; M7-C torna processamento durável a partir de RAW, implementa processing retries/`partial`/crash recovery e resolve RAW sem `external_id`; M7-D adiciona worker/scheduler/recovery/observabilidade; M7-E expõe timeline/estados e corrige polling/UI. A decisão de dispatch ambíguo é conservadora: não redespachar automaticamente sem certeza de que o provider não criou o run. Profile vazio é falha retryable de contrato; posts/comments vazios podem concluir com sucesso. `partial` será terminal, separado e incluído no denominador das métricas.

---

## 8. Roadmap imediato

**M7-A está concluído; M7-B ainda não foi iniciado e exige aprovação explícita.** Antes de avançar, a próxima sessão deve, nessa ordem:
1. Ler este `PROJECT_HANDOFF.md` por completo.
2. Verificar se ele ainda corresponde ao código real (grep/leitura direta — não presumir).
3. Rodar `npx tsc --noEmit`, `npx next build` e `npx vitest run` e confirmar que o estado descrito na seção 5 ainda bate.
4. Rodar `git status` na branch `m7-job-lifecycle-reliability` e inspecionar alterações locais.
5. Rodar `npx tsx scripts/apply-migrations.ts` e confirmar no-op/checksums, seguido de `npx tsx scripts/verify-m7-a.ts`.
6. Só então detalhar/confirmar o M7-B, sem avançar silenciosamente para C–E.

**Próxima fase aprovada apenas como arquitetura, não como implementação:** **M7-B Lifecycle** — claim atômico, criação de attempt com provider obrigatório, dispatch por attempt, provider run imutável, idempotência de webhook em sucesso/falha, replay e webhooks atrasados, retry/backoff e testes de concorrência. Scheduler/worker permanece M7-D; não deve ser antecipado no M7-B.

---

## 9. Arquivos críticos (caminhos reais)

**Migrations**: `supabase/migrations/*.sql` (11 arquivos, listados na seção 2) — aplicadas via `npx tsx scripts/apply-migrations.ts`. Rollbacks manuais, executados em ordem reversa e nunca pelo runner automaticamente, ficam em `supabase/rollbacks/`.

**Migration tooling M7-A**: `scripts/migration-state.ts`, `scripts/apply-migrations.ts`, `scripts/register-migration.ts`, `scripts/verify-m7-a.ts`.

**Auth/autorização**: `src/lib/auth.ts` (`getUserFromRequest`, `checkWorkspaceAuthorization`, `getAuthorizedTenantData`), `src/lib/supabase-server.ts` (client Supabase só com anon key, usado só pra verificar JWT).

**Coleta/pipeline**: `src/collectors/types.ts` (interface `CollectorProvider`), `src/collectors/apify/client.ts` (`ApifyCollector`), `src/lib/orchestrator.ts` (singleton `getOrchestratorInstance`), `src/services/job-orchestrator.service.ts` (`dispatchJob`, `processWebhook`, `handleJobError`), `src/services/raw-ingestion.service.ts`, `src/services/normalized-ingestion.service.ts`.

**Repositories**: `src/repositories/{actor,content,interaction,collection-job,metric-snapshot,raw-payload}.repository.ts`.

**Normalizadores/schemas (Instagram)**: `src/connectors/instagram/{normalizer,schemas}.ts`, `src/lib/normalization.ts` (`normalizeInstagramHandle`).

**Domínio**: `src/domain/types.ts` (`NormalizedActor/Content/Interaction`) e `src/domain/job-lifecycle.ts` (estados e semântica `maximumAttempts = max_retries + 1`).

**API routes** (todas sob `src/app/api/workspaces/[workspaceId]/` salvo indicado):
- `route.ts` — lista workspaces/orgs do usuário
- `overview/route.ts`
- `monitored-entities/route.ts`, `monitored-entities/[entityId]/route.ts`, `monitored-entities/[entityId]/collect/route.ts`
- `feed/route.ts`, `feed/filters/route.ts`
- `contents/[contentId]/route.ts`, `contents/[contentId]/interactions/route.ts`
- `jobs/route.ts`, `jobs/filters/route.ts`, `jobs/[jobId]/route.ts`
- `src/app/api/webhooks/apify/route.ts` (fora do prefixo de workspace, é o callback da Apify)

**Páginas principais**: `src/app/layout.tsx`, `layout-shell.tsx`, `src/context/workspace-context.tsx`, `src/app/overview/page.tsx`, `src/app/monitored-entities/page.tsx`, `src/app/feed/page.tsx` + `feed/[contentId]/page.tsx`, `src/app/collection-jobs/page.tsx` + `collection-jobs/[jobId]/page.tsx`, `src/app/globals.css` (design system único, CSS puro sem framework).

**Testes**: `src/__tests__/*.test.ts` (17 arquivos, estado descrito na seção 5), incluindo `migration-checksum.test.ts` e `job-lifecycle-foundation.test.ts`.

---

## 10. Regras para a próxima sessão

- **O código é a fonte primária da verdade** — nunca presumir que este documento, ou qualquer plano anterior, reflete o estado atual sem confirmar diretamente no código.
- **Verificar antes de refatorar** — ler a implementação real antes de assumir que algo funciona de um jeito específico.
- **Não duplicar infraestrutura** — repositories, padrões de auth, cursor/keyset, resolução sem N+1 e design system (`globals.css`) já existem; reaproveitar, não reinventar.
- **Não implementar milestones automaticamente** — cada milestone desta sessão foi planejado, apresentado e aprovado explicitamente antes de qualquer código ser escrito.
- **Sempre planejar primeiro alterações arquiteturais** — usar modo de planejamento, investigar o código real, questionar decisões relevantes com o usuário antes de escolher silenciosamente entre alternativas.
- **Manter compatibilidade com os testes existentes** — 127 testes passando é a linha de base pós-M7-A; qualquer mudança que quebre um teste existente precisa ser justificada, não silenciada.
- **Adicionar cobertura antes de confiar no retry automático** — failure webhook duplicado/concorrente, claim de múltiplos workers, webhooks atrasados, crash recovery, falha parcial de normalização e cleanup de polling são cenários atualmente sem teste.
- **Validar migrations/índices com dados reais ou sintéticos relevantes** — `EXPLAIN ANALYZE` contra volume realista antes de considerar um índice novo pronto, não só análise teórica (lição concreta do M4: `ANY(array)` derrubou o uso de índice de forma que só apareceu com dados sintéticos em volume, nunca seria pego só por leitura de código).
- **Não confundir foundation com lifecycle executável** — o M7-A criou representação e invariants de schema; os mecanismos B–E descritos na seção 7 só podem ser implementados em suas fases separadas após aprovação explícita.
