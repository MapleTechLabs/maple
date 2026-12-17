# Effect service architecture review

All five changes are implemented. The graph covers 6,903 source files, 458 Effect keys and 838 directed dependencies. Twelve services meet the exploratory split thresholds, down from sixteen at baseline and fourteen after the first three changes. The stricter audit still has zero findings.

The two latest changes give warehouse routing and scrape target management narrower dependencies. The total edge count increased as the graph gained explicit services for routing, scrape execution and discovery caching.

## Reproduce the review

Run these from the repository root with dependencies installed. Each command scans the checkout directly. The dashboard and CLI use the same graph queries.

```bash
bun run audit:effect --graph split --json
bun run audit:effect --graph cross --from backend/org --to backend/alerts --json
bun run audit:effect --focus OnboardingStepReads --json
bun run audit:effect --focus AlertDestinationsService --json
bun run audit:effect --focus EnterpriseSsoService --json
bun run audit:effect --focus OrgClickHouseSettingsService --json
bun run audit:effect --focus OrgClickHouseRuntimeConfig --json
bun run audit:effect --focus ScrapeTargetsService --json
bun run audit:effect --focus ScrapeTargetRuntimeService --json
bun run audit:effect --focus PlanetScaleDiscoveryCache --json
bun run audit:effect --graph issues --json
bun run audit:effect --graph all --json > /tmp/maple-graph.json
```

Omit `--json` for text. In JSON, `totalMatches` counts callers before `--limit`, `matches` lists the ranked IDs, and `nodes` also includes their linked services. Node counts describe the whole scan. Each directed edge has all its read `sites`. Use `--search` for a name, key or path substring. Pass a qualified `file#name` ID to `--focus` for ambiguous names. Focus includes the links among neighbors, external reads of the selected key in `consumers`, and its attributed `writes`. The unfiltered `--json` report also includes writes outside recognized factories.

## Baseline

The scan at `2b69a0c2ae` covered 6,898 source files, 454 Effect keys and 830 directed dependencies. Sixteen services have at least eight dependencies or a factory of at least 900 lines. Use `--min-deps` and `--min-lines` with `--graph split` to change this review window. The existing audit found zero candidates across all rules, including its stricter split thresholds of ten dependencies or 1,000 lines.

Of 566 cross-domain links, 291 point to `backend/platform`. Check what a caller actually needs before changing the dependency. Domain names come from key declarations. For example, the query engine's `WarehouseExecutor` reads CLI `Mode` in [the CLI adapter](../apps/cli/src/core/warehouse.ts#L27). The query engine package itself does not need to import the CLI. The graph describes static construction and service reads. Use traces or query measurements for runtime cost.

## Implemented changes

### 1. Give onboarding a narrow alert setup read

[OnboardingStepReads](../packages/backend/src/services/org/OnboardingChecklistService.ts#L191) uses [AlertSetupReads](../packages/backend/src/services/alerts/AlertSetupReads.ts#L188) for two counts. Its direct dependencies fell from eight to seven. The reader shares the public lists' [rule visibility predicate](../packages/backend/src/services/alerts/AlertSetupReads.ts#L86) and [destination scope and validation](../packages/backend/src/services/alerts/AlertSetupReads.ts#L168). It only needs the database.

[Checklist tests](../packages/backend/src/services/org/OnboardingChecklistService.test.ts#L280) exercise reads and reward claims. Managed rules and other organizations' destinations do not count. Disabled destinations count. A failed read or malformed public configuration leaves the step incomplete. The claim reservation and billing paths are unchanged.

Keep the validated reads for now. A raw existence check would allow malformed rows to qualify. Measure rows returned and query count on the same fixtures before claiming any performance improvement.

### 2. Separate alert destination configuration from persistence

[Provider configuration](../packages/backend/src/services/alerts/AlertDestinationConfig.ts#L228) handles creation, updates, omitted and cleared values, and Linear team changes. [Provider tests](../packages/backend/src/services/alerts/AlertDestinationConfig.test.ts) exercise all ten types without constructing delivery or database layers.

[AlertDestinationsService](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L168) retains authorization, encryption, delivery and all five writes. The factory went from 772 to 446 lines. Its nine dependencies still merit review if a provider needs more infrastructure. The [transaction](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L390) updates the destination and clears stale Linear threads together. A [database test](../packages/backend/src/services/alerts/AlertsService.linear.test.ts) forces cleanup to fail, checks rollback, then verifies that a successful edit clears the automatic failure state.

### 3. Isolate SCIM directory lifecycle

[The SCIM helper](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L667) owns directory setup, token rotation, pause, resume and deletion. It follows the existing domain helper pattern. The parent service retains entitlement decisions, reconciliation and the [conditional directory claim](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L1388). Its factory went from 996 to 859 lines with the same six dependencies and nine writes.

[SSO tests](../packages/backend/src/services/org/enterprise-sso/EnterpriseSsoService.test.ts) cover concurrent setup, cleanup after lost or failed claims, connection replacement, rotation after plan expiry and a failed timestamp write after rotation. The public service and error types are unchanged.

### 4. Separate ClickHouse routing from settings administration

[OrgClickHouseRuntimeConfig](../packages/backend/src/services/org/OrgClickHouseRuntimeConfig.ts#L434) owns routing, cache priming, invalidation and write readiness. [Warehouse queries](../packages/backend/src/services/warehouse/WarehouseQueryService.ts#L46), alert evaluation, anomaly detection, error processing, service map rollups, [Cloudflare analytics](../packages/backend/src/services/integrations/cloudflare-analytics/status-and-settings.ts#L222) and the [retention route](../apps/api/src/routes/v2/retention.http.ts#L95) now use the reader. It needs the database, environment and edge cache.

[Settings administration](../packages/backend/src/services/org/OrgClickHouseSettingsService.ts#L608) retains billing, schema administration and all three settings writes. Its factory went from 923 to 415 lines. It calls the same reader to invalidate local and shared state after saves, deletions and schema repairs. The [schema workflow](../apps/api/src/workflows/ClickHouseSchemaApplyWorkflow.run.ts#L98) uses the same cache bucket and memo. Existing span names are preserved for schema-drift alerts.

[Runtime tests](../packages/backend/src/services/org/OrgClickHouseRuntimeConfig.test.ts) exercise construction without billing, HTTP or the workflow. They verify that [write readiness](../packages/backend/src/services/org/OrgClickHouseRuntimeConfig.ts#L919) changes immediately while a route is still cached, and that [invalidation](../packages/backend/src/services/org/OrgClickHouseRuntimeConfig.ts#L501) only signals a retry for an existing override.

### 5. Separate scrape target management from executing scrapes

[ScrapeTargetsService](../packages/backend/src/services/integrations/ScrapeTargetsService.ts#L477) owns configuration, deletion, managed ownership and check history. Its factory went from 943 to 521 lines. It needs the database, environment and [PlanetScale discovery cache](../packages/backend/src/services/integrations/PlanetScaleDiscoveryService.ts#L241). Target management can evict stale endpoints and pending refreshes without constructing OAuth or HTTP clients. A [regression test](../packages/backend/src/services/integrations/PlanetScaleDiscoveryService.test.ts#L623) warms the cache, edits the target, then checks that discovery fetches again.

[ScrapeTargetRuntimeService](../packages/backend/src/services/integrations/ScrapeTargetRuntimeService.ts#L185) owns enabled target enumeration, authentication, probing, source health and check recording. The [internal scraper](../apps/api/src/routes/scraper-internal.http.ts#L151) uses this service. The graph identifies the check insert. The [raw SQL update](../packages/backend/src/services/integrations/ScrapeTargetRuntimeService.ts#L388) also writes health fields on scrape targets and rejects reports older than the current row. The original runtime span names remain available to saved queries.

Direct management `create` calls only persist the target. [API](../apps/api/src/routes/v2/scrape-targets.http.ts#L122), [MCP](../apps/ai/src/mcp/tools/integration-writes.ts#L365) and [managed PlanetScale](../packages/backend/src/services/integrations/PlanetScaleConnectionService.ts#L553) creation use [createAndProbeScrapeTarget](../packages/backend/src/services/integrations/ScrapeTargetRuntimeService.ts#L571). It starts exactly one probe after persistence, including for disabled targets. The probe stays within the request scope because it uses the request's database connection. [Tests](../packages/backend/src/services/integrations/ScrapeTargetsService.test.ts#L1283) cover early failure, interruption, ownership and late reports.

## Decisions for the other twelve candidates

| Service                   | Decision    | Reason or trigger to revisit                                                                                                                                                                                                                                                        |
| ------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AlertDestinationsService  | Defer       | [Test sends](../packages/backend/src/services/alerts/AlertDestinationsService.ts#L183) and [scheduled delivery](../packages/backend/src/services/alerts/alert-delivery.ts#L78) construct the same delivery helper. Share that wiring if another provider change would duplicate it. |
| AlertMemberNotifier       | Investigate | Check whether [workspace selection](../packages/backend/src/services/alerts/AlertMemberNotifier.ts#L495) duplicates chat routing policy before moving it.                                                                                                                           |
| SetupAuditService         | Investigate | Check [configuration reads](../packages/backend/src/services/org/SetupAuditService.ts#L163) for drift from the owning domains. Group projections internally if their schemas change together.                                                                                       |
| ExternalDataSourceService | Investigate | Separate catalog and query helpers only if both can share the same cooldowns and connection version checks.                                                                                                                                                                         |
| VercelIntegrationService  | Investigate | Isolate [polling](../packages/backend/src/services/integrations/VercelIntegrationService.ts#L987) if lease handling and connection changes start interfering.                                                                                                                       |
| CostSyncService           | Keep        | The [provider registry](../packages/backend/src/services/cost/CostSyncService.ts#L200) uses one lease and backoff algorithm.                                                                                                                                                        |
| CancellationReportBuilder | Keep        | Specialized readers already gather the evidence. The builder assembles one report.                                                                                                                                                                                                  |
| VcsSyncService            | Keep        | The dispatcher shares one installation-disconnect policy across specialized handlers.                                                                                                                                                                                               |
| SecurityFindingSources    | Keep        | The [source adapters](../packages/backend/src/services/security/SecurityFindingsService.ts#L289) apply a common unavailable-source policy.                                                                                                                                          |
| AlertEvaluation           | Keep        | [Preview and scheduled evaluation](../packages/backend/src/services/alerts/alert-evaluation.ts#L23) should continue to use the same evaluator.                                                                                                                                      |
| AlertDelivery             | Keep        | The factory shares the worker identity and runtime across paging and delivery.                                                                                                                                                                                                      |
| OnCallSchedulesService    | Keep        | Schedule math is already separate. The remaining operations share a directory cache and rule locks.                                                                                                                                                                                 |

### Smaller onboarding follow-up

[Onboarding](../packages/backend/src/services/org/OnboardingChecklistService.ts#L138) only needs [support channel status](../packages/backend/src/services/support/SupportChannelService.ts#L161). A narrow read could avoid constructing invitation and membership services. Preserve the Slack configuration check and distinguish unavailable, uncreated and active channels in both checklist and claim tests. A support-owned reader would still leave an org-to-support edge. The benefit is fewer dependencies behind the read.

## Verify each change

Use one independently revertible change per section. Compare the same focused graph and `--graph issues` before and after. Review any new reverse dependency, storage access, cycle or moved write against the actual source. A pair of domains depending on each other does not prove a service cycle.

```bash
bun run --cwd packages/backend test src/services/org/OnboardingChecklistService.test.ts src/services/alerts/AlertRulesService.test.ts src/services/alerts/AlertDestinationHydration.test.ts src/services/org/enterprise-sso/EnterpriseSsoService.test.ts
bun run --cwd packages/backend test src/services/alerts/AlertDestinationConfig.test.ts src/services/alerts/AlertsService.{linear,rules,delivery,google-chat,teams-incidentio}.test.ts
bun run --cwd packages/backend test src/services/org/{OrgClickHouseRuntimeConfig,OrgClickHouseSettingsService,SetupAuditService}.test.ts src/services/warehouse/{WarehouseQueryService,WarehouseQueryService.data-scope,route-resolution}.test.ts
bun run --cwd packages/backend test src/services/integrations/{ScrapeTargetsService,SourceRemovalService,PlanetScaleConnectionService,PlanetScaleDiscoveryService,PlanetScaleMetricsService,PlanetScaleService,PlanetScaleWebhookService,supabase/scrape-targets}.test.ts
bun run --cwd apps/api test src/routes/scraper-internal{,.router}.test.ts src/routes/v2/{alerts.http,retention.http,config-resources.http,alchemy-provider.integration}.test.ts src/workflows/ClickHouseSchemaApplyWorkflow.run.test.ts
bun run --cwd apps/ai test src/mcp/tools/__tests__/integration-tools.test.ts
bun run --cwd apps/alerting test src/scheduled.test.ts
bun run --cwd apps/pollers test src/scheduled.test.ts
bun run --cwd packages/domain test src/onboarding-checklist.test.ts
bun run --cwd packages/backend typecheck
bun test scripts/effect-audit.test.ts scripts/effect-audit.browser.test.ts
```

Keep the exploratory filters advisory. A service can remain a useful orchestration point even with many dependencies.
