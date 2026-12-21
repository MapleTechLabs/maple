import type { IntegrationInventory } from "@maple/domain/integration-inventory"
import type { AuditAffectedEntity, AuditCategory, AuditSeverity } from "@maple/domain/setup-audit"

export interface AuditEvaluation {
	readonly status: "pass" | "fail"
	/** Human sentence describing the finding. On pass, omitted or an informational note. */
	readonly detail?: string
	readonly affected?: ReadonlyArray<AuditAffectedEntity>
	/** Total affected before capping; defaults to `affected.length`. */
	readonly affectedCount?: number
	/** The tier a tiered-rate check crossed; defaults to the check's own severity. */
	readonly severity?: AuditSeverity
	/** A fix that fits this finding better than the check's generic `fixHint`. */
	readonly fixHint?: string
}

export interface AuditCheck {
	/** Stable, human-readable id — `CFG-ALERT-03`. Doubles as the wire identifier. */
	readonly id: string
	readonly category: AuditCategory
	readonly title: string
	readonly severity: AuditSeverity
	/** When true and `inputs.warehouse` is undefined, the runner emits `skip` without evaluating. */
	readonly needsWarehouse?: boolean
	readonly fixHint: string
	readonly evaluate: (inputs: SetupAuditInputs) => AuditEvaluation
}

// Inputs are flat readonly structs of exactly the fields the checks read, never Drizzle row types or
// ClickHouse row shapes. That boundary is what keeps this module driver-free and its tests infra-free.

export interface AuditAlertRule {
	readonly id: string
	readonly name: string
	readonly enabled: boolean
	readonly destinationIds: ReadonlyArray<string>
	/** Escalation chains the rule's tiers start; a chain pages on-call people on its own. */
	readonly escalationChainIds: ReadonlyArray<string>
	readonly windowMinutes: number
	/** Effective minutes between checks: picked, derived from the window, or slowed by the scheduler. */
	readonly evaluationIntervalMinutes: number
	/** Heartbeat stamped when the scheduler claims the rule, so it advances once per interval. */
	readonly lastScheduledAt: number | null
	readonly createdAt: number
}

export interface AuditAlertRuleState {
	readonly ruleId: string
	readonly lastEvaluatedAt: number | null
	readonly lastError: string | null
}

export interface AuditAlertDestination {
	readonly id: string
	readonly name: string
	readonly enabled: boolean
	readonly lastTestError: string | null
	/** Terminal delivery failures in a row; any successful delivery resets it. */
	readonly consecutiveFailures: number
	/** Set when Maple turned the destination off after repeated failures (or its last recipient left). */
	readonly disabledAt: number | null
	readonly disabledReason: string | null
}

export interface AuditAttributeMapping {
	readonly id: string
	readonly name: string
	readonly enabled: boolean
	readonly sourceContext: string
	readonly sourceKey: string
	readonly targetKey: string
	/** `copy` keeps the source key on the span; `move` deletes it once the target is written. */
	readonly operation: string
	/** Epoch ms of the last change; spans stored before it predate the current rule. */
	readonly updatedAt: number
}

export interface ConfigAuditInputs {
	/**
	 * Whether the org has ever received telemetry; gates the whole report. `absent` short-circuits to
	 * `no_data`; `unavailable` (the warehouse could not answer) runs the config checks only.
	 */
	readonly telemetry: "present" | "absent" | "unavailable"
	readonly alertRules: ReadonlyArray<AuditAlertRule>
	readonly alertRuleStates: ReadonlyArray<AuditAlertRuleState>
	readonly alertDestinations: ReadonlyArray<AuditAlertDestination>
	/** Missing row means Maple defaults: enabled, but with no destinations. */
	readonly errorNotificationPolicy: {
		readonly enabled: boolean
		readonly destinationIds: ReadonlyArray<string>
	} | null
	/** Missing row means enabled — the detector is zero-config. */
	readonly anomalyDetector: { readonly enabled: boolean } | null
	readonly dashboardCount: number
	/** Missing row means no sampling (ratio 1). */
	readonly samplingPolicy: {
		readonly traceSampleRatio: number
		readonly alwaysKeepErrorSpans: boolean
		readonly alwaysKeepSlowSpansMs: number | null
	} | null
	readonly attributeMappings: ReadonlyArray<AuditAttributeMapping>
	/** Null when the org is on managed Tinybird rather than BYO ClickHouse. */
	readonly clickhouse: {
		readonly syncStatus: string
		readonly lastSyncError: string | null
		readonly schemaVersion: string | null
		readonly expectedSchemaVersion: string
	} | null
	readonly integrations: ReadonlyArray<{ readonly provider: string; readonly revokedAt: number | null }>
	readonly cloudflareAnalytics: ReadonlyArray<{
		readonly settingsJson?: string | null
		readonly dataset: string
		readonly zoneName: string | null
		readonly lastSuccessAt: number | null
		readonly lastErrorAt: number | null
		readonly lastError: string | null
	}>
	readonly vcsRepositories: ReadonlyArray<{
		readonly id: string
		readonly fullName: string
		readonly syncStatus: string
		readonly lastSyncError: string | null
	}>
	readonly scrapeTargets: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly enabled: boolean
		readonly lastScrapeError: string | null
	}>
	readonly openRecommendationCount: number
	/**
	 * Every connected integration with its derived health (`buildIntegrationInventory`), for the
	 * providers the narrower inputs above do not cover. Absent when it could not be read.
	 */
	readonly integrationInventory?: IntegrationInventory
}

export interface AuditAttributeKey {
	/** `span` | `resource` | `log` | `metric`. */
	readonly scope: string
	readonly key: string
	readonly usageCount: number
}

export interface AuditServiceUsage {
	readonly serviceName: string
	readonly logCount: number
	readonly traceCount: number
	readonly metricCount: number
}

export interface AuditSpanProfile {
	readonly serviceName: string
	readonly spanCount: number
	readonly errorCount: number
	readonly serverCount: number
	readonly consumerCount: number
	readonly noEnvCount: number
	readonly spanNameCount: number
	readonly badStatusCodes: ReadonlyArray<string>
	readonly badSpanKinds: ReadonlyArray<string>
	/** The busiest root span that is not Server/Consumer, and its kind, when there is one. */
	readonly rootSpanName?: string
	readonly rootSpanKind?: string
}

export interface AuditLogCorrelation {
	readonly serviceName: string
	readonly logCount: number
	readonly uncorrelatedCount: number
	readonly errorLogCount: number
	readonly uncorrelatedErrorCount: number
	/** Raw prefix of the commonest log body without trace context; redacted before it is shown. */
	readonly topUncorrelatedMessage?: string
	/** Non-standard severity texts seen with a valid OTel `SeverityNumber` (1-24), and without one. */
	readonly numberedOddSeverities?: ReadonlyArray<string>
	readonly unnumberedOddSeverities?: ReadonlyArray<string>
}

/** What the rollups say about one traced service, for telling who can fix its telemetry. */
export interface AuditServiceIdentity {
	readonly serviceName: string
	/** Non-empty `service.namespace` values. */
	readonly namespaces: ReadonlyArray<string>
	/** Non-empty deployment environments. */
	readonly environments: ReadonlyArray<string>
	/** Non-empty `telemetry.sdk.language` values. */
	readonly sdkLanguages: ReadonlyArray<string>
}

export type AuditServiceOrigin = "maple" | "client" | "preview" | "app"

export interface AuditMetricLabelSeries {
	readonly attributeKey: string
	readonly serviceName: string
	readonly metricName: string
	readonly valueCardinality: number
}

export interface AuditSpanNameTemplates {
	readonly serviceName: string
	readonly rawNameCount: number
	/** Distinct names once UUIDs, hex runs, `prefix_<id>`s and digit runs are templated out. */
	readonly templateCount: number
	/** Raw names behind the busiest template, and up to three of them. */
	readonly topTemplateNameCount: number
	readonly exampleNames: ReadonlyArray<string>
}

export interface AuditServiceResourceKeys {
	readonly serviceName: string
	/** The resource keys seen on any of the service's entry spans. */
	readonly keys: ReadonlyArray<string>
}

/**
 * Telemetry-derived inputs. `undefined` on `SetupAuditInputs` means the warehouse was unreachable and
 * every `needsWarehouse` check skips.
 *
 * THE SEAM: new warehouse checks extend this interface and the fetcher in SetupAuditService; the check
 * bodies below stay pure.
 */
export interface WarehouseAuditInputs {
	readonly lookbackHours: number
	/** Every attribute key observed over the lookback window, tagged with its scope. */
	readonly attributeKeys: ReadonlyArray<AuditAttributeKey>
	/** Per-service signal volumes — the answer to "what is this service actually sending". */
	readonly serviceUsage: ReadonlyArray<AuditServiceUsage>
	readonly spanShape: ReadonlyArray<AuditSpanProfile>
	readonly logSeverity: ReadonlyArray<{
		readonly serviceName: string
		readonly severityText: string
		readonly logCount: number
	}>
	readonly metricLabels: ReadonlyArray<{
		readonly attributeKey: string
		readonly valueCardinality: number
	}>
	readonly peerValues: ReadonlyArray<{
		readonly attributeKey: string
		readonly attributeValue: string
		readonly usageCount: number
	}>
	/** Database calls per namespace, as the service map keys its database nodes. */
	readonly dbEdges: ReadonlyArray<{
		readonly serviceName: string
		readonly dbSystem: string
		/** Empty, the `hyperdrive` sentinel and host fallbacks included. */
		readonly dbNamespace: string
		readonly callCount: number
	}>
	/** Log correlation is sampled over a shorter window than the rest — see `logCorrelationHours`. */
	readonly logCorrelation: ReadonlyArray<AuditLogCorrelation>
	readonly logCorrelationHours: number
	/** Identity of each traced service; classifies Maple-written and client services. */
	readonly services: ReadonlyArray<AuditServiceIdentity>
	/** Top values of the invented resource keys present (see `inventedResourceKeys`). */
	readonly resourceKeySamples: ReadonlyArray<{
		readonly key: string
		readonly value: string
		readonly usageCount: number
	}>
	/**
	 * Services seen emitting each invented resource key, from a short recent window. `duplicateOf`
	 * names a semconv key the same service already sends with the same value.
	 */
	readonly resourceKeyServices: ReadonlyArray<{
		readonly key: string
		readonly serviceName: string
		readonly duplicateOf?: string
	}>
	/** Service and span name behind each sensitive-looking span key (see `sensitiveSpanKeys`). */
	readonly sensitiveKeyEmitters?: ReadonlyArray<{
		readonly key: string
		readonly serviceName: string
		readonly spanName: string
	}>
	/**
	 * Per-metric cardinality of each label the rollup flagged (see `explodedMetricLabels`), from
	 * a short recent window. Absent when that read failed, and MET-01 falls back to the rollup.
	 */
	readonly metricLabelSeries?: ReadonlyArray<AuditMetricLabelSeries>
	/** Labels the per-metric read saw at all (any service, Maple's included); absent with the read. */
	readonly metricLabelsMeasured?: ReadonlyArray<string>
	/** Distinct span names against ID-free templates, per service. Absent when the read failed. */
	readonly spanNameTemplates?: ReadonlyArray<AuditSpanNameTemplates>
	/** Release resource keys each traced service sets. Absent when the read failed. */
	readonly serviceResourceKeys?: ReadonlyArray<AuditServiceResourceKeys>
	/**
	 * Trace-completeness samples. These come from a short, lagged window and (on high-volume orgs) a
	 * fraction of traces, so they are rates to reason about — never exact counts.
	 */
	readonly traceCompleteness: TraceCompletenessInputs | undefined
}

export interface TraceCompletenessInputs {
	/** Length of the sampled window, in minutes. */
	readonly windowMinutes: number
	/** 1 = every trace examined; N = one in N. */
	readonly traceSampleModulus: number
	readonly orphans: ReadonlyArray<{
		readonly serviceName: string
		readonly childCount: number
		readonly orphanCount: number
		/** Orphans inside sampling-marked traces, where a missing parent is expected. */
		readonly sampledOrphanCount: number
		/** Unsampled orphans in traces with no root in the org: the caller is outside it. */
		readonly externalParentCount: number
		readonly sampleTraceIds: ReadonlyArray<string>
	}>
	readonly rootless: ReadonlyArray<{
		readonly entryService: string
		readonly traceCount: number
		readonly rootlessCount: number
		readonly sampledRootlessCount: number
		/** Unsampled rootless traces entered by a Server/Consumer span carrying an outside parent. */
		readonly externalParentCount: number
		/** Org-wide totals, the same on every row; they include services past the row cap. */
		readonly orgTraceCount: number
		readonly orgRootlessCount: number
		readonly orgSampledRootlessCount: number
		readonly orgExternalParentCount: number
	}>
	/** The routes a sample of external-parent traces entered by, busiest first. */
	readonly inboundRoutes: ReadonlyArray<{
		readonly serviceName: string
		readonly route: string
		readonly traceCount: number
	}>
}

export interface SetupAuditInputs {
	readonly now: number
	readonly config: ConfigAuditInputs
	readonly warehouse: WarehouseAuditInputs | undefined
}
