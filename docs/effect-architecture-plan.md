# Effect service architecture review

The first five changes narrowed onboarding, alert configuration, SCIM, ClickHouse routing and scraping. At `e157564c58`, the audit covered 6,903 source files, 458 Effect keys and 838 directed dependencies. Twelve services met the exploratory split thresholds, down from sixteen at baseline. The strict audit reported zero findings.

The next review followed the dependencies behind alert delivery, flow cancellation and membership revocation. A shared table or a large dependency count is a reason to inspect the code. Each change below addresses a concrete responsibility that crossed a service boundary.

After the three alerting changes, ten services met the exploratory thresholds. Direct dependencies fell from nine to seven for `AlertDestinationsService`, eight to six for `AlertDelivery` and seven to three for `NotificationDispatcher`. The flow runner, manual resolver and backtests no longer reach evaluation or destination delivery through their service reads.

The first pass against `0c6092d328` raised the architecture score from 81 to 99. Unmediated cross-domain writes fell from 18 tables to zero. The scan attributed 872 of 893 write sites and left two services on the advisory watchlist. The follow-up scored 100 on both axes with zero strict findings or advisory penalties. It attributed all 891 distinct write sites across 6,917 files and 475 Effect keys. Section 11 explains the two-site difference. Static coverage applies only to operations the scanner recognizes.

## Reproduce the review

Run these from the repository root with dependencies installed. Commands scan the checkout unless you pass `--snapshot`. The dashboard and CLI use the same graph queries.

On a trusted workstation, run `bun run audit:effect --serve` and open the [node graph](http://127.0.0.1:4545/#nodes). Stop the server with Ctrl+C. Other local users and processes can read the checkout inventory and service relationships while the server is running.

On a shared host, use a private HTML snapshot instead. The following command creates a new file readable only by your account and prints its path. Open it in your browser and regenerate it after edits.

```bash
(umask 077 && report=$(mktemp -d)/effect-audit.html && bun run audit:effect --html > "$report" && printf '%s\n' "$report")
```

### Review one scan at a time

Save a full report once per revision. Reuse it to inspect the same evidence while following callers, writes and layer wiring.

```bash
dir=$(mktemp -d)
bun run audit:effect --json > "$dir/before.json"
bun run audit:effect --snapshot "$dir/before.json" --score
bun run audit:effect --snapshot "$dir/before.json" --graph issues
bun run audit:effect --snapshot "$dir/before.json" --graph split --limit 10
bun run audit:effect --snapshot "$dir/before.json" --graph writes --search ApiKeys
bun run audit:effect --snapshot "$dir/before.json" --graph cross --from backend/auth --to backend/alerts
bun run audit:effect --snapshot "$dir/before.json" --focus MembershipRevocationService
bun run audit:effect --snapshot "$dir/before.json" --tree OnboardingStepReads

# After editing, scan the checkout again and compare both revisions.
bun run audit:effect --json > "$dir/after.json"
bun run audit:effect --snapshot "$dir/after.json" --score --baseline "$dir/before.json"
bun run audit:effect --snapshot "$dir/after.json" --graph issues
```

`--snapshot` requires the full `--json` output. The CLI validates references and recomputes findings from the saved graph using the current rules. It cannot see edits since the scan. Score follow-up commands keep the same snapshot path. If the scanner itself changes, regenerate both reports with the same scanner to isolate code changes. A smaller `--score --json` report works as a comparison baseline only.

Omit `--json` for text. In JSON, `totalMatches` counts matching services before `--limit`, `matches` lists the ranked IDs, and `nodes` also includes linked services. Node counts describe the whole scan. Use `--search` for a name, key or path substring. Pass a qualified `file#name` ID to `--focus` for ambiguous names. Focus includes links among neighbors, external reads in `consumers`, attributed `writes` and `sharedTables`.

### Architecture score and stopping rule (`--score`)

Run `bun run audit:effect --score --check` to reproduce the TypeScript quality check in CI.
It scans the checkout and requires 100/100 on the overall, hard and advisory scores, high scan
confidence, and at least one detected write with every detected write attributed. A single missing
owner fails the check even when the score rounds to 100 and the exploratory action is `stop`.
The error lists sample file and line locations. With `--json`, the report stays on stdout and the
failure goes to stderr. The gate uses absolute targets, so updating a baseline cannot relax them.

Use `--score` (with optional `--json`, `--limit <n>`, and `--baseline <path>`) to decide whether to continue refactoring, inspect advisory hotspots, or stop. The score keeps three axes separate so hard guardrail failures, soft advisory pressure, and static-scan blind spots never hide one another:

- **Hard guardrails (`hard.score`, 0-100)**: Strict findings from `--graph issues` (`cycle` -25, `shared-write` -20, `repository-dependency` -15, `split` >=10 direct deps or >=1,000 lines -12, `direct-storage` -10). Any hard violation caps `scores.overall <= 49` and forces `action: "continue"`.
- **Advisory architecture health (`advisory.score`, 0-100)**: Calibrated against Maple's real services across three diagnostic categories: unmediated cross-domain table writes (cap 45), plus near-threshold service hotspots and broad non-infrastructure cross-domain sprawl (sharing a 55-pt service-complexity cap so moving a service between categories stays monotonic). To avoid penalizing legitimate collaboration or rewarding splits of cohesive coordinators, the model assigns **0 penalty** to:
    - `same-domain-review` shared tables (for example, `ScrapeTargetsService` + `ScrapeTargetRuntimeService`),
    - cross-domain table writes mediated by an owner-domain helper (a distinct domain that has its own in-domain writes to the table) or a helper mutation site shared across at least two writers (moving a write into a private helper in the caller's own domain or an unrelated third domain does not qualify),
    - app-layer roots (`apps/*`), same-domain coordinators/registries (`CostSyncService`, `CancellationReportBuilder`, `VcsSyncService`), and compact coordinators without direct mutations (`SecurityFindingSources`, `AlertEvaluation`) for fan-out below 900 lines (factories at 900+ lines still incur a size penalty),
    - `backend/platform` and `lib/*` infrastructure edges, and `Layer.provide`/`provideMerge` wiring links.
- **Scan coverage (`coverage.confidence`: `high` | `medium` | `low`)**: Reports distinct-site write attribution rate, unattributed write sites (especially any targeting repository-owned tables), layer-provision-only share, and Effect keys without static implementations. Coverage never changes `hard.score` or `advisory.score`, and `low` confidence (including empty scans) blocks automatic `stop` (downgrading what would otherwise be `stop` to `review`, while preserving `continue` when hard violations exist or `advisory.score < 60`).

**Action signal and stopping rule**:

- **`continue`**: Any hard guardrail violation (`hard.violationCount > 0`) or severe advisory pressure (`advisory.score < 60`). Fix the top ranked hard/boundary items first.
- **`review`**: Zero hard violations, moderate advisory pressure (`advisory.score` in `60..84`), at least one high-priority advisory item, or `low` scan confidence (`stoppingRule.canAutoStop` is `false`). Inspect the top ranked reasons against actual source (`--focus` / `--graph writes --search ...`); when `coverage.confidence` is `low`, resolve the coverage gaps as well as confirming remaining advisory items are intentional before stopping without editing.
- **`stop`**: Zero hard violations, `advisory.score >= 85`, zero high-priority advisory items, and `high` or `medium` scan confidence (`stoppingRule.canAutoStop` is `true`).

**Offenders outside the score**: The score covers Effect service factories and Postgres table writes. Three more rules run beside it and never change the score:

- **Large factories**: a function or Effect of 700+ lines at the top level of a backend package, `apps/api`, `apps/ai`, `apps/alerting` or `apps/pollers` that is not itself a service. HTTP group registrations, data tables and tests are excluded. The report names the service when exactly one uses it.
- **Optional domain reads**: `Effect.serviceOption` on a domain service. Platform bindings and cluster wakes do not count.
- **Backend package graph** (`scripts/workspace-layers.test.ts`): declared layers, no cycles, no undeclared or unused `@maple/backend-*` dependency, and `backend-testing` only in `devDependencies` when only tests use it.

The first two are compared with `scripts/lib/effect-coverage-baseline.ts`, which gives a reason per entry. `--check` fails on a new offender, one more optional read, or a factory that grew by more than 25 lines. Improvements are only reported, so lower the entry when convenient. While offenders remain the action is `review`, not `stop`.

**Comparing before and after (`--baseline <path>`)**: Save a snapshot in a private directory with `dir=$(mktemp -d) && bun run audit:effect --score --json > "$dir/before.json"` (a full `--json` report also works), make one focused change, and run `bun run audit:effect --score --baseline "$dir/before.json"`. The comparison returns `improved`, `mixed`, `unchanged`, or `regressed` by checking every axis independently. Any new hard finding fingerprint forces `regressed` even when another finding was fixed, and the diff flags new or swapped cross-domain writers, worsened sprawl, increased unattributed writes, direct dependencies shifted into `Layer.provide` on any service, and new same-domain sibling services added when a hotspot shrinks.

### Reading the evidence

- **Service reads** appear in `sites`. **Layer wiring** appears in `provisionSites`. The edge `kind` is `direct`, `layer-provision` or `both`. Dashed arrows show dependencies found only through layer wiring. Only direct reads count toward the split thresholds. Merging two layers side by side does not supply one to the other.
- **Write sites** count each operation at a distinct source offset once, even when two statements share a line. The full JSON report exposes this total as `writeSiteCount`. Its `writes` array keeps each service attribution so a shared helper can appear more than once. Compare `siteCount` and `writerCount` on shared tables. Each finding includes its qualified `serviceId` for joining to the graph.
- **Shared table writes** connects service circles to table squares in the [node graph](http://127.0.0.1:4545/#nodes). Select a table to isolate its writers. Select a service to inspect its dependencies and write locations. For example, `ScrapeTargets` combines management writes, runtime health updates in raw SQL and managed-target updates through integration helpers.
- **Classification** distinguishes `repository-violation` from `cross-domain-review` and `same-domain-review`. Only the first triggers the shared-write audit rule. Check which fields each service updates, whether the transaction crosses service boundaries and who owns the operation.
- **Limits** are in `limitations`. The scanner follows up to six helper calls and sixteen levels of layer composition. A helper factory can expose several methods and a caller may use only one. Computed table names, dynamic callbacks and opaque layers can hide relationships. Check the unfiltered `--json` report for writes without a known owner.

## Baseline

The scan at `2b69a0c2ae` covered 6,898 source files, 454 Effect keys and 830 directed dependencies. Sixteen services have at least eight dependencies or a factory of at least 900 lines. Use `--min-deps` and `--min-lines` with `--graph split` to change this review window. The existing audit found zero candidates across all rules, including its stricter split thresholds of ten dependencies or 1,000 lines.

Of 566 cross-domain links, 291 point to `backend/platform`. Check what a caller actually needs before changing the dependency. Domain names come from key declarations. For example, the query engine's `WarehouseExecutor` reads CLI `Mode` in [the CLI adapter](../apps/cli/src/core/warehouse.ts#L27). The query engine package itself does not need to import the CLI. The graph describes static construction and service reads. Use traces or query measurements for runtime cost.

## Implemented changes

### 1. Give onboarding a narrow alert setup read

[OnboardingStepReads](../packages/backend-lifecycle/src/services/lifecycle/OnboardingChecklistService.ts#L192) uses [AlertSetupReads](../packages/backend-alerting/src/services/alerts/AlertSetupReads.ts#L108) for two counts. Its direct dependencies fell from eight to seven. The reader shares the public lists' [rule visibility predicate](../packages/backend-alerting/src/services/alerts/AlertSetupReads.ts#L94) and [destination scope and validation](../packages/backend-notifications/src/services/notifications/destination-reads.ts#L112). It only needs the database.

[Checklist tests](../packages/backend-lifecycle/src/services/lifecycle/OnboardingChecklistService.test.ts#L276) exercise reads and reward claims. Managed rules and other organizations' destinations do not count. Disabled destinations count. A failed read or malformed public configuration leaves the step incomplete. The claim reservation and billing paths are unchanged.

Keep the validated reads for now. A raw existence check would allow malformed rows to qualify. Measure rows returned and query count on the same fixtures before claiming any performance improvement.

### 2. Separate alert destination configuration from persistence

[Provider configuration](../packages/backend-notifications/src/services/notifications/AlertDestinationConfig.ts) handles creation, updates, omitted and cleared values, and Linear team changes. [Provider tests](../packages/backend-notifications/src/services/notifications/AlertDestinationConfig.test.ts) exercise all ten types without constructing delivery or database layers.

[AlertDestinationsService](../packages/backend-notifications/src/services/notifications/AlertDestinationsService.ts#L181) retained authorization, encryption, delivery and all five writes in this step. The factory went from 772 to 446 lines. Three of its nine dependencies were used only to assemble delivery providers. The [transaction](../packages/backend-notifications/src/services/notifications/AlertDestinationsService.ts#L449) updates the destination and clears stale Linear threads together. A [database test](../packages/backend-alerting/src/services/alerts/AlertsService.linear.test.ts) forces cleanup to fail, checks rollback, then verifies that a successful edit clears the automatic failure state.

### 3. Isolate SCIM directory lifecycle

[The SCIM helper](../packages/backend-core/src/services/org/enterprise-sso/scim-directory.ts#L26) owns directory setup, token rotation, pause, resume and deletion. It follows the existing domain helper pattern. The parent service retains entitlement decisions, reconciliation and the [conditional directory claim](../packages/backend-core/src/services/org/enterprise-sso/EnterpriseSsoService.ts#L687). Its factory went from 996 to 859 lines with the same six dependencies and nine writes.

[SSO tests](../packages/backend-core/src/services/org/enterprise-sso/EnterpriseSsoService.test.ts) cover concurrent setup, cleanup after lost or failed claims, connection replacement, rotation after plan expiry and a failed timestamp write after rotation. The public service and error types are unchanged.

### 4. Separate ClickHouse routing from settings administration

[OrgClickHouseRuntimeConfig](../packages/backend-core/src/services/org/OrgClickHouseRuntimeConfig.ts#L420) owns routing, cache priming, invalidation and write readiness. [Warehouse queries](../packages/backend-core/src/services/warehouse/WarehouseQueryService.ts#L46), alert evaluation, anomaly detection, error processing, service map rollups, [Cloudflare analytics](../packages/backend-integrations/src/services/integrations/cloudflare-analytics/status-and-settings.ts#L222) and the [retention route](../apps/api/src/routes/v2/retention.http.ts#L95) now use the reader. It needs the database, environment and edge cache.

[Settings administration](../packages/backend-core/src/services/org/OrgClickHouseSettingsService.ts) retains billing and schema administration. It calls the runtime reader to invalidate local and shared state after saves, deletions and schema repairs. The [schema workflow](../apps/api/src/workflows/ClickHouseSchemaApplyWorkflow.run.ts) uses the same cache bucket and memo. Existing span names are preserved for schema-drift alerts.

[Runtime tests](../packages/backend-core/src/services/org/OrgClickHouseRuntimeConfig.test.ts) exercise construction without billing, HTTP or the workflow. They verify that [write readiness](../packages/backend-core/src/services/org/OrgClickHouseRuntimeConfig.ts#L905) changes immediately while a route is still cached, and that [invalidation](../packages/backend-core/src/services/org/OrgClickHouseRuntimeConfig.ts#L487) only signals a retry for an existing override.

### 5. Separate scrape target management from executing scrapes

[ScrapeTargetsService](../packages/backend-integrations/src/services/integrations/ScrapeTargetsService.ts#L478) owns configuration, deletion, managed ownership and check history. Its factory went from 943 to 521 lines. It needs the database, environment and [PlanetScale discovery cache](../packages/backend-integrations/src/services/integrations/PlanetScaleDiscoveryService.ts#L241). Target management can evict stale endpoints and pending refreshes without constructing OAuth or HTTP clients. A [cache test](../packages/backend-integrations/src/services/integrations/PlanetScaleDiscoveryService.test.ts#L417) checks that discovery fetches again after an invalidation.

[ScrapeTargetRuntimeService](../packages/backend-integrations/src/services/integrations/ScrapeTargetRuntimeService.ts#L192) owns enabled target enumeration, authentication, probing, source health and check recording. The [internal scraper](../apps/api/src/routes/scraper-internal.http.ts#L151) uses this service. The graph identifies the check insert. The [raw SQL update](../packages/backend-integrations/src/services/integrations/ScrapeTargetRuntimeService.ts#L395) also writes health fields on scrape targets and rejects reports older than the current row. The original runtime span names remain available to saved queries.

Direct management `create` calls only persist the target. [API](../apps/api/src/routes/v2/scrape-targets.http.ts#L106), [MCP](../apps/ai/src/mcp/tools/integration-writes.ts#L365) and [managed PlanetScale](../packages/backend-integrations/src/services/integrations/PlanetScaleConnectionService.ts#L535) creation use [createAndProbeScrapeTarget](../packages/backend-integrations/src/services/integrations/ScrapeTargetRuntimeService.ts#L582). It starts exactly one probe after persistence, including for disabled targets. The probe stays within the request scope because it uses the request's database connection. [Tests](../packages/backend-integrations/src/services/integrations/ScrapeTargetsService.test.ts) cover early failure, interruption, ownership and late reports.

### 6. Share alert delivery providers

[Destination delivery](../packages/backend-notifications/src/services/notifications/AlertDestinationDelivery.ts) assembles the providers for test sends, scheduled delivery and [notification dispatch](../packages/backend-notifications/src/services/notifications/NotificationDispatcher.ts). The dispatcher keeps the send ledger, concurrency limit and retry behavior. [Payload construction](../packages/backend-notifications/src/services/notifications/AlertNotificationPayload.ts) only needs the dashboard base URL and organization branding. Incident writers can prepare notifications without constructing email, chat or Linear clients.

### 7. Make incident cleanup a required dependency

The [flow runner](../packages/backend-alerting/src/services/alerts/AlertFlowRunner.ts), [flow cancellation](../packages/backend-alerting/src/services/alerts/AlertFlowsService.ts) and [manual resolver](../packages/backend-alerting/src/services/alerts/AlertIncidentResolver.ts) use [the incident lifecycle service](../packages/backend-alerting/src/services/alerts/AlertIncidentLifecycle.ts). Previously, cancellation looked up an optional `AlertsService`. Merging it alongside the flow service in the MCP root left that lookup empty. MCP did not expose cancellation, but the same wiring could skip cleanup in a new caller.

Cancellation fences the current attempt, resolves the incident and its status pages, then finishes the run. The runner can recover interrupted cleanup. [Backtests](../packages/backend-alerting/src/services/alerts/AlertFlowBacktestService.ts) share [graph validation](../packages/backend-alerting/src/services/alerts/alert-flow-validation.ts) with the management service and need no incident actions.

### 8. Keep destination revocation in alerts

[Membership revocation](../packages/backend-lifecycle/src/services/lifecycle/MembershipRevocationService.ts) coordinates access removal and emits the audit records. [Destination revocation](../packages/backend-notifications/src/services/notifications/AlertDestinationRevocation.ts) disables non-email destinations in the caller's credential transaction. It then locks each email destination in its own transaction before updating the encrypted recipients and public summary. Removing the last recipient disables the destination so existing rule references stay valid.

[Revocation tests](../packages/backend-alerting/src/services/alerts/AlertDestinationRevocation.test.ts) exercise rollback, concurrent removals, organization scoping and repeated requests. The service requires only the database and environment.

### 9. Keep writes in the owning domain

A coordinator passes its existing database handle to a domain function when work must commit together. For example, [API key mutations](../packages/backend-core/src/services/org/api-key-rows.ts) distinguish revoking live keys from stamping an entire OAuth family. Membership revocation keeps its transaction and uses the returned IDs for audit counts. [Billing link mutations](../packages/backend-core/src/services/billing/billing-link-rows.ts) use the same lock for linking and organization deletion.

[Alert flow routing](../packages/backend-alerting/src/services/alerts/alert-flow-routing.ts) records diagnosis readiness and completes the durable deferred before the best-effort cluster wake. The [investigation](../packages/backend-errors/src/services/errors/investigation-rows.ts) and [PR review](../packages/backend-pr-review/src/services/pr-review/conversation-rows.ts) modules return session IDs during deletion so the caller can queue erasure in the same transaction. Use `--graph writes` to verify that callers remain visible after moving a mutation.

### 10. Narrow onboarding's support read

[Onboarding](../packages/backend-lifecycle/src/services/lifecycle/OnboardingChecklistService.ts) uses [SupportChannelReads](../packages/backend-lifecycle/src/services/lifecycle/SupportChannelReads.ts) to check bot configuration and the organization's saved channel without acquiring a Slack client. The checklist omits the step when the bot is unavailable. A reservation remains incomplete until it has both a channel ID and a name. The step stays optional when claiming a reward.

### 11. Trace writes from workflows and scheduled jobs

The [ClickHouse settings store](../packages/backend-core/src/services/org/ClickHouseSettingsStore.ts) owns the settings and schema run tables. The API claims work and releases a queued claim if startup fails. The workflow binds the organization and run ID once and checks that claim on each progress update. Before publishing a schema version or sync error, the workflow locks the matching run row and verifies its status in the same transaction as the settings write. This prevents a delayed error from overwriting the result of a retry. Schema repair and workflow completion use one version update. The API retains its contention retries and the workflow retains its durable step retries.

The [erasure worker](../packages/backend-lifecycle/src/services/lifecycle/org-erasure.ts) shares lease handling across global and single-org runs. [Integration retention](../packages/backend-integrations/src/services/integrations/IntegrationRetention.ts) runs scrape, PlanetScale and VCS sweeps sequentially on one connection. [Storage metering](../packages/backend-core/src/services/billing/storage-metering.ts) reads unbilled days and records completed charges through its ledger. The [chat relay](../packages/backend-integrations/src/services/integrations/chat-workspace-rows.ts) and [PlanetScale webhook consumer](../packages/backend-integrations/src/services/integrations/planetscale/webhook-events.ts) use database-only services.

When the write count changes, compare distinct sites by table and operation. This pass moved one [Vercel test fixture](../packages/backend-cost/src/services/cost/providers/vercel/fake-vercel-test-support.ts) into the existing test tree and consolidated two identical ClickHouse version updates. All 20 previously unattributed production writes are accounted for. The scanner's scope, scoring rules and thresholds stayed the same.

## Decisions for the remaining original candidates

| Service                   | Decision   | Reason or trigger to revisit                                                                                                                                                                                              |
| ------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AlertMemberNotifier       | Simplified | [Product links](../packages/backend-core/src/services/org/OrgProductService.ts) resolve branding and rebase queued URLs together. The notifier now has seven direct dependencies and reads the product once per delivery. |
| SetupAuditService         | Extracted  | [Configuration reads](../packages/backend-lifecycle/src/services/lifecycle/setup-audit-config.ts) gather named Postgres projections independently of warehouse checks.                                                    |
| ExternalDataSourceService | Extracted  | [Source calls](../packages/backend-integrations/src/services/data-sources/source-caller.ts) share a budget and respect the longest outstanding retry delay for each source across probes, catalog refreshes and queries.  |
| VercelIntegrationService  | Extracted  | [Inventory writes](../packages/backend-integrations/src/services/integrations/vercel/inventory.ts) check the team and lock the connection for both project and deployment updates.                                        |
| CostSyncService           | Keep       | The [provider registry](../packages/backend-cost/src/services/cost/CostSyncService.ts#L200) uses one lease and backoff algorithm.                                                                                         |
| CancellationReportBuilder | Keep       | Specialized readers already gather the evidence. The builder assembles one report.                                                                                                                                        |
| VcsSyncService            | Keep       | The dispatcher shares one installation-disconnect policy across specialized handlers.                                                                                                                                     |
| SecurityFindingSources    | Keep       | The [source adapters](../packages/backend-security/src/services/security/SecurityFindingsService.ts#L289) apply a common unavailable-source policy.                                                                       |
| AlertEvaluation           | Keep       | [Preview and scheduled evaluation](../packages/backend-alerting/src/services/alerts/alert-evaluation.ts#L24) should continue to use the same evaluator.                                                                   |
| OnCallSchedulesService    | Extracted  | [Override queries](../packages/backend-alerting/src/services/alerts/oncall-override-reads.ts) read active overrides separately from capped windows. The schedule service retains its directory cache and rule locks.      |

## Verify each change

Use one independently revertible change per section. Compare the same focused graph and `--graph issues` before and after. Review any new reverse dependency, storage access, cycle or moved write against the actual source. A pair of domains depending on each other does not prove a service cycle.

```bash
bun run --cwd packages/backend-core test src/services/org/{enterprise-sso/EnterpriseSsoService,ApiKeysService,OrgClickHouseRuntimeConfig,OrgClickHouseSettingsService,OrgProductService}.test.ts
bun run --cwd packages/backend-core test src/services/{auth/CliDeviceAuthService,auth/McpOAuthService,billing/BillingOrgService,billing/storage-metering,retention/RetentionService}.test.ts
bun run --cwd packages/backend-core test src/services/warehouse/{WarehouseQueryService,WarehouseQueryService.data-scope,route-resolution}.test.ts
bun run --cwd packages/backend-notifications test src/services/notifications/{AlertDestinationConfig,AlertDestinationDelivery,AlertDestinationHydration,AlertDeliveryDispatch,AlertDeliveryDispatch.providers}.test.ts
bun run --cwd packages/backend-alerting test src/services/alerts/{AlertRulesService,AlertDestinationRevocation,EscalationService,OnCallSchedulesService,SmartAlertsNotifier}.test.ts
bun run --cwd packages/backend-alerting test src/services/alerts/AlertsService.{linear,rules,delivery,google-chat,teams-incidentio,flows,oncall-paging}.test.ts
bun run --cwd packages/backend-alerting test src/services/alerts/{AlertIncidentLifecycle,AlertFlowRunner,AlertFlowsService,AlertFlowBacktestService}.test.ts
bun run --cwd packages/backend-errors test src/services/errors/{InvestigationService,planetscale-webhook-events}.test.ts
bun run --cwd packages/backend-integrations test src/services/data-sources/{ExternalDataSourceService,source-caller}.test.ts
bun run --cwd packages/backend-integrations test src/services/integrations/{ScrapeTargetsService,SourceRemovalService,PlanetScaleConnectionService,PlanetScaleDiscoveryService,PlanetScaleMetricsService,PlanetScaleService,PlanetScaleWebhookService,supabase/scrape-targets}.test.ts
bun run --cwd packages/backend-integrations test src/services/integrations/{SupabaseConnectionService,VercelIntegrationService,IntegrationRetention,ChatWorkspaceService,planetscale-event-retention,scrape-check-retention}.test.ts
bun run --cwd packages/backend-vcs test src/services/vcs/__tests__/VcsWebhookDedupeService.test.ts
bun run --cwd packages/backend-lifecycle test src/services/lifecycle/{OnboardingChecklistService,MembershipRevocationService,OrganizationDeletionService,SetupAuditService,org-erasure,org-erasure-workflow}.test.ts
bun run --cwd apps/api test src/services/{roles/RolesService,support/SupportChannelService}.test.ts
bun run --cwd apps/api test src/routes/v2/{support-channel,onboarding-checklist,onboarding-agent-run,setup-audit,retention}.http.test.ts
bun run --cwd apps/api test src/routes/scraper-internal{,.router}.test.ts src/routes/v2/{alerts.http,retention.http,config-resources.http,alchemy-provider.integration}.test.ts src/workflows/ClickHouseSchemaApplyWorkflow.run.test.ts
bun run --cwd apps/ai test src/mcp/tools/__tests__/{integration-tools,alert-tools}.test.ts
bun run --cwd apps/alerting test src/scheduled.test.ts
bun run --cwd apps/pollers test src/scheduled.test.ts
bun run --cwd packages/domain test src/onboarding-checklist.test.ts
bunx turbo build --filter=@maple-dev/effect-sdk --filter=@maple-dev/alchemy
bun run --cwd apps/api test src/planetscale-webhook-runtime.test.ts
bun run --cwd apps/chat-bot test src/relay
bun run --filter='@maple/backend-*' typecheck
bun run --filter='@maple/backend-*' typecheck:test
bun run playwright install chromium
bun test scripts/effect-audit.test.ts scripts/effect-audit.browser.test.ts
```

Keep the exploratory filters advisory. A service can remain a useful orchestration point even with many dependencies.
