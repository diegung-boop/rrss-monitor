# PROJECT_HANDOFF.md

> Documento gerado a partir do código real e de validações efetivamente executadas, corrigido após auditoria preparatória pós-M6 e atualizado até o Product Validation Fix de autenticação em 2026-08-21. `main` já contém o merge aprovado do M7; a correção de autenticação está isolada na branch `fix/product-validation-auth`. Não existem `task.md` ou `implementation_plan.md`. Se algo aqui divergir do código, **o código vence**.
>
> **Regra de leitura:** as seções marcadas como **comportamento atual confirmado** descrevem exclusivamente o que já existe. Seções marcadas como **arquitetura desejada/futura** são propostas ainda não implementadas e não autorizam o início automático de um milestone.

---

## 1. Visão do produto

Estamos construindo uma plataforma **source-agnostic de Social & Media Intelligence** — não um "monitor de Instagram". O objetivo é consolidar conteúdos e interações de múltiplas fontes públicas sob um modelo de dados único. **Instagram é apenas a primeira source.** Facebook, X/Twitter, TikTok, YouTube, portais de notícias, RSS e blogs são fontes futuras potenciais — o schema e a arquitetura de ingestão foram desenhados para acomodá-las sem reescrita estrutural (com uma ressalva real documentada na seção 7).

**Stack atual:**
- Next.js (App Router, Turbopack) + React + TypeScript
- Supabase (Postgres) via `pg` direto (`DATABASE_URL`) — não via Supabase client para dados; Auth usa `@supabase/supabase-js` + `@supabase/ssr`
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
12. `20260822140000_job_lifecycle_enforcement.sql` (M7-B)
13. `20260822150000_durable_raw_processing.sql` (M7-C)

Aplicadas via `npx tsx scripts/apply-migrations.ts` (runner próprio, tabela `_migrations` de controle — não é o Supabase CLI).

**Estado remoto confirmado após o M7-E:** M7-D e M7-E não exigem alteração de schema; permanecem 13 migrations registradas em `_migrations`, todas com checksum SHA-256 correspondente aos bytes dos arquivos locais. As 15 tabelas `public` esperadas estão com RLS habilitado e sem policies. A migration `20260822130000_rls_default_deny.sql` reproduz explicitamente essa postura default-deny para os papéis do Data API. O app continua acessando dados server-side por `DATABASE_URL`; RLS não é `FORCE` para não bloquear o papel direto do banco.

**Runner atual confirmado:** `scripts/apply-migrations.ts` calcula SHA-256 dos bytes exatos de cada arquivo, serializa runners concorrentes com advisory lock de sessão, falha quando uma migration aplicada não existe localmente ou quando o checksum diverge, e grava SQL + registro do checksum na mesma transação. O upgrade legado é determinístico: cria/detecta `_migrations`, adiciona `checksum` nullable, preenche somente hashes nulos por trust-on-first-use e só então aplica `NOT NULL`, tudo numa transação; falha no bootstrap faz rollback integral e uma nova execução é segura. `scripts/register-migration.ts` usa o mesmo lock/bootstrap e recusa arquivos inexistentes ou hashes divergentes.

### Tabelas e relações

- **`organizations`** (`id, name, slug`) — tenant raiz.
- **`organization_memberships`** (`id, organization_id, user_id, role`) — liga logicamente `auth.users` (Supabase Auth) a uma organização. `user_id` é UUID sem FK formal para `auth.users`; `UNIQUE(organization_id, user_id)`. É a base de toda autorização por workspace.
- **`workspaces`** (`id, organization_id, name, slug`) — `UNIQUE(organization_id, slug)`.
- **`sources`** (`id, workspace_id, type, name, config, is_active`) — `UNIQUE(workspace_id, type)`. Hoje só `type='instagram'` é produzido pelo app, mas o campo é texto livre (sem CHECK) — testes já usam tipos arbitrários como `mock_overview` sem problema.
- **`monitored_entities`** (`id, workspace_id, entity_type, name, description, metadata, is_active`) — a entidade do mundo real (ex.: "NASA").
- **`entity_source_links`** (`id, monitored_entity_id, source_id, platform_identifier, actor_id, collection_config, is_active`) — `UNIQUE(source_id, platform_identifier)`. Representa a presença de uma entidade numa source (ex.: "NASA no Instagram = @nasa"). **`actor_id` nunca é populado por nenhum código do projeto** (ver seção 7).
- **`actors`** (`id, source_id, external_id, platform_username, display_name, bio, avatar_url, profile_url, is_verified, current_followers, current_following, current_posts_count, platform_data`) — `UNIQUE(source_id, external_id)`. O perfil normalizado, resolvido por ID interno estável da plataforma.
- **`contents`** (`id, source_id, actor_id, external_id, content_type, url, body, hashtags[], mentions[], media_type, media_urls[], current_likes, current_comments_count, current_views, current_shares, platform_data, published_at, first_collected_at, last_collected_at`) — `UNIQUE(source_id, external_id)`. **Não tem `workspace_id`** — todo escopo por workspace passa por `source_id → sources.workspace_id`.
- **`interactions`** (`id, source_id, content_id, actor_id (nullable), external_id, interaction_type, body, author_external_id, author_username, parent_interaction_id, current_likes, platform_data, published_at, first_collected_at, last_collected_at`) — `UNIQUE(source_id, external_id)`. `parent_interaction_id` existe no schema mas **é sempre `null` na prática** (o normalizador do Instagram nunca resolve threading).
- **`collection_jobs`** (`id, workspace_id, source_id, job_type, status, target_identifier, input_params, provider, provider_run_id, result_summary, retry_count, max_retries, error_message, scheduled_at, started_at, completed_at, next_attempt_at, last_transition_at, terminal_reason_code, created_at`) — **sem `updated_at`**. CHECK permite `pending|dispatching|dispatched|running|processing|completed|failed|partial`; todos são representados pelo lifecycle e `running` é atualizado pela reconciliação automática do M7-D. `max_retries` significa retries adicionais: `3` permite 1 tentativa inicial + até 3 retries. Contadores negativos ou `retry_count > max_retries` são rejeitados.
- **`collection_job_attempts`** — histórico por tentativa com número one-based, estado, identidade de provider/run, timestamps por estágio, lease/heartbeat, erro, retryability, resumo e metadata. `(collection_job_id, attempt_number)` e `(provider, provider_run_id)` são únicos; só uma tentativa ativa é permitida por job. `provider_run_id` pode passar de `NULL` a um valor uma vez e depois é imutável. A constraint M7-B exige provider em todo attempt novo; somente linhas com `metadata.legacyBackfill=true` podem manter provider nulo.
- **`collection_job_events`** — stream de auditoria por job/attempt com `event_key` idempotente opcional. É **append-only por contrato da camada de aplicação**: não há trigger bloqueando UPDATE/DELETE para preservar cascades; o repository atual expõe apenas INSERT e leitura, nunca update genérico.
- **`raw_payloads`** (`id, collection_job_id, collection_job_attempt_id, source_id, external_id, dedupe_key, content_type, payload jsonb, is_processed, processing_error, processed_at, processing_attempts, collected_at`) — `UNIQUE(collection_job_attempt_id, dedupe_key)` e FK composta garantem que RAW e attempt pertencem ao mesmo job. `dedupe_key` usa `external:<external_id>` quando disponível e SHA-256 de JSON canônico quando o provider não fornece ID, portanto `NULL` não escapa mais da idempotência. Retries de provider diferentes preservam observações distintas por attempt. `payload` nunca é atualizado; somente os campos de progresso são mutáveis.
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
3. **Idempotência/concorrência**: `pg_advisory_xact_lock(hashtext(workspace-source), hashtext(target))` dentro de transação, `SELECT` de job ativo (incluindo `dispatching`) + `INSERT` atômico — garante um job lógico ativo.
4. `dispatchJob` faz claim transacional do `pending`, cria exatamente um attempt `dispatching` com provider, lease e fencing token e faz dual-write do job; só então chama o provider fora da transação. Chamadas concorrentes criam um único attempt/run. Após a Apify aceitar (`waitSecs: 0`), finaliza o attempt/job como `dispatched` sob fencing e responde `202`.

**`ApifyCollector.startRun`** (`src/collectors/apify/client.ts`) configura o ad-hoc webhook com `idempotencyKey: attempt.id`, não mais job ID. Erros usam `ProviderError` tipado com `retryable` e `dispatchOutcome=not_created|created|unknown`. Erro genérico após iniciar a chamada é sempre outcome desconhecido; por política conservadora, não agenda redispatch automático.

**Webhook** (`src/app/api/webhooks/apify/route.ts`): valida secret (comparação constant-time), extrai `eventData.actorRunId`/`resource.status`, delega 100% para `JobOrchestratorService.processWebhook` — sem duplicar lógica.

**`processWebhook`** (`src/services/job-orchestrator.service.ts` + `JobLifecycleService`):
- Resolve attempt por `(provider, provider_run_id)` e usa a ordem global de locks job → attempt, igual à ordem das FKs de RAW. Um teste concorrente expôs e a implementação eliminou o deadlock que existiria com a ordem inversa.
- Success/failure duplicado ou concorrente é replay-safe: só uma entrega transiciona; as demais geram evento deduplicado e retornam `processed:false`.
- Webhook tardio/conflitante de attempt terminal nunca altera o job/attempt atual; fica auditado como `webhook.late`/`webhook.conflict`.
- Falha do provider e decisão de retry acontecem na mesma transação. `TIMED-OUT` e mensagens transientes podem agendar `pending` com backoff exponencial + jitter determinístico, respeitando `max_retries` adicional.
- Sucesso transiciona para `processing`, adquire lease/fencing próprio e executa o pipeline durável. Falhas globais em results/RAW e falhas retryable por item mantêm a mesma attempt em `processing`, incrementam `processing_retry_count`, persistem `next_action_at` com backoff e liberam a lease. O limite padrão também significa retries adicionais: passe inicial + até 3 replays de processamento.

**Fluxo RAW/normalização real após M7-C:**
- `RawIngestionService` persiste cada `results.item` vinculado à attempt, com `dedupe_key` determinístico. Crash depois do INSERT e antes de salvar o resumo é seguro: novo fetch encontra o mesmo RAW e não duplica.
- A normalização relê exclusivamente `raw_payloads` por attempt, em ordem profile → post → comment. O array transitório do provider não alimenta mais o normalizador.
- Cada início incrementa `processing_attempts`; sucesso integral marca `is_processed=true`, limpa o erro e grava `processed_at`. Falha persiste erro estruturado, deixa `is_processed=false` e pode ser reexecutada após expiração/backoff.
- Erros por item não são engolidos. Falha determinística termina `partial` se outro RAW concluiu ou `failed` se nenhum concluiu. Falhas retryable são reprocessadas na mesma attempt e, ao esgotar o budget, aplicam a mesma política terminal.
- `MetricSnapshotRepository.recordChange({status:'failed'})` agora é inspecionado e tratado como falha retryable do RAW; se esgotado junto com itens bem-sucedidos, o job termina `partial`, nunca `completed`.
- Resultado vazio em `job_type='profile'` é falha retryable de contrato e agenda nova attempt dentro do budget lógico. `posts`/`comments` vazios podem terminar `completed`.

**Estados usados após M7-D**: job `pending|dispatching|dispatched|running|processing|completed|partial|failed`; attempt `dispatching|dispatched|running|processing|succeeded|partial|failed`. `running` é observado por polling server-side do provider quando o webhook ainda não finalizou o run.

**`result_summary` schemaVersion 2** é gravado em `completed|partial` e em falhas terminais de itens. Preserva as chaves legadas `{rawReceived, rawCreated, rawSkipped, rawFailed, actorsProcessed, contentsProcessed, interactionsProcessed}` e acrescenta `{schemaVersion, rawProcessed, rawProcessingFailed, processingRetries, snapshotsProcessed, errors[]}`. **Ainda não existe contagem de "atualizados"** separada de "criados".

**Retries após M7-D:** `max_retries` conta retries adicionais (`3` = até 4 attempts). Falha segura para redispatch cria attempt terminal, incrementa o retry adicional uma única vez e persiste `next_attempt_at`; backoff parte de 30s, dobra e limita em 30 minutos, com jitter determinístico ±20%. Replays de results/RAW/normalização usam a mesma attempt e budget separado de até 3 retries adicionais em `processing_retry_count`. O worker agora descobre e executa automaticamente `pending`/`processing` elegíveis.

**Automação real após M7-D** (`CollectionJobWorkerService` + `CollectionJobWorkerRepository`):
- Cada invocação é limitada por batch e tempo, usa filas Postgres com `FOR UPDATE ... SKIP LOCKED` e fencing nas transições externas. Workers e disparos manuais concorrentes convergem para um único attempt/run.
- `dispatching` com lease expirada é retomado na mesma attempt somente quando o marcador durável mostra que a chamada ao provider ainda não começou. Se a chamada começou e o worker caiu antes de persistir o run ID, o attempt termina `dispatch_ambiguous`; não há redispatch automático arriscado.
- `dispatched|running` elegíveis são reconciliados por `CollectorProvider.getStatus`. Status ativo renova `next_action_at`; status terminal passa pelo mesmo lifecycle idempotente do webhook. Falhas de reconciliação têm contador, backoff e limite próprios persistidos em metadata.
- `processing` sem lease ou com lease expirada é reivindicado novamente e retoma results/RAW/normalização duráveis. O momento de entrada em processing fica indexável em `next_action_at`, inclusive se a requisição do webhook cair antes de adquirir a lease.
- `GET /api/internal/collection-worker` exige `Authorization: Bearer <CRON_SECRET>` validado em constant-time. Retorna métricas estruturadas da execução e backlog; lifecycle/events e logs estruturados registram claims, recoveries, status do provider e falhas.
- `vercel.json` agenda a rota a cada minuto. Esse agendamento requer um plano Vercel que aceite frequência por minuto; como fallback, Supabase Cron pode chamar exatamente o mesmo endpoint e Bearer secret. Somente um scheduler deve permanecer ativo por ambiente.

**Attempts/provider runs após M7-B:** todo dispatch novo cria attempt one-based com provider obrigatório. O run ID é gravado uma vez no attempt; campos legados de `collection_jobs` recebem dual-write para compatibilidade das APIs/UI. Replays e webhooks antigos resolvem o attempt histórico, nunca o `provider_run_id` sobrescrito do job. Eventos usam repository append-only (INSERT/leitura somente).

**Acoplamento atual a Instagram:** apesar das interfaces e tabelas genéricas, `dispatchJob` envia sempre `sourceType: 'instagram'`; RAW detection importa `detectApifyItemType` do conector Instagram; a normalização importa diretamente `normalizeInstagramProfile/Post/Comment`; e a coleta manual trata o primeiro link ativo como Instagram sem consultar `sources.type`. Esse é comportamento atual, não apenas uma ressalva futura.

**Metric snapshots change-only** (`MetricSnapshotRepository.recordChange`): `pg_advisory_xact_lock` + compara com o snapshot mais recente da entidade/métrica; só insere se for a primeira observação ou o valor mudou.

**Tratamento de null**: `current_views` é `null` para posts sem vídeo (não `0`); `current_shares` é sempre `null` para Instagram (não exposto pela Apify); `current_likes`/`current_comments_count` são `0` reais quando a Apify não reporta (nunca `null`) — o pipeline nunca transforma ausência de dado em zero fabricado, nem zero real em ausência.

---

## 4. Milestones concluídos

### Pipeline Core — Milestones 1–8
`organizations` → `metric_snapshots` (schema completo), `CollectorProvider`/`ApifyCollector`, schemas Zod (`src/connectors/instagram/schemas.ts`), RAW ingestion idempotente para `external_id` não nulo, upsert normalizado idempotente, resolução de actor/content/interaction, metric snapshots change-only, advisory locks, orquestração de job, retries classificados (retryable vs fatal), webhook idempotente no caminho de sucesso (lógica **e** rota HTTP — a rota foi um gap fechado no M3), logs estruturados via `src/lib/logger.ts` (console/runtime, não persistente). As limitações de failure/retry, RAW e processamento parcial estão documentadas nas seções 3 e 7. **Divergência conhecida**: "correlation IDs" citados em handoffs anteriores não existem como conceito — usa-se `jobId` como contexto de log.

### Product M1 — Application Shell
Layout/sidebar/header (`src/app/layout-shell.tsx`), `WorkspaceProvider` (`src/context/workspace-context.tsx`), Supabase Auth verificado no backend (`getUserFromRequest`), `checkWorkspaceAuthorization(userId, workspaceId)` (`src/lib/auth.ts`) usado em toda rota. A experiência de login/logout e persistência de sessão, ausente no M1, foi adicionada posteriormente pelo Product Validation Fix descrito abaixo.

### Product M2 — Overview (`src/app/api/workspaces/[workspaceId]/overview/route.ts`)
Entidades/sources ativas, conteúdo 24h vs janela anterior, jobs recentes, crescimento de seguidores 7d, `topEngagementContent`. Decisões explícitas:
- **Top Engagement ≠ Trending**: `likes + comments_count`, nomeado `topEngagementContent`, nunca `trendingContent`. Trending real (evolução temporal) é escopo futuro.
- **Job Success Rate**: denominador `completed`+`partial`+`failed`, numerador somente `completed` (calculado client-side em `overview/page.tsx`, sobre os últimos 10 jobs retornados). `partial` é exibido separadamente de `failed` e nunca conta como sucesso integral.
- **Follower growth 7d**: baseline = último snapshot **em ou antes de** `NOW() - INTERVAL '7 days'` (`DISTINCT ON (entity_id) ... WHERE captured_at <= NOW() - INTERVAL '7 days' ORDER BY captured_at DESC`), não o primeiro snapshot dentro da janela.

### Product M3 — Monitored Entities
CRUD completo (`src/app/api/workspaces/[workspaceId]/monitored-entities/`), normalização de handle Instagram (`src/lib/normalization.ts::normalizeInstagramHandle`, aceita `nasa`/`@nasa`/URL completa), coleta manual com dedup por advisory lock + dispatch aguardado-mas-rápido (ambos validados com teste de concorrência real), rota de webhook Apify (gap fechado nesta sessão).

**Polling após M7-E:** `pending|dispatching|dispatched|running|processing` são tratados como ativos por um único controlador por workspace. O controlador usa `setTimeout` somente depois de a rodada anterior terminar, nunca sobrepõe requests, aborta e remove listeners/timers em unmount ou troca de workspace, pausa com a página oculta e limita o polling a 100 ciclos em foreground (aproximadamente 5 minutos no intervalo padrão de 3 segundos). O usuário pode retomar explicitamente; a execução server-side continua independente da UI.

### Product M4 — Unified Feed (`src/app/(app)/feed/page.tsx` + `.../feed/route.ts`)
Paginação cursor/keyset (`(chave, id) < (cursor.v, cursor.id)`), busca full-text via `to_tsvector('portuguese', body) @@ plainto_tsquery(...)` (índice GIN já existente, sem extensão nova), filtros (source/monitored entity/actor/tipo/período/busca), 3 ordenações (`recent`/`oldest`/`engagement`). **Achado crítico validado com `EXPLAIN ANALYZE` real**: `source_id = ANY($array)` — mesmo com 1 elemento — faz o Postgres descartar o índice composto e cair num Sort completo; a correção é despachar `source_id = $1` (escalar) quando há exatamente 1 source, caindo pra `ANY()` só com múltiplas. Resolução de monitored entity → actors via `LOWER(actors.platform_username) = entity_source_links.platform_identifier` (não via `actor_id`, que nunca é populado). Filtros só passaram a sincronizar com a URL no M5 (retrofit).

### Product M5 — Content Detail (`src/app/(app)/feed/[contentId]/page.tsx`)
Rota dedicada (não modal) + retrofit do Feed pra sincronizar filtros na URL via `router.replace`. Galeria de mídia completa (não só a 1ª), histórico de métricas via `MetricSnapshotRepository.findByEntity` reaproveitado, `hasSufficientHistory` (`points.length >= 2`) evita fabricar tendência com 0-1 pontos. Comentários paginados (`recent`/`top`, cursor/keyset), autor com fallback (`author_username`/`author_external_id` quando `actor_id` é nulo). Deep link funciona sem passar pelo Feed. `EXPLAIN ANALYZE` confirmou que `content_id` escalar (nunca `ANY()` aqui) usa os índices perfeitamente.

### Product M6 — Collection Jobs (`src/app/(app)/collection-jobs/` + `.../jobs/`)
Lista paginada (cursor/keyset por `created_at`, `workspace_id` sempre escalar — mais simples que o Feed, sem o dance de resolução de sources), filtros (status/source/provider/target/período), detalhe do job com `result_summary` estruturado, duração/elapsed calculados só com timestamps suficientes, `provider_run_id` como informação técnica secundária, `retry_count`/`max_retries` visíveis, resolução de monitored entity via `target_identifier ↔ entity_source_links.platform_identifier` (documentada como reflexo do estado **atual** do vínculo, não garantia histórica). O indicador provisório de ausência de redispatch que existia no M6 foi removido no M7-E.

### M7-A — Job Lifecycle Foundation
Foundation concluído sem alterar dispatch, webhook, processamento ou UI: migration tracking com checksum/lock/bootstrap legado; expansão de `collection_jobs`; tabelas `collection_job_attempts` e `collection_job_events`; backfill legado auditável; constraints, índices e triggers; RLS default-deny formalizado; tipos centrais em `src/domain/job-lifecycle.ts`; verificador read-only `scripts/verify-m7-a.ts`; e rollbacks manuais em `supabase/rollbacks/`.

O backfill do banco remoto preservou os 2 `provider_run_id` existentes em 2 attempts e criou 2 eventos `attempt.legacy_backfilled`; ambos os históricos estão marcados como incompletos. Os 4 RAW existentes ficaram deliberadamente inalterados. `provider` nullable e ausência de trigger append-only nos eventos são decisões explícitas de compatibilidade do M7-A, com invariants da aplicação documentados para o M7-B. O índice único de job lógico ativo exigiu apenas separar dois alvos simultaneamente ativos numa fixture antiga de `collection-jobs.test.ts`.

### M7-B — Job Lifecycle
Lifecycle por attempt implementado em `JobLifecycleService`, `CollectionJobAttemptRepository` e `CollectionJobEventRepository`: claim transacional, lease/fencing, provider obrigatório, dispatch por attempt, provider errors tipados, dual-write legado, backoff persistido e webhook replay-safe para sucesso/falha/concorrência/atraso/conflito. Dispatch ambíguo sem run ID termina em `failed` com `terminal_reason_code=dispatch_ambiguous`; dispatch conhecido como criado com run ID é preservado como `dispatched`. Nenhum scheduler, RAW durável ou mudança de UI foi incluído.

### M7-C — Durable Processing
RAW por attempt e dedupe para `external_id=NULL` implementados pela migration `20260822150000_durable_raw_processing.sql`, com backfill conservador e rollback que aborta em vez de apagar observações incompatíveis com o schema antigo. `DurableProcessingService` relê RAW persistido, serializa execução com lease/fencing, persiste progresso/erros por item, reprocessa com segurança após crash e finaliza `completed|partial|failed`. Falhas de snapshot participam da decisão; profile vazio agenda nova attempt, enquanto posts/comments vazios concluem. `result_summary` v2 preserva as chaves antigas. Nenhum scheduler ou UI foi incluído.

### M7-D — Automation
Worker Postgres-backed concluído com queues concorrentes `SKIP LOCKED`, recuperação de lease expirada em `dispatching|processing`, execução de retries `pending`, reconciliação de `dispatched|running` com o provider, quarentena conservadora de dispatch ambíguo, endpoint interno protegido por `CRON_SECRET`, métricas/backlog e eventos operacionais. Vercel Cron por minuto está configurado em `vercel.json`; Supabase Cron é fallback arquitetural chamando a mesma rota. O M7-D não alterou schema nem UI e removeu os antigos finalizadores de processing sem fencing que não tinham callers.

### M7-E — Product/UI
As APIs de leitura de jobs agora projetam attempt atual, contagem e histórico de attempts, retry budget com a semântica `max_retries = retries adicionais`, `next_attempt_at`, estágio de processamento, provider run por attempt e events cronológicos, sempre depois da autorização do workspace. A lista e o detalhe mostram `completed|partial|failed` separadamente, timeline auditável e `result_summary` v2 sem abandonar as chaves legadas. A Overview inclui `partial` no denominador da taxa de sucesso e o exibe separadamente. O aviso antigo de ausência de redispatch foi removido. O polling de Monitored Entities usa um único loop não sobreposto, cleanup/abort, pausa por visibilidade e limite em foreground.

### Product Validation Fix — Authentication UX
Login por email/senha e logout usam Supabase Auth por Server Actions e `@supabase/ssr`, sem client privilegiado nem service-role no browser. A sessão fica em cookies HttpOnly/SameSite=Lax (`Secure` em produção); `src/proxy.ts` revalida páginas com `getUser()`, atualiza cookies request/response e preserva headers privados de cache. Para `/api/workspaces`, o Proxy apenas inicializa/atualiza a sessão e nunca redireciona; a API revalida a identidade com `getUser()` e a autorização por workspace. O Proxy redireciona sessão ausente/inválida para `/login`, redireciona usuário autenticado em `/login` para `/overview`; Bearer e cookies legados permanecem compatíveis.

Route Groups separam `src/app/(auth)/login` de `src/app/(app)`: somente `(app)/layout.tsx` monta `WorkspaceProvider + LayoutShell`; os grupos não alteram URLs. O `WorkspaceContext` distingue `loading|unauthenticated|authenticated_without_workspace|load_error|ready`, aborta requests obsoletos, expõe retry e redireciona 401 ao login. O shell exibe identidade real, logout e estados explícitos de erro/ausência de membership.

**Provisionamento atual confirmado:** login não cria tenant nem membership. Acesso exige `auth.users.id → organization_memberships.user_id → organizations → workspaces`. O banco remoto terminou a validação com 1 organização, 1 workspace, **0 usuários Auth e 0 memberships**. Não existe signup/onboarding na UI; um usuário real deve ser provisionado administrativamente e receber membership explícita antes do uso permanente.

---

## 5. Testes (estado real, verificado nesta sessão)

- **27 arquivos** de teste em `src/__tests__/`.
- **176 testes**, todos passando após o Product Validation Fix de autenticação.
- `npx tsc --noEmit` — limpo.
- `npx next build` — limpo (Turbopack), todas as rotas compilam (ver seção 9 para lista completa).
- Ambiente de teste é **Node puro** (sem `jsdom`/`@testing-library`) — toda a suíte testa rotas de API diretamente (`GET`/`POST` importadas e chamadas com `Request` real, contra banco Postgres real com seed/cleanup por teste). **Comportamento de frontend (sincronização de URL, cliques, navegação) não é coberto por teste automatizado** — só por validação manual em browser real (ver padrão na seção 10).

**Revalidação pós-auditoria em 2026-08-20:** `npx tsc --noEmit` limpo; `npx vitest run` com acesso ao Supabase remoto = **15/15 arquivos e 110/110 testes passando**. A primeira tentativa dentro de sandbox sem acesso de rede falhou por DNS (`ENOTFOUND`), não por regressão do código.

**Validação M7-A em 2026-08-20:** baseline anterior confirmado em **15/15 arquivos e 110/110 testes**; testes específicos de checksum/foundation em **2 arquivos e 17/17 testes**; suíte final em **17/17 arquivos e 127/127 testes**. O bootstrap cobre banco legado sem coluna, coluna nullable parcial, instalação limpa, segunda execução no-op, falha + repetição segura, mismatch, concorrência e bytes exatos. `scripts/verify-m7-a.ts` confirmou 11 checksums, 2/2 attempts/eventos de backfill, zero attempts inválidos e RLS default-deny nas 15 tabelas.

**Validação M7-B em 2026-08-20:** testes específicos cobrem claim/dispatch concorrente, retry budget/backoff, failure webhook concorrente, late/conflicting webhook, fencing expirado, webhook success duplicado/concorrente e idempotency key por attempt. Suíte completa: **18/18 arquivos e 134/134 testes**.

**Validação M7-C em 2026-08-20:** testes específicos cobrem dedupe canônico sem external ID, RAW por attempt, crash depois do commit RAW, replay sem duplicação, retry de normalização na mesma attempt, progresso durável, `partial` por erro determinístico e por snapshot, profile vazio retryable, posts vazios válidos e webhook concorrente sem deadlock. Suíte completa: **19/19 arquivos e 140/140 testes**; `tsc`, `next build`, checksum/no-op das 13 migrations e verificador M7-A também passaram.

**Validação M7-D em 2026-08-21:** testes específicos integrados M7-B/C/D em **5 arquivos e 26/26 testes**; suíte completa em **21/21 arquivos e 149/149 testes**. A cobertura nova prova workers concorrentes, scheduler + coleta manual concorrentes, retomada da mesma attempt após crash pré-provider, quarentena após crash pós-aceite, reconciliação `dispatched → running → completed`, stale processing lease, escopo cross-tenant e autenticação/erro do endpoint interno. `npx tsc --noEmit` e `npx next build` passaram. Os planos ao vivo de `EXPLAIN ANALYZE` foram sub-millisecond no banco remoto atual (2 jobs/2 attempts); o planner escolheu sequential scan pelo volume mínimo, e os três índices parciais de fila (`pending_eligible`, `expired_lease`, `next_action`) foram confirmados no catálogo.

**Validação M7-E em 2026-08-21:** testes específicos de jobs, Overview, monitored entities, coleta manual, labels/métricas e polling em **6 arquivos e 40/40 testes**; suíte completa em **23/23 arquivos e 158/158 testes**. O controlador de polling tem cobertura para request lento sem overlap, cleanup com abort, pausa/retomada por visibilidade, limite em foreground e remoção de terminais incluindo `partial`. `npx tsc --noEmit`, `npx next build` e `git diff --check` passaram. A validação em Chrome real, com usuário/sessão Supabase e fixture temporários, confirmou visualmente lista, detalhe/timeline e Monitored Entities; o cleanup foi verificado com zero organizações e zero usuários de validação remanescentes.

**Validação do Authentication UX em 2026-08-21:** baseline anterior confirmado em **23/23 arquivos e 158/158 testes**. Testes específicos de token/cookie SSR, actions de login/logout, redirects/refresh/rejeição server-side do Proxy, bootstrap da API e estados do WorkspaceContext passaram em **5 arquivos e 23/23 testes**; suíte completa em **27/27 arquivos e 176/176 testes**. `npx tsc --noEmit` e `npx next build` passaram. Chrome real confirmou `sem sessão → /login → login por senha → /overview/workspace → reload com sessão → /login autenticado redireciona /overview → logout → /login`, e `/api/workspaces` voltou a 401 após logout. O usuário e a membership temporários foram removidos; contagens finais remotas: 0/0.

**Lacunas de cobertura confirmadas:** todos os cenários de lifecycle/replay/recovery solicitados até o M7-D têm teste automatizado de integração. A lógica pura do polling M7-E é testada, mas o projeto continua sem `jsdom`/testing-library, portanto composição visual, cliques e navegação são validados em browser real, não por teste DOM automatizado. `strictNullChecks` está explicitamente `false` em `tsconfig.json`, apesar de `null` versus `0` ser uma distinção importante do domínio.

---

## 6. Decisões arquiteturais importantes (estabelecidas e a manter)

- **Source-agnostic é objetivo arquitetural, não estado completo do pipeline** — schema, domínio e nomenclatura são majoritariamente genéricos; execução atual continua acoplada a Instagram em `dispatchJob`, RAW detection, normalização e coleta manual. Uma segunda source não deve ser habilitada até existir dispatch explícito por `sources.type` em todas essas camadas.
- **Nenhuma `service_role` no browser** — todas as queries de dados passam por `pg` direto (`DATABASE_URL`) via `src/lib/db.ts`, nunca por um client Supabase privilegiado.
- **Authorization server-side por workspace** — `getUserFromRequest` → `checkWorkspaceAuthorization` em toda rota, sempre antes de qualquer query.
- **Cursor/keyset em datasets com potencial de grande volume** (`contents`, `interactions`, `collection_jobs`) — nunca offset/`LIMIT...OFFSET`.
- **Evitar N+1** — resolução de dados relacionados (source, autor, entidade) sempre feita em 1-2 queries extras por página, stitch em memória via `Map`, nunca uma query por linha.
- **SQL de leitura/agregação fica nas rotas**, não em repositories — convenção herdada de `overview/route.ts` e mantida em `feed`, `contents`, `jobs`. Repositories são para a camada de escrita/ingestão (upsert idempotente).
- **RAW sempre preservado** — `raw_payloads.payload` nunca é sobrescrito. Somente identidade/progresso (`attempt`, `dedupe_key`, `is_processed`, erro, timestamp e contador) são mantidos ao redor do payload. A normalização relê RAW persistido e upserts idempotentes tornam replay seguro.
- **Normalização idempotente** — todo upsert em `actors`/`contents`/`interactions` é `ON CONFLICT DO UPDATE`, seguro para reprocessamento.
- **Metric snapshots change-only** — nunca grava um snapshot se o valor não mudou.
- **Nunca transformar `null` em `0`** (nem o inverso) — ausência de dado e zero real são estados distintos, sempre preservados como tal na API e na UI.
- **Top Engagement ≠ Trending** — `likes+comments`, nomenclatura explícita, nunca "trending" sem evolução temporal real.
- **Tendências nunca fabricadas com histórico insuficiente** — limiar explícito (`hasSufficientHistory`, ≥2 pontos), abaixo disso só mostra o valor atual.
- **Filtros navegáveis sincronizados na URL** quando a página tem estado de filtro relevante pra deep-link/voltar (`Feed`, `Collection Jobs`) — via `useSearchParams`/`router.replace`, sem poluir o histórico a cada tecla.

---

## 7. Dívidas e gaps conhecidos (confirmados no código)

### Comportamento atual confirmado

### Scheduler / Retry execution — **implementado no M7-D**
O fluxo automático atual é:
```
erro retryable seguro → attempt failed → retry_count++ → next_attempt_at → status='pending'
→ cron → claim SKIP LOCKED → novo attempt → dispatch
```
O worker executa retries sem depender de novo clique. A rota de coleta manual continua tratando o mesmo target ativo como idempotente, e a corrida entre ela e o scheduler cria somente um attempt/run. A UI M7-E mostra o próximo retry, o budget e o histórico por attempt; o texto antigo dizendo que não existia redispatch foi removido.

Na tela de Monitored Entities, jobs ativos são consultados pelo controlador único e limitado descrito na seção 4. O polling é apenas apresentação: scheduler/recovery continuam server-side mesmo quando a aba está oculta ou quando o limite de foreground foi atingido.

### Limites operacionais restantes após o M7-D
- **Dispatch ambíguo exige intervenção:** por decisão conservadora, crash após a chamada começar e antes de persistir `provider_run_id` termina `failed/dispatch_ambiguous`. O sistema não tenta redespachar nem adivinhar o run remoto.
- **Scheduler depende do ambiente:** `vercel.json` contém cron por minuto, mas a frequência depende do plano Vercel. Se indisponível, Supabase Cron deve chamar a mesma rota com o mesmo secret; habilitar ambos duplicaria invocações desnecessárias, embora os claims sejam overlap-safe.
- **Observabilidade é runtime/auditoria, não série temporal:** métricas são retornadas pelo endpoint e emitidas em logs estruturados; events ficam no Postgres. Ainda não há dashboard persistente, alertas nem exportação para Prometheus/OpenTelemetry.

### Outras limitações reais confirmadas
- **`entity_source_links.actor_id` nunca é populado** por nenhum código do projeto, apesar de existir na tabela com FK e um comentário na migration dizendo que seria preenchido após a primeira coleta. Todo o M4/M5/M6 resolve monitored entity ↔ actor/job via `platform_identifier`/`target_identifier` casados com `platform_username` (case-insensitive), não via essa FK.
- **Associação por handle pode quebrar se o username mudar na plataforma** — `entity_source_links.platform_identifier` só é atualizado quando o usuário reedita a entidade; se a conta for renomeada na Instagram e uma nova coleta trouxer o novo `platform_username`, a resolução por match de string para de funcionar até o vínculo ser reeditado. Limitação pré-existente do modelo de vínculo, documentada, não corrigida.
- **Relação histórica `collection_job → monitored_entity` não é garantida** — a resolução via `target_identifier ↔ platform_identifier` reflete o estado **atual** do vínculo. Se um handle for desvinculado de uma entidade e revinculado a outra depois, jobs antigos mostrariam a entidade errada. Não há como resolver isso de forma confiável sem um snapshot histórico do vínculo (que não existe).
- **Não existe onboarding/signup na UI** — login autentica somente contas já existentes e não cria membership. Como o banco remoto está com zero usuários/memberships, o primeiro acesso permanente ainda exige provisionamento administrativo explícito; não associar automaticamente usuários ao único tenant existente.
- **`result_summary` não distingue "criado" de "atualizado"** — só `rawReceived/rawCreated/rawSkipped/rawFailed` (camada RAW) e `actorsProcessed/contentsProcessed/interactionsProcessed` (totais, camada normalizada). Não fabricar uma métrica de "atualizado" que não existe no pipeline real.
- **Pipeline não é source-agnostic de fato** — `dispatchJob` fixa Instagram; RAW detection e normalização importam o conector Instagram; coleta manual não verifica `sources.type`. Funciona hoje porque só existe Instagram; precisará de dispatch por source antes de habilitar uma segunda.
- **`interactions.parent_interaction_id` sempre `null`** — não há dado real de threading; o Content Detail (M5) deliberadamente renderiza comentários como lista plana, não fabrica hierarquia.
- **`SUPABASE_SERVICE_ROLE_KEY`** é exigida no schema de env (`src/lib/env.ts`) mas nunca referenciada em nenhum código — não é risco (não exposta), mas é configuração morta.
- **`collection_jobs` não tem índice composto incluindo `status`/`provider`** — o índice novo do M6 (`workspace_id, created_at, id`) é suficiente no volume atual (validado com `EXPLAIN ANALYZE` contra ~23k linhas sintéticas), mas deve ser reavaliado se o volume de jobs por workspace crescer ordens de magnitude.
- **RLS default-deny agora está versionado, mas não substitui autorização da aplicação** — não existem policies; os papéis do Data API ficam bloqueados, enquanto todas as rotas ainda devem validar usuário e workspace antes de usar a conexão direta do servidor.
- **`strictNullChecks = false`** — reduz a capacidade do TypeScript de proteger a regra de domínio `null ≠ 0` e já permite contratos frontend mais estreitos que as colunas nullable retornadas pelas APIs.
- **Exceção histórica de provider no attempt** — a constraint M7-B exige provider, salvo `metadata.legacyBackfill=true`; essa exceção deve permanecer apenas enquanto o histórico incompleto existir.

### Arquitetura desejada/futura

M7-A até M7-E e o Authentication UX estão concluídos no código desta branch. Nenhum onboarding ou milestone posterior está autorizado ou definido neste documento.

---

## 8. Roadmap imediato

**M7-A até M7-E estão mergeados em `main`; o Authentication UX está concluído na branch `fix/product-validation-auth`.** Antes de propor outro milestone, deve-se:
1. Ler este `PROJECT_HANDOFF.md` por completo.
2. Verificar se ele ainda corresponde ao código real (grep/leitura direta — não presumir).
3. Rodar `npx tsc --noEmit`, `npx next build` e `npx vitest run` e confirmar que o estado descrito na seção 5 ainda bate.
4. Rodar `git status` na branch atual e inspecionar alterações locais.
5. Rodar `npx tsx scripts/apply-migrations.ts` e confirmar no-op/checksums, seguido de `npx tsx scripts/verify-m7-a.ts`.
6. Definir e aprovar explicitamente o próximo escopo; esta correção não autoriza onboarding, merge nem início automático de outra fase.

**Próxima fase:** não definida. O merge da branch de autenticação na `main` depende de decisão explícita.

---

## 9. Arquivos críticos (caminhos reais)

**Migrations**: `supabase/migrations/*.sql` (13 arquivos, listados na seção 2) — aplicadas via `npx tsx scripts/apply-migrations.ts`. Rollbacks manuais, executados em ordem reversa e nunca pelo runner automaticamente, ficam em `supabase/rollbacks/`.

**Migration tooling M7-A**: `scripts/migration-state.ts`, `scripts/apply-migrations.ts`, `scripts/register-migration.ts`, `scripts/verify-m7-a.ts`.

**Auth/autorização**: `src/proxy.ts` (refresh/redirect otimista), `src/lib/supabase-session.ts` (cookies SSR request-scoped), `src/app/(auth)/login/page.tsx`, `login-form.tsx`, `actions.ts`, `src/lib/auth.ts` (`getUserFromRequest`, `checkWorkspaceAuthorization`, `getAuthorizedTenantData`) e `src/lib/supabase-server.ts` (compatibilidade Bearer/legacy JWT).

**Coleta/pipeline/worker**: `src/collectors/types.ts`, `src/collectors/apify/client.ts`, `src/lib/orchestrator.ts`, `src/lib/worker.ts`, `src/services/job-orchestrator.service.ts`, `src/services/job-lifecycle.service.ts`, `src/services/collection-job-worker.service.ts`, `src/services/raw-ingestion.service.ts`, `src/services/durable-processing.service.ts`, `src/services/normalized-ingestion.service.ts`.

**Repositories**: `src/repositories/{actor,content,interaction,collection-job,collection-job-attempt,collection-job-event,collection-job-worker,metric-snapshot,raw-payload}.repository.ts`.

**Normalizadores/schemas (Instagram)**: `src/connectors/instagram/{normalizer,schemas}.ts`, `src/lib/normalization.ts` (`normalizeInstagramHandle`).

**Domínio**: `src/domain/types.ts` (`NormalizedActor/Content/Interaction`), `src/domain/job-lifecycle.ts` (estados e semântica `maximumAttempts = max_retries + 1`) e `src/domain/raw-processing.ts` (dedupe canônico e erros tipados de processamento).

**API routes** (todas sob `src/app/api/workspaces/[workspaceId]/` salvo indicado):
- `route.ts` — lista workspaces/orgs do usuário
- `overview/route.ts`
- `monitored-entities/route.ts`, `monitored-entities/[entityId]/route.ts`, `monitored-entities/[entityId]/collect/route.ts`
- `feed/route.ts`, `feed/filters/route.ts`
- `contents/[contentId]/route.ts`, `contents/[contentId]/interactions/route.ts`
- `jobs/route.ts`, `jobs/filters/route.ts`, `jobs/[jobId]/route.ts`
- `src/app/api/webhooks/apify/route.ts` (fora do prefixo de workspace, é o callback da Apify)
- `src/app/api/internal/collection-worker/route.ts` (fora do prefixo de workspace, endpoint global protegido por `CRON_SECRET` para Vercel/Supabase Cron)

**Páginas principais**: `src/app/layout.tsx`, `src/app/(app)/layout.tsx`, `layout-shell.tsx`, `src/context/workspace-context.tsx`, `src/app/(app)/overview/page.tsx`, `src/app/(app)/monitored-entities/page.tsx`, `src/app/(app)/feed/page.tsx` + `feed/[contentId]/page.tsx`, `src/app/(app)/collection-jobs/page.tsx` + `collection-jobs/[jobId]/page.tsx`, `src/lib/job-lifecycle-view.ts`, `src/lib/workspace-job-poller.ts`, `src/app/globals.css` (design system único, CSS puro sem framework). Route Groups não alteram as URLs públicas.

**Scheduler/configuração**: `vercel.json` (cron por minuto), `.env.example` (`CRON_SECRET`, batch e time budget) e `src/lib/secret.ts` (comparações constant-time).

**Testes**: `src/__tests__/*.test.ts` (27 arquivos, estado descrito na seção 5), incluindo `auth-actions.test.ts`, `auth-proxy.test.ts`, `authentication.test.ts`, `workspace-route-auth.test.ts`, `workspace-state.test.ts`, `migration-checksum.test.ts`, `job-lifecycle-foundation.test.ts`, `job-lifecycle.test.ts`, `durable-processing.test.ts`, `collection-job-worker.test.ts`, `collection-worker-route.test.ts`, `job-lifecycle-view.test.ts` e `workspace-job-poller.test.ts`.

---

## 10. Regras para a próxima sessão

- **O código é a fonte primária da verdade** — nunca presumir que este documento, ou qualquer plano anterior, reflete o estado atual sem confirmar diretamente no código.
- **Verificar antes de refatorar** — ler a implementação real antes de assumir que algo funciona de um jeito específico.
- **Não duplicar infraestrutura** — repositories, padrões de auth, cursor/keyset, resolução sem N+1 e design system (`globals.css`) já existem; reaproveitar, não reinventar.
- **Não implementar milestones automaticamente** — cada milestone desta sessão foi planejado, apresentado e aprovado explicitamente antes de qualquer código ser escrito.
- **Sempre planejar primeiro alterações arquiteturais** — usar modo de planejamento, investigar o código real, questionar decisões relevantes com o usuário antes de escolher silenciosamente entre alternativas.
- **Manter compatibilidade com os testes existentes** — 176 testes passando é a linha de base após o Authentication UX; qualquer mudança que quebre um teste existente precisa ser justificada, não silenciada.
- **Preservar a cobertura do retry automático e da UI** — failure webhook duplicado/concorrente, claim de múltiplos workers, webhooks atrasados, crash recovery, falha parcial de normalização e lifecycle do polling estão cobertos.
- **Validar migrations/índices com dados reais ou sintéticos relevantes** — `EXPLAIN ANALYZE` contra volume realista antes de considerar um índice novo pronto, não só análise teórica (lição concreta do M4: `ANY(array)` derrubou o uso de índice de forma que só apareceu com dados sintéticos em volume, nunca seria pego só por leitura de código).
- **Não acoplar a execução à UI** — o M7-D executa retries/recovery server-side; o polling M7-E só observa estado e pode ser pausado/limitado sem afetar o worker.
