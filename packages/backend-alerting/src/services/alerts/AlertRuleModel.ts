import { createHash } from "node:crypto"
import {
	alertQueryLimits,
	alertRuleIntervalMinutes,
	alertWindowBucketSeconds,
	canonicalJSON,
} from "@maple/query-engine"
import {
	CompiledAlertQueryPlan,
	QueryEngineAlertReducer,
	QueryEngineNoDataBehavior,
	type QueryEngineSampleCountStrategy,
	QuerySpec,
} from "@maple/domain/query-engine"
import { buildTimeseriesQuerySpec, resolveGroupBy } from "@maple/query-engine/query-builder"
import { prepareRawSql, type AlertBucketSource } from "@maple/query-engine/runtime"
import {
	AlertComparator as AlertComparatorSchema,
	AlertDestinationDocument,
	type AlertEvaluationErrorKind,
	AlertEvaluationIntervalMinutes,
	AlertGroupBy as AlertGroupBySchema,
	AlertNotificationTemplate,
	AlertRuleDocument,
	AlertRuleStoredConfigInvalidError,
	AlertSignalType as AlertSignalTypeSchema,
	AlertThresholds as AlertThresholdsSchema,
	AlertValidationError,
	alertThresholdLegacyFields,
	legacyAlertThreshold,
	sortAlertThresholds,
	QueryBuilderQueryDraftSchema,
	UNGROUPED_GROUP_KEY,
	UserId,
	type AlertComparator,
	type AlertDestinationId,
	type AlertGroupBy,
	type AlertRuleId,
	type AlertRuleUpsertRequest,
	type AlertSeverity,
	type AlertSignalType,
	type AlertThresholds,
	type AnomalySignalType,
	type QueryBuilderQueryDraftPayload,
	type OrgId,
	isManagedSignalType,
	type ManagedSignalType,
} from "@maple/domain/http"
import { AuditDetectionFilters } from "@maple/domain/audit-trail"
import { StoredCostBudget } from "@maple/domain/cost-budget"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertRules, type AlertRuleRow } from "@maple/db/tables"
import {
	DateTime,
	Array as Arr,
	Effect,
	Match,
	Number as Num,
	Option,
	Order,
	Result,
	Schema,
	String as Str,
} from "effect"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import { anyTierRouted, validateBreachWindow, validateThresholds } from "./alert-thresholds"
import { ANOMALY_RULE_DEFAULTS, anomalySeverityCode, isDefaultAnomalyScope } from "./anomaly/anomaly-rule"

const StringArraySchema = Schema.Array(Schema.String)

type StoredJsonColumn =
	| "serviceNamesJson"
	| "excludeServiceNamesJson"
	| "environmentsJson"
	| "tagsJson"
	| "destinationIdsJson"
	| "thresholdsJson"
	| "auditFiltersJson"
	| "costBudgetJson"

/**
 * An `alert_rules` row with its schema-typed jsonb columns read as `unknown`. The model
 * decodes them itself, so a malformed stored value is `AlertRuleStoredConfigInvalidError`.
 */
export type StoredAlertRuleRow = Omit<AlertRuleRow, StoredJsonColumn> & {
	readonly [K in StoredJsonColumn]: unknown
}

/** Reads and writes leave JSON decoding to the model, including UPDATE RETURNING. */
export const storedAlertRuleColumns = ($: PG.ColumnAccessor<typeof AlertRules.columns>) => ({
	...$,
	serviceNamesJson: PG.undecoded($.serviceNamesJson),
	excludeServiceNamesJson: PG.undecoded($.excludeServiceNamesJson),
	environmentsJson: PG.undecoded($.environmentsJson),
	tagsJson: PG.undecoded($.tagsJson),
	destinationIdsJson: PG.undecoded($.destinationIdsJson),
	thresholdsJson: PG.undecoded($.thresholdsJson),
	// Undecoded so one detection with filters this build cannot read fails alone.
	auditFiltersJson: PG.undecoded($.auditFiltersJson),
	// Undecoded for the same reason: one budget this build cannot read fails alone.
	costBudgetJson: PG.undecoded($.costBudgetJson),
})

export const selectStoredAlertRules = () => PG.from(AlertRules).select(storedAlertRuleColumns)
const DestinationIdArraySchema = Schema.Array(AlertDestinationDocument.fields.id)
const AlertGroupByFromJson = Schema.fromJsonString(AlertGroupBySchema)

const decodeAlertRuleIdSync = Schema.decodeUnknownSync(AlertRuleDocument.fields.id)
const decodeQuerySpecSync = Schema.decodeUnknownSync(QuerySpec)
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(AlertDestinationDocument.fields.createdAt)
const decodeAlertSignalTypeSync = Schema.decodeUnknownSync(AlertSignalTypeSchema)
const decodeAlertComparatorSync = Schema.decodeUnknownSync(AlertComparatorSchema)
const decodeQueryEngineAlertReducerSync = Schema.decodeUnknownSync(QueryEngineAlertReducer)
const decodeNoDataBehaviorSync = Schema.decodeUnknownSync(QueryEngineNoDataBehavior)
const decodeUserIdSync = Schema.decodeUnknownSync(UserId)
const decodeEvaluationIntervalSync = Schema.decodeUnknownSync(Schema.NullOr(AlertEvaluationIntervalMinutes))

export interface NormalizedRule {
	readonly id: AlertRuleId
	readonly name: string
	readonly notificationTemplate: AlertNotificationTemplate | null
	readonly enabled: boolean
	/** Severity tiers, lowest first. The four single-threshold fields below derive from them. */
	readonly thresholds: AlertThresholds
	/** Highest tier's severity. */
	readonly severity: AlertSeverity
	readonly serviceName: string | null
	readonly serviceNames: ReadonlyArray<string>
	readonly excludeServiceNames: ReadonlyArray<string>
	readonly environments: ReadonlyArray<string>
	/** Anomaly rules only: detector signals in scope; empty is every signal. */
	readonly anomalySignals: ReadonlyArray<AnomalySignalType>
	/** Audit detections only: which events the rule counts; empty is every event. */
	readonly auditFilters: AuditDetectionFilters
	/** Audit detections only: events that arrived before this do not count; null counts the whole window. */
	readonly auditCountFrom: number | null
	/** Cost budgets only: what the rule measures; null on every other rule. */
	readonly costBudget: StoredCostBudget | null
	readonly tags: ReadonlyArray<string>
	readonly groupBy: AlertGroupBy | null
	readonly signalType: AlertSignalType
	readonly comparator: AlertComparator
	readonly threshold: number
	readonly thresholdUpper: number | null
	readonly windowMinutes: number
	/** The author's check interval; null derives it from the window. */
	readonly evaluationIntervalMinutes: AlertEvaluationIntervalMinutes | null
	/** The scheduler's slowdown after repeated query timeouts; null until then, cleared by an edit. */
	readonly slowedIntervalMinutes: AlertEvaluationIntervalMinutes | null
	readonly minimumSampleCount: number
	readonly consecutiveBreachesRequired: number
	/** M in "N of the last M checks"; null is N in a row. */
	readonly breachesOutOf: number | null
	readonly consecutiveHealthyRequired: number
	readonly renotifyIntervalMinutes: number
	readonly apdexThresholdMs: number | null
	readonly queryBuilderDraft: QueryBuilderQueryDraftPayload | null
	readonly rawQuerySql: string | null
	readonly rawQueryReducer: QueryEngineAlertReducer | null
	readonly alertOnNoData: boolean
	readonly destinationIds: ReadonlyArray<AlertDestinationId>
	readonly compiledPlan: CompiledAlertQueryPlan
	readonly createdAt: number
	readonly updatedAt: number
}

export interface RuleEvaluationState {
	readonly error: string | null
	readonly errorKind: AlertEvaluationErrorKind | null
	readonly evaluatedAt: number | null
}

export const normalizedRuleToDocument = (
	rule: NormalizedRule,
	options: {
		readonly notes: string | null
		readonly userId: UserId
		readonly timestamp: number
		readonly txid?: AlertRuleDocument["txid"]
	},
): AlertRuleDocument => {
	const timestamp = decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(options.timestamp)))
	return new AlertRuleDocument({
		id: rule.id,
		name: rule.name,
		notes: options.notes,
		notificationTemplate: rule.notificationTemplate,
		enabled: rule.enabled,
		severity: rule.severity,
		thresholds: rule.thresholds,
		serviceNames: [...rule.serviceNames],
		excludeServiceNames: [...rule.excludeServiceNames],
		environments: [...rule.environments],
		...(rule.signalType === "anomaly" ? { anomalySignals: [...rule.anomalySignals] } : undefined),
		tags: [...rule.tags],
		groupBy: rule.groupBy,
		signalType: rule.signalType,
		comparator: rule.comparator,
		threshold: rule.threshold,
		thresholdUpper: rule.thresholdUpper,
		windowMinutes: rule.windowMinutes,
		evaluationIntervalMinutes: rule.evaluationIntervalMinutes,
		minimumSampleCount: rule.minimumSampleCount,
		consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
		breachesOutOf: rule.breachesOutOf,
		consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
		renotifyIntervalMinutes: rule.renotifyIntervalMinutes,
		apdexThresholdMs: rule.apdexThresholdMs,
		queryBuilderDraft: rule.queryBuilderDraft,
		rawQuerySql: rule.rawQuerySql,
		rawQueryReducer: rule.rawQueryReducer,
		destinationIds: [...rule.destinationIds],
		noDataBehavior: rule.compiledPlan.noDataBehavior,
		lastEvaluationError: null,
		lastEvaluationErrorKind: null,
		slowedIntervalMinutes: rule.slowedIntervalMinutes,
		slowedAt: null,
		lastEvaluatedAt: null,
		lastScheduledAt: null,
		createdAt: timestamp,
		updatedAt: timestamp,
		createdBy: options.userId,
		updatedBy: options.userId,
		...(!(options.txid === undefined) ? { txid: options.txid } : undefined),
	})
}

export const normalizeOptionalString = (value: string | null | undefined) => {
	const trimmed = value == null ? undefined : Str.trim(value)
	return trimmed && trimmed.length > 0 ? trimmed : null
}

export const makeAlertValidationError = (
	message: string,
	details: ReadonlyArray<string> = [],
	cause?: unknown,
) =>
	new AlertValidationError({
		message,
		details,
		...(!(cause === undefined) ? { cause } : undefined),
	})

// The details ride in the message too, for callers that show only `error.message`.
const invalidRuleError = (details: ReadonlyArray<string>) =>
	makeAlertValidationError(`Invalid alert rule: ${Arr.join(details, "; ")}`, details)

const normalizeTags = (tags: ReadonlyArray<string> | undefined): ReadonlyArray<string> => {
	if (!tags || tags.length === 0) return []
	return Arr.dedupe(
		Arr.filter(
			Arr.map(tags, (tag) => Str.toLowerCase(Str.trim(tag))),
			(tag) => tag.length > 0,
		),
	)
}

const planGroupingTokens = (plan: CompiledAlertQueryPlan): ReadonlyArray<string> | null => {
	if (plan.kind !== "spec" || plan.query == null || plan.query.kind !== "timeseries") return null
	const groupBy = plan.query.groupBy
	if (groupBy == null || groupBy.length === 0 || groupBy.includes("none")) return null
	return groupBy
}

/** Why the generic rule APIs refuse a rule another resource owns. */
export const managedRuleMessage = (signalType: ManagedSignalType): string =>
	Match.value(signalType).pipe(
		Match.when(
			"uptime",
			() => "uptime rules belong to an uptime monitor; create, edit or delete the monitor instead",
		),
		Match.when(
			"slo_burn_rate",
			() => "slo_burn_rate rules belong to an SLO; create, edit or delete the SLO instead",
		),
		Match.when(
			"audit",
			() =>
				"audit rules belong to an audit log detection; create, edit or delete the detection in the Security hub instead",
		),
		Match.when(
			"cost_budget",
			() =>
				"cost_budget rules belong to a cost budget; create, edit or delete the budget on the Cost page instead",
		),
		Match.when(
			"smart_alert",
			() =>
				"smart_alert rules belong to Maple AI Alerts; manage its destinations in Maple AI Alerts settings instead",
		),
		Match.exhaustive,
	)

/**
 * The stored plan of every queryless rule (`uptime`, `slo_burn_rate`, `audit`, `cost_budget`,
 * `anomaly`): the evaluator reads the owning resource or the anomaly detector's incidents instead.
 */
export const MANAGED_RULE_PLAN = new CompiledAlertQueryPlan({
	kind: "spec",
	query: null,
	rawSql: null,
	reducer: "identity",
	sampleCountStrategy: null,
	noDataBehavior: "skip",
})

/** What an uptime rule observes: a down monitor, and an HTTPS certificate inside its warning window. */
export const UPTIME_OBSERVED_VALUE = { down: 1, certificateExpiring: 0.5, healthy: 0 } as const

/**
 * The `alert_rules` columns of a monitor's backing rule: down (1) is critical, an expiring
 * certificate (0.5) a warning; one check opens and one healthy check resolves. Scoped to the
 * monitor's service so links follow it.
 */
export const uptimeRuleFields = (monitor: {
	readonly name: string
	readonly serviceName: string | null
	readonly enabled: boolean
	readonly destinationIds: ReadonlyArray<AlertDestinationId>
}) => {
	const thresholds: AlertThresholds = [
		{
			severity: "warning",
			value: UPTIME_OBSERVED_VALUE.certificateExpiring,
			upper: null,
			recoveryValue: null,
			destinationIds: [...monitor.destinationIds],
		},
		{
			severity: "critical",
			value: UPTIME_OBSERVED_VALUE.down,
			upper: null,
			recoveryValue: null,
			destinationIds: [...monitor.destinationIds],
		},
	]
	return {
		name: monitor.name,
		notes: null,
		notificationTemplateJson: null,
		enabled: monitor.enabled,
		severity: "critical",
		serviceNamesJson: monitor.serviceName === null ? null : [monitor.serviceName],
		excludeServiceNamesJson: null,
		environmentsJson: null,
		anomalySignalsJson: null,
		tagsJson: null,
		groupBy: null,
		signalType: "uptime",
		comparator: "gte",
		threshold: UPTIME_OBSERVED_VALUE.certificateExpiring,
		thresholdUpper: null,
		thresholdsJson: thresholds,
		windowMinutes: 1,
		evaluationIntervalMinutes: 1,
		slowedIntervalMinutes: null,
		slowedAt: null,
		minimumSampleCount: 0,
		consecutiveBreachesRequired: 1,
		breachesOutOf: null,
		consecutiveHealthyRequired: 1,
		renotifyIntervalMinutes: 30,
		apdexThresholdMs: null,
		queryBuilderDraftJson: null,
		rawQuerySql: null,
		destinationIdsJson: [...monitor.destinationIds],
		querySpecJson: null,
		reducer: MANAGED_RULE_PLAN.reducer,
		sampleCountStrategy: null,
		noDataBehavior: MANAGED_RULE_PLAN.noDataBehavior,
	} as const
}

export const isGroupedPlan = (plan: CompiledAlertQueryPlan): boolean =>
	plan.kind === "raw_sql" || planGroupingTokens(plan) != null

/**
 * A rule with a group-by that alerts on no data expects each group it has seen to keep
 * reporting. Raw SQL is not one: its rows are whatever the query returns, so it alerts
 * only when the whole result is empty.
 */
export const tracksAbsentGroups = (plan: CompiledAlertQueryPlan): boolean =>
	plan.noDataBehavior === "alert" && planGroupingTokens(plan) != null

/**
 * Translate a group key from the query engine's vocabulary into storage's.
 *
 * The engine emits a generic `"all"` for an ungrouped result; storage, the wire
 * and the UI all spell that `UNGROUPED_GROUP_KEY` (`"__total__"`). The two must
 * not be conflated — an `alert_rule_states` row keyed `"all"` is invisible to
 * every reader — and the translation was previously open-coded at each of the
 * three sites that needed it (scheduler evaluation, preview series, preview's
 * empty-range seed), which is exactly the shape of bug that survives review.
 *
 * `evaluateRule` and `previewRule` are the only boundaries; everything
 * downstream of them is already in storage vocabulary.
 */
export const toStorageGroupKey = (plan: CompiledAlertQueryPlan, engineGroupKey: string): string =>
	isGroupedPlan(plan) ? storableGroupKey(engineGroupKey) : UNGROUPED_GROUP_KEY

/** At four bytes a character this still fits a Postgres index row (2,704 bytes) beside the org and rule ids. */
const MAX_GROUP_KEY_LENGTH = 512

/**
 * Group values are telemetry, so one can be a whole error message. A key over the limit fails every
 * state write of its rule: keep its start, and a digest that tells it from others that begin alike.
 */
const storableGroupKey = (groupKey: string): string => {
	if (groupKey.length <= MAX_GROUP_KEY_LENGTH) return groupKey
	const suffix = `… ${Str.slice(0, 16)(createHash("sha256").update(groupKey).digest("hex"))}`
	const start = Str.slice(0, Num.subtract(MAX_GROUP_KEY_LENGTH, suffix.length))(groupKey)
	// The cut can land inside a character; Postgres refuses the half that is left.
	return `${Str.replace(/[\uD800-\uDBFF]$/, "")(start)}${suffix}`
}

/** The scheduler lane a rule runs in: `long_query` for raw SQL allowed more than the 1-minute time limit. */
export type AlertSchedulerLane = "standard" | "long_query"

export const alertSchedulerLaneOf = (
	row: Pick<
		StoredAlertRuleRow,
		"signalType" | "windowMinutes" | "evaluationIntervalMinutes" | "slowedIntervalMinutes"
	>,
): AlertSchedulerLane =>
	row.signalType === "raw_query" &&
	alertQueryLimits(alertRuleIntervalMinutes(row)).timeSeconds > alertQueryLimits(1).timeSeconds
		? "long_query"
		: "standard"

export const planEvaluateSource = (
	plan: CompiledAlertQueryPlan,
	rule: Parameters<typeof alertRuleIntervalMinutes>[0],
): Effect.Effect<AlertBucketSource, AlertValidationError> => {
	if (plan.kind === "raw_sql") {
		if (plan.rawSql == null) {
			return Effect.fail(makeAlertValidationError("Compiled alert plan is missing its SQL query"))
		}
		return Effect.succeed({
			kind: "raw_sql",
			sql: plan.rawSql,
			windowMinutes: rule.windowMinutes,
			intervalMinutes: alertRuleIntervalMinutes(rule),
		})
	}
	if (plan.query == null || plan.sampleCountStrategy == null) {
		return Effect.fail(makeAlertValidationError("Compiled alert plan is missing its query spec"))
	}
	return Effect.succeed({ kind: "spec", query: plan.query })
}

/**
 * A multi-service rule is N independent single-service rules that happen to
 * share a threshold and a destination list: the scheduler evaluates each
 * service on its own and keys the results by service name.
 *
 * That explosion was open-coded three times — the scheduler tick, `testRule`
 * and `previewRule` — each re-deriving the per-service plan the same way and
 * each free to drift. The preview's whole promise is that it shows what the
 * scheduler will do, so it must not be *mirroring* the scheduler's rule shape;
 * it must be building the same one.
 *
 * Returns one entry per service in `serviceNames`, each already carrying its
 * own compiled plan and the group key its outcomes are stored under. Callers
 * keep their own concurrency for the evaluation itself — compiling is pure.
 */
export const perServiceRules = (
	rule: NormalizedRule,
): Effect.Effect<
	ReadonlyArray<{ readonly groupKey: string; readonly rule: NormalizedRule }>,
	AlertValidationError
> =>
	Effect.forEach(rule.serviceNames, (serviceName) =>
		compileRulePlan({ ...rule, serviceName }).pipe(
			Effect.map((compiledPlan) => ({
				groupKey: serviceName,
				rule: { ...rule, serviceName, compiledPlan },
			})),
		),
	)

export const compileRulePlan = Effect.fn("AlertRuleModel.compileRulePlan")(function* (rule: {
	readonly signalType: AlertSignalType
	readonly serviceName: string | null
	readonly environments: ReadonlyArray<string>
	readonly apdexThresholdMs: number | null
	readonly queryBuilderDraft: QueryBuilderQueryDraftPayload | null
	readonly rawQuerySql: string | null
	readonly rawQueryReducer: QueryEngineAlertReducer | null
	readonly comparator: AlertComparator
	readonly windowMinutes: number
	readonly groupBy: AlertGroupBy | null
	readonly alertOnNoData: boolean
}): Effect.fn.Return<CompiledAlertQueryPlan, AlertValidationError> {
	const bucketSeconds = alertWindowBucketSeconds(rule.windowMinutes)
	const envFilter = rule.environments.length > 0 ? { environments: rule.environments } : {}
	const baseTraceFilters = {
		...(!(rule.serviceName == null) ? { serviceName: rule.serviceName } : undefined),
		...envFilter,
	}

	// An explicit alert-on-no-data wins: a low-throughput rule reads an empty window
	// as zero, but a minimum sample count then skips it instead of breaching.
	const noDataBehavior: QueryEngineNoDataBehavior = rule.alertOnNoData
		? "alert"
		: rule.signalType === "throughput" && ["lt", "lte"].includes(rule.comparator)
			? "zero"
			: "skip"
	const traceSignalMetrics: Record<string, string> = {
		error_rate: "error_rate",
		p95_latency: "p95_duration",
		p99_latency: "p99_duration",
		throughput: "count",
		apdex: "apdex",
	} satisfies Record<string, string>

	// Only trace rules resolve `rule.groupBy`; builder rules carry their group-by in the draft.
	const resolveRuleGroupBy = (): Effect.Effect<
		{
			readonly tokens: ReadonlyArray<string>
			readonly attributeKeys: ReadonlyArray<string>
			readonly resourceAttributeKey: string | undefined
		} | null,
		AlertValidationError
	> => {
		if (rule.groupBy == null || rule.groupBy.length === 0) return Effect.succeed(null)
		const resolved = resolveGroupBy("traces", rule.groupBy)
		if (resolved.warnings.length > 0) {
			return Effect.fail(
				makeAlertValidationError("Invalid groupBy for traces alert", [...resolved.warnings]),
			)
		}
		if (resolved.tokens.length === 0) {
			return Effect.fail(
				makeAlertValidationError("groupBy did not resolve to any usable dimension for traces"),
			)
		}
		// The traces spec groups by one resource key.
		if (resolved.resourceAttributeKeys.length > 1) {
			return Effect.fail(
				makeAlertValidationError("groupBy supports a single resource.* key for traces alerts"),
			)
		}
		return Effect.succeed({
			tokens: resolved.tokens,
			attributeKeys: resolved.attributeKeys,
			resourceAttributeKey: resolved.resourceAttributeKeys[0],
		})
	}

	let query: QuerySpec
	let sampleCountStrategy: QueryEngineSampleCountStrategy
	const traceMetric = traceSignalMetrics[rule.signalType]
	if (traceMetric) {
		const groupResolved = yield* resolveRuleGroupBy()
		const filters: Record<string, unknown> = {
			...baseTraceFilters,
			// Despite its name this selects entry spans (Server and Consumer kinds, plus
			// parentless spans), so a worker or cron service with no Server span is measured.
			rootSpansOnly: true,
		} satisfies Record<string, unknown>
		if (groupResolved && groupResolved.attributeKeys.length > 0) {
			filters.groupByAttributeKeys = [...groupResolved.attributeKeys]
		}
		if (groupResolved?.resourceAttributeKey !== undefined) {
			filters.groupByResourceAttributeKey = groupResolved.resourceAttributeKey
		}
		query = decodeQuerySpecSync({
			kind: "timeseries",
			source: "traces",
			metric: traceMetric,
			groupBy: groupResolved ? [...groupResolved.tokens] : ["none"],
			bucketSeconds,
			...(rule.signalType === "apdex" ? { apdexThresholdMs: rule.apdexThresholdMs ?? 500 } : undefined),
			filters,
		})
		sampleCountStrategy = "trace_count"
	} else if (rule.signalType === "builder_query") {
		if (rule.queryBuilderDraft == null) {
			return yield* makeAlertValidationError("builder_query alerts require a queryBuilderDraft")
		}
		const built = buildTimeseriesQuerySpec(rule.queryBuilderDraft)
		if (built.error != null || built.query == null) {
			return yield* makeAlertValidationError(built.error ?? "Failed to build query builder spec", [
				...built.warnings,
			])
		}
		// A chart's top-N cap would hide the groups an alert has to see, so a rule evaluates them all.
		query = decodeQuerySpecSync({ ...built.query, bucketSeconds, seriesLimit: undefined })
		sampleCountStrategy = Match.value(rule.queryBuilderDraft.dataSource).pipe(
			Match.when("logs", (): QueryEngineSampleCountStrategy => "log_count"),
			Match.when("metrics", (): QueryEngineSampleCountStrategy => "metric_data_points"),
			Match.when("product_events", (): QueryEngineSampleCountStrategy => "product_event_count"),
			Match.when("traces", (): QueryEngineSampleCountStrategy => "trace_count"),
			Match.exhaustive,
		)
	} else if (rule.signalType === "raw_query") {
		const sql = Str.trim(rule.rawQuerySql ?? "")
		if (sql.length === 0) {
			return yield* makeAlertValidationError("raw_query alerts require rawQuerySql")
		}
		if (!Str.includes("$__orgFilter")(sql)) {
			return yield* makeAlertValidationError(
				"raw_query SQL must reference $__orgFilter for org scoping",
			)
		}
		return new CompiledAlertQueryPlan({
			kind: "raw_sql",
			query: null,
			rawSql: sql,
			reducer: rule.rawQueryReducer ?? "identity",
			sampleCountStrategy: null,
			noDataBehavior,
		})
	} else if (rule.signalType === "anomaly") {
		return MANAGED_RULE_PLAN
	} else if (isManagedSignalType(rule.signalType)) {
		return yield* makeAlertValidationError(managedRuleMessage(rule.signalType))
	} else {
		return yield* makeAlertValidationError(`Unsupported signal type: ${rule.signalType}`)
	}

	return new CompiledAlertQueryPlan({
		kind: "spec",
		query,
		rawSql: null,
		reducer: "identity",
		sampleCountStrategy,
		noDataBehavior,
	})
})

const decodePhaseQuery = Schema.decodeUnknownOption(QuerySpec)
const isServiceList = Schema.is(StringArraySchema)

/** Match the input to the tick's bucket memo, before reducers and thresholds.
 * Invalid plans keep their own phase so normalization can report the error per rule. */
export const alertQueryPhaseKey = (
	row: Pick<
		StoredAlertRuleRow,
		"orgId" | "signalType" | "windowMinutes" | "querySpecJson" | "serviceNamesJson"
	>,
	intervalMinutes: number,
): string | undefined => {
	// A late chunk can claim in the minute after its evaluated window. Keep
	// the original phase when there is no overlap to absorb that transition.
	if (intervalMinutes <= 1 || intervalMinutes >= row.windowMinutes) return undefined
	if (row.signalType === "raw_query" || row.signalType === "anomaly" || isManagedSignalType(row.signalType))
		return undefined
	const query = decodePhaseQuery(row.querySpecJson)
	if (Option.isNone(query) || query.value.kind !== "timeseries") return undefined
	// Multi-service rules expand the stored unscoped spec once per service.
	const services = row.serviceNamesJson
	return canonicalJSON({
		orgId: row.orgId,
		windowMinutes: row.windowMinutes,
		query: query.value,
		services:
			row.signalType !== "builder_query" && isServiceList(services) && services.length > 1
				? Arr.sort(services, Order.String)
				: undefined,
	})
}

const parseCompiledPlan = (
	row: Pick<
		StoredAlertRuleRow,
		| "id"
		| "signalType"
		| "querySpecJson"
		| "rawQuerySql"
		| "reducer"
		| "sampleCountStrategy"
		| "noDataBehavior"
	>,
): Effect.Effect<CompiledAlertQueryPlan, AlertRuleStoredConfigInvalidError> => {
	const invalid = (message: string, cause: unknown) =>
		new AlertRuleStoredConfigInvalidError({
			message,
			ruleId: row.id,
			component: "compiled_plan",
			cause,
		})
	// A managed rule reads its owner (a monitor's state, an SLO's burn), never a stored query.
	if (isManagedSignalType(row.signalType) || row.signalType === "anomaly") {
		return Effect.succeed(MANAGED_RULE_PLAN)
	}
	if (row.signalType === "raw_query") {
		if (row.rawQuerySql == null) {
			return Effect.fail(invalid("Stored raw alert is missing its SQL query", "rawQuerySql is null"))
		}
		return Schema.decodeUnknownEffect(CompiledAlertQueryPlan)({
			kind: "raw_sql",
			query: null,
			rawSql: row.rawQuerySql,
			reducer: row.reducer,
			sampleCountStrategy: null,
			noDataBehavior: row.noDataBehavior,
		}).pipe(Effect.mapError((cause) => invalid("Stored compiled alert plan is invalid", cause)))
	}
	return Schema.decodeUnknownEffect(QuerySpec)(row.querySpecJson).pipe(
		Effect.flatMap((query) =>
			Schema.decodeUnknownEffect(CompiledAlertQueryPlan)({
				kind: "spec",
				query,
				rawSql: null,
				reducer: row.reducer,
				sampleCountStrategy: row.sampleCountStrategy,
				noDataBehavior: row.noDataBehavior,
			}),
		),
		Effect.mapError((cause) => invalid("Stored compiled alert plan is invalid", cause)),
	)
}

type IsoDateTimeValue = typeof AlertDestinationDocument.fields.createdAt.Type

const toIso = (value: number | null | undefined): IsoDateTimeValue | null =>
	value == null ? null : decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(value)))

type StoredRuleComponent = AlertRuleStoredConfigInvalidError["component"]

const decodeStoredRuleComponent = <S extends Schema.Top>(
	ruleId: AlertRuleId,
	component: StoredRuleComponent,
	schema: S,
	value: unknown,
): Effect.Effect<S["Type"], AlertRuleStoredConfigInvalidError, S["DecodingServices"]> =>
	Schema.decodeUnknownEffect(schema)(value).pipe(
		Effect.mapError(
			(cause) =>
				new AlertRuleStoredConfigInvalidError({
					message: `Stored alert rule ${component} is invalid`,
					ruleId,
					component,
					cause,
				}),
		),
	)

const decodeStoredStringArray = (
	ruleId: AlertRuleId,
	component: "service_names" | "exclude_service_names" | "environments" | "tags",
	value: unknown,
): Effect.Effect<ReadonlyArray<string>, AlertRuleStoredConfigInvalidError> =>
	value == null
		? Effect.succeed([])
		: decodeStoredRuleComponent(ruleId, component, StringArraySchema, value)

const decodeNullableStoredRuleComponent = <S extends Schema.Top>(
	ruleId: AlertRuleId,
	component: StoredRuleComponent,
	schema: S,
	value: unknown,
): Effect.Effect<S["Type"] | null, AlertRuleStoredConfigInvalidError, S["DecodingServices"]> =>
	value == null ? Effect.succeed(null) : decodeStoredRuleComponent(ruleId, component, schema, value)

export const decodeStoredAlertRuleMetadata = (row: StoredAlertRuleRow) =>
	Effect.all({
		serviceNames: decodeStoredStringArray(row.id, "service_names", row.serviceNamesJson),
		excludeServiceNames: decodeStoredStringArray(
			row.id,
			"exclude_service_names",
			row.excludeServiceNamesJson,
		),
		environments: decodeStoredStringArray(row.id, "environments", row.environmentsJson),
		tags: decodeStoredStringArray(row.id, "tags", row.tagsJson),
		groupBy: decodeNullableStoredRuleComponent(row.id, "group_by", AlertGroupByFromJson, row.groupBy),
		notificationTemplate: decodeNullableStoredRuleComponent(
			row.id,
			"notification_template",
			AlertNotificationTemplate,
			row.notificationTemplateJson,
		),
		queryBuilderDraft: decodeNullableStoredRuleComponent(
			row.id,
			"query_builder_draft",
			QueryBuilderQueryDraftSchema,
			row.queryBuilderDraftJson,
		),
	})

/** An audit detection's filters. A detection stored without any counts every event. */
const decodeStoredAuditFilters = (row: StoredAlertRuleRow) =>
	row.signalType !== "audit" || row.auditFiltersJson == null
		? Effect.succeed<AuditDetectionFilters>({})
		: decodeStoredRuleComponent(row.id, "audit_filters", AuditDetectionFilters, row.auditFiltersJson)

/** A cost budget's amount, period and slice. Another kind of rule has none. */
const decodeStoredCostBudget = (row: StoredAlertRuleRow) =>
	row.signalType !== "cost_budget"
		? Effect.succeed(null)
		: decodeStoredRuleComponent(row.id, "cost_budget", StoredCostBudget, row.costBudgetJson)

export const decodeStoredAlertRuleDestinationIds = (
	ruleId: AlertRuleId,
	value: unknown,
): Effect.Effect<ReadonlyArray<AlertDestinationId>, AlertRuleStoredConfigInvalidError> =>
	Schema.decodeUnknownEffect(DestinationIdArraySchema)(value).pipe(
		Effect.mapError(
			(cause) =>
				new AlertRuleStoredConfigInvalidError({
					message: "Stored rule destinations are invalid",
					ruleId,
					component: "destination_ids",
					cause,
				}),
		),
	)

const decodeStoredAlertRuleThresholds = (
	row: StoredAlertRuleRow,
): Effect.Effect<AlertThresholds, AlertRuleStoredConfigInvalidError> =>
	decodeStoredRuleComponent(row.id, "thresholds", AlertThresholdsSchema, row.thresholdsJson).pipe(
		Effect.map(sortAlertThresholds),
	)

/** The stored condition ticks are judged against; none when the row no longer decodes. */
export const storedRuleCondition = (row: StoredAlertRuleRow) =>
	decodeStoredAlertRuleDestinationIds(row.id, row.destinationIdsJson).pipe(
		Effect.andThen(decodeStoredAlertRuleThresholds(row)),
		Effect.map((thresholds) => ({ comparator: row.comparator, thresholds })),
		Effect.option,
	)

export const rowToRuleDocument = (
	row: StoredAlertRuleRow,
	evaluationState?: RuleEvaluationState,
): Effect.Effect<AlertRuleDocument, AlertRuleStoredConfigInvalidError> =>
	Effect.gen(function* () {
		const stored = yield* decodeStoredAlertRuleMetadata(row)
		yield* decodeStoredAlertRuleDestinationIds(row.id, row.destinationIdsJson)
		const thresholds = yield* decodeStoredAlertRuleThresholds(row)
		const legacy = alertThresholdLegacyFields(thresholds)
		return yield* Effect.try({
			try: () => {
				return new AlertRuleDocument({
					id: decodeAlertRuleIdSync(row.id),
					name: row.name,
					notes: row.notes ?? null,
					notificationTemplate: stored.notificationTemplate,
					enabled: row.enabled,
					severity: legacy.severity,
					thresholds,
					serviceNames: [...stored.serviceNames],
					excludeServiceNames: [...stored.excludeServiceNames],
					environments: [...stored.environments],
					...(row.signalType === "anomaly"
						? { anomalySignals: [...(row.anomalySignalsJson ?? [])] }
						: undefined),
					tags: [...stored.tags],
					groupBy: stored.groupBy,
					signalType: decodeAlertSignalTypeSync(row.signalType),
					comparator: decodeAlertComparatorSync(row.comparator),
					threshold: legacy.threshold,
					thresholdUpper: legacy.thresholdUpper,
					windowMinutes: row.windowMinutes,
					evaluationIntervalMinutes: decodeEvaluationIntervalSync(row.evaluationIntervalMinutes),
					minimumSampleCount: row.minimumSampleCount,
					consecutiveBreachesRequired: row.consecutiveBreachesRequired,
					breachesOutOf: row.breachesOutOf,
					consecutiveHealthyRequired: row.consecutiveHealthyRequired,
					renotifyIntervalMinutes: row.renotifyIntervalMinutes,
					apdexThresholdMs: row.apdexThresholdMs,
					queryBuilderDraft: stored.queryBuilderDraft,
					rawQuerySql: row.signalType === "raw_query" ? (row.rawQuerySql ?? null) : null,
					rawQueryReducer:
						row.signalType === "raw_query"
							? decodeQueryEngineAlertReducerSync(row.reducer)
							: null,
					destinationIds: legacy.destinationIds,
					noDataBehavior: decodeNoDataBehaviorSync(row.noDataBehavior),
					lastEvaluationError: evaluationState?.error ?? null,
					lastEvaluationErrorKind: evaluationState?.errorKind ?? null,
					slowedIntervalMinutes: decodeEvaluationIntervalSync(row.slowedIntervalMinutes),
					slowedAt: toIso(row.slowedAt),
					lastEvaluatedAt:
						evaluationState?.evaluatedAt != null ? toIso(evaluationState.evaluatedAt) : null,
					lastScheduledAt: toIso(row.lastScheduledAt),
					createdAt: decodeIsoDateTimeStringSync(
						DateTime.formatIso(DateTime.makeUnsafe(row.createdAt)),
					),
					updatedAt: decodeIsoDateTimeStringSync(
						DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt)),
					),
					createdBy: decodeUserIdSync(row.createdBy),
					updatedBy: decodeUserIdSync(row.updatedBy),
				})
			},
			catch: (cause) =>
				new AlertRuleStoredConfigInvalidError({
					message: "Stored alert rule document is invalid",
					ruleId: row.id,
					component: "document",
					cause,
				}),
		})
	})

export const makeAlertRuleNormalizer = (runtime: AlertRuntimeApi) => {
	const normalizeRuleRow = Effect.fn("AlertRuleModel.normalizeRuleRow")(function* (
		row: StoredAlertRuleRow,
	): Effect.fn.Return<NormalizedRule, AlertRuleStoredConfigInvalidError> {
		const metadata = yield* decodeStoredAlertRuleMetadata(row)
		// Rows written before the request normalizer dropped a builder query's
		// service scope evaluate as the draft alone, once, like new ones.
		const stored =
			row.signalType === "builder_query"
				? { ...metadata, serviceNames: [], excludeServiceNames: [] }
				: metadata
		const decoded = yield* Effect.try({
			try: () => {
				return {
					id: decodeAlertRuleIdSync(row.id),
					serviceName: stored.serviceNames.length === 1 ? (stored.serviceNames[0] ?? null) : null,
					signalType: decodeAlertSignalTypeSync(row.signalType),
					comparator: decodeAlertComparatorSync(row.comparator),
					groupBy: stored.groupBy,
					rawQueryReducer:
						row.signalType === "raw_query"
							? decodeQueryEngineAlertReducerSync(row.reducer)
							: null,
					evaluationIntervalMinutes: decodeEvaluationIntervalSync(row.evaluationIntervalMinutes),
					slowedIntervalMinutes: decodeEvaluationIntervalSync(row.slowedIntervalMinutes),
				}
			},
			catch: (cause) =>
				new AlertRuleStoredConfigInvalidError({
					message: "Stored alert rule fields are invalid",
					ruleId: row.id,
					component: "document",
					cause,
				}),
		})
		yield* decodeStoredAlertRuleDestinationIds(row.id, row.destinationIdsJson)
		const thresholds = yield* decodeStoredAlertRuleThresholds(row)
		const legacy = alertThresholdLegacyFields(thresholds)
		const auditFilters = yield* decodeStoredAuditFilters(row)
		const costBudget = yield* decodeStoredCostBudget(row)
		return {
			id: decoded.id,
			name: row.name,
			notificationTemplate: stored.notificationTemplate,
			enabled: row.enabled,
			thresholds,
			severity: legacy.severity,
			serviceName: decoded.serviceName,
			serviceNames: stored.serviceNames,
			excludeServiceNames: stored.excludeServiceNames,
			environments: stored.environments,
			anomalySignals: row.anomalySignalsJson ?? [],
			auditFilters,
			auditCountFrom: row.auditCountFrom,
			costBudget,
			tags: stored.tags,
			groupBy: decoded.groupBy,
			signalType: decoded.signalType,
			comparator: decoded.comparator,
			threshold: legacy.threshold,
			thresholdUpper: legacy.thresholdUpper,
			windowMinutes: row.windowMinutes,
			evaluationIntervalMinutes: decoded.evaluationIntervalMinutes,
			slowedIntervalMinutes: decoded.slowedIntervalMinutes,
			minimumSampleCount: row.minimumSampleCount,
			consecutiveBreachesRequired: row.consecutiveBreachesRequired,
			breachesOutOf: row.breachesOutOf,
			consecutiveHealthyRequired: row.consecutiveHealthyRequired,
			renotifyIntervalMinutes: row.renotifyIntervalMinutes,
			apdexThresholdMs: row.apdexThresholdMs,
			queryBuilderDraft: stored.queryBuilderDraft,
			rawQuerySql: row.rawQuerySql ?? null,
			rawQueryReducer: decoded.rawQueryReducer,
			alertOnNoData: row.noDataBehavior === "alert",
			destinationIds: legacy.destinationIds,
			compiledPlan: yield* parseCompiledPlan(row),
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		}
	})

	const normalizeRule = Effect.fn("AlertRuleModel.normalizeRule")(function* (
		orgId: OrgId,
		request: AlertRuleUpsertRequest,
		options?: { readonly forPreview?: boolean },
	): Effect.fn.Return<NormalizedRule, AlertValidationError> {
		if (isManagedSignalType(request.signalType)) {
			return yield* invalidRuleError([managedRuleMessage(request.signalType)])
		}
		const name = Str.trim(request.name)
		// An anomaly rule pages on the detector's open incidents, so most fields are pinned.
		const anomaly = request.signalType === "anomaly"
		// A builder query's draft carries its own scope and never reads the
		// service fields, so keeping them would only fan out identical queries.
		const draftOwnsScope = request.signalType === "builder_query"
		const serviceNames =
			request.serviceNames && request.serviceNames.length > 0 && !draftOwnsScope
				? Arr.filter(
						Arr.map(request.serviceNames, (service) => Str.trim(service)),
						(service) => service.length > 0,
					)
				: []
		const serviceName = serviceNames.length === 1 ? (serviceNames[0] ?? null) : null
		const excludeServiceNames =
			request.excludeServiceNames && !draftOwnsScope && !anomaly
				? Arr.filter(
						Arr.map(request.excludeServiceNames, (service) => Str.trim(service)),
						(service) => service.length > 0,
					)
				: []
		const queryOwnsScope = request.signalType === "builder_query" || request.signalType === "raw_query"
		const environments =
			request.environments && !queryOwnsScope
				? Arr.dedupe(
						Arr.filterMap(request.environments, (environment) => {
							const trimmed = Str.trim(environment)
							return trimmed.length > 0 ? Result.succeed(trimmed) : Result.failVoid
						}),
					)
				: []
		const anomalySignals = anomaly ? Arr.dedupe(request.anomalySignals ?? []) : []
		const tags = normalizeTags(request.tags)
		const groupBy = anomaly ? null : (request.groupBy ?? null)
		const comparator = anomaly ? ANOMALY_RULE_DEFAULTS.comparator : request.comparator
		const details: string[] = []
		if (name.length === 0 && !options?.forPreview) details.push("name is required")
		if (
			anomaly &&
			Arr.some(request.excludeServiceNames ?? [], (service) => Str.trim(service).length > 0)
		) {
			details.push(
				"excludeServiceNames is not supported for anomaly alerts; scope by serviceNames instead",
			)
		}
		if (!anomaly && request.anomalySignals !== undefined && request.anomalySignals.length > 0) {
			details.push("anomalySignals is only supported for anomaly alerts")
		}
		// `thresholds` wins; the single-threshold shape is still one tier.
		const tiered = request.thresholds !== undefined
		const singleTier = (threshold: number) =>
			Arr.of(
				legacyAlertThreshold({
					severity: request.severity ?? "warning",
					threshold,
					thresholdUpper: request.thresholdUpper ?? null,
					destinationIds: request.destinationIds ?? [],
				}),
			)
		const authoredThresholds: AlertThresholds | null =
			request.thresholds !== undefined
				? request.thresholds
				: request.threshold !== undefined
					? singleTier(request.threshold)
					: anomaly
						? singleTier(0)
						: null
		// An anomaly tier's value is its severity code, the value the rule observes.
		const requestedThresholds: AlertThresholds | null =
			anomaly && authoredThresholds !== null
				? Arr.map(authoredThresholds, (tier) => ({
						...tier,
						value: anomalySeverityCode(tier.severity),
						upper: null,
						recoveryValue: null,
					}))
				: authoredThresholds
		if (requestedThresholds === null) {
			details.push("threshold must be a finite number")
		} else {
			if (!tiered && request.severity === undefined && !anomaly) details.push("severity is required")
			details.push(
				...validateThresholds(comparator, requestedThresholds, {
					label: (index, field) =>
						tiered
							? `thresholds[${index}].${field}`
							: field === "value"
								? "threshold"
								: field === "upper"
									? "thresholdUpper"
									: "recoveryValue",
					// An unrouted anomaly rule still shows its incidents in the app.
					requireDestinations: !options?.forPreview && !anomaly,
				}),
			)
			// Only the unscoped default may stay unrouted; a scoped rule exists to page someone,
			// through a destination or an escalation chain.
			const scoped = !isDefaultAnomalyScope({ serviceNames, environments, anomalySignals })
			if (
				anomaly &&
				scoped &&
				(request.enabled ?? true) &&
				!options?.forPreview &&
				!anyTierRouted(requestedThresholds)
			) {
				details.push(
					"A scoped anomaly rule needs a destination or escalation chain on at least one tier",
				)
			}
		}
		const consecutiveBreachesRequired = anomaly
			? ANOMALY_RULE_DEFAULTS.consecutiveBreachesRequired
			: (request.consecutiveBreachesRequired ?? 2)
		const breachesOutOf = anomaly ? ANOMALY_RULE_DEFAULTS.breachesOutOf : (request.breachesOutOf ?? null)
		details.push(...validateBreachWindow(consecutiveBreachesRequired, breachesOutOf))
		// An anomaly rule reads open incidents, not a window, so both are pinned.
		const windowMinutes = anomaly ? ANOMALY_RULE_DEFAULTS.windowMinutes : request.windowMinutes
		const evaluationIntervalMinutes = anomaly
			? ANOMALY_RULE_DEFAULTS.evaluationIntervalMinutes
			: (request.evaluationIntervalMinutes ?? null)
		// A check reads only its window, so a longer gap between checks would leave data unread.
		if (evaluationIntervalMinutes !== null && evaluationIntervalMinutes > windowMinutes) {
			details.push(
				`windowMinutes (${windowMinutes}) must be at least evaluationIntervalMinutes (${evaluationIntervalMinutes}), or data between checks is never evaluated`,
			)
		}
		if (request.signalType === "builder_query" && !request.queryBuilderDraft) {
			details.push("queryBuilderDraft is required for builder_query alerts")
		}
		if (request.signalType === "raw_query") {
			const sql = Str.trim(request.rawQuerySql ?? "")
			if (sql.length === 0) details.push("rawQuerySql is required for raw_query alerts")
			if (serviceNames.length > 0) details.push("serviceNames is not supported for raw_query alerts")
			if (groupBy != null) {
				details.push("groupBy is not supported for raw_query alerts; return a group column instead")
			}
		} else {
			if (normalizeOptionalString(request.rawQuerySql) != null) {
				details.push("rawQuerySql is only supported for raw_query alerts")
			}
			if (request.rawQueryReducer != null) {
				details.push("rawQueryReducer is only supported for raw_query alerts")
			}
		}
		if (groupBy != null && serviceNames.length > 0) {
			details.push("groupBy is only supported when no service is specified")
		}
		if (excludeServiceNames.length > 0 && serviceNames.length > 0) {
			details.push("excludeServiceNames is only supported when no specific services are selected")
		}
		if (
			excludeServiceNames.length > 0 &&
			!(groupBy != null && groupBy.length === 1 && groupBy[0] === "service.name")
		) {
			details.push('excludeServiceNames requires groupBy=["service.name"]')
		}
		// A null tier list always left a detail behind; the check is for the narrowing.
		if (details.length > 0 || requestedThresholds === null) {
			return yield* invalidRuleError(details)
		}
		const thresholds = sortAlertThresholds(requestedThresholds)
		if (request.signalType === "raw_query") {
			yield* prepareRawSql({
				sql: request.rawQuerySql ?? "",
				orgId,
				startTime: "2000-01-01 00:00:00",
				endTime: "2000-01-01 00:05:00",
				granularitySeconds: 60,
				wholeRange: true,
				workload: "alert",
			}).pipe(
				Effect.mapError((error) =>
					makeAlertValidationError("Invalid raw SQL alert query", [error.message], error),
				),
			)
		}

		const nowMs = yield* runtime.now
		const legacy = alertThresholdLegacyFields(thresholds)
		const normalizedBase = {
			id: decodeAlertRuleIdSync(runtime.makeUuid()),
			name,
			notificationTemplate: request.notificationTemplate ?? null,
			enabled: request.enabled ?? true,
			thresholds,
			severity: legacy.severity,
			serviceName,
			serviceNames,
			excludeServiceNames,
			environments,
			anomalySignals,
			auditFilters: {},
			auditCountFrom: null,
			costBudget: null,
			tags,
			groupBy,
			signalType: request.signalType,
			comparator,
			threshold: legacy.threshold,
			thresholdUpper: legacy.thresholdUpper,
			windowMinutes,
			evaluationIntervalMinutes,
			// An edit gives a slowed rule a fresh start at the interval it asks for.
			slowedIntervalMinutes: null,
			minimumSampleCount: anomaly
				? ANOMALY_RULE_DEFAULTS.minimumSampleCount
				: (request.minimumSampleCount ?? 0),
			consecutiveBreachesRequired,
			breachesOutOf,
			consecutiveHealthyRequired: anomaly
				? ANOMALY_RULE_DEFAULTS.consecutiveHealthyRequired
				: (request.consecutiveHealthyRequired ?? 2),
			renotifyIntervalMinutes: request.renotifyIntervalMinutes ?? 30,
			apdexThresholdMs: anomaly
				? null
				: (request.apdexThresholdMs ?? (request.signalType === "apdex" ? 500 : null)),
			queryBuilderDraft: anomaly ? null : (request.queryBuilderDraft ?? null),
			rawQuerySql:
				request.signalType === "raw_query" ? normalizeOptionalString(request.rawQuerySql) : null,
			rawQueryReducer: request.signalType === "raw_query" ? (request.rawQueryReducer ?? null) : null,
			alertOnNoData: anomaly ? false : (request.alertOnNoData ?? false),
			destinationIds: legacy.destinationIds,
			createdAt: nowMs,
			updatedAt: nowMs,
		}
		const compiledPlan = yield* compileRulePlan(normalizedBase)
		return { ...normalizedBase, compiledPlan }
	})

	return { normalizeRule, normalizeRuleRow }
}
