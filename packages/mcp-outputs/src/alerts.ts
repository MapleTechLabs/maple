import { Schema } from "effect"
import { QueryBuilderQueryDraftSchema } from "@maple/query-model"
import { AlertIncidentLabels, AlertSeriesFailure } from "@maple/domain/http/alerts"
import { OutputTimeRange } from "./shared"

const NullableString = Schema.NullOr(Schema.String)
const NullableNumber = Schema.NullOr(Schema.Number)

export const AlertRuleRow = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	enabled: Schema.Boolean,
	severity: Schema.String,
	serviceNames: Schema.Array(Schema.String),
	/** Deployment environments the rule is scoped to. Empty means all. */
	environments: Schema.Array(Schema.String),
	/** Anomaly rules only: detector signals in scope. Empty means every signal. */
	anomalySignals: Schema.optionalKey(Schema.Array(Schema.String)),
	signalType: Schema.String,
	comparator: Schema.String,
	threshold: Schema.Number,
	/** Upper bound for the `between` / `not_between` comparators. */
	thresholdUpper: Schema.optionalKey(NullableNumber),
	/** Value a single-tier rule must cross back before it resolves; absent recovers at the threshold, or the rule has two tiers. */
	recoveryValue: Schema.optionalKey(NullableNumber),
	/** With `breachesOutOf`, the N of "N of the last M checks". */
	consecutiveBreachesRequired: Schema.optionalKey(Schema.Number),
	/** The M of "N of the last M checks"; absent means N breaches in a row. */
	breachesOutOf: Schema.optionalKey(NullableNumber),
	/** Free-form tags, when the rule has any. */
	tags: Schema.optionalKey(Schema.Array(Schema.String)),
	windowMinutes: Schema.Number,
	/** Minutes between checks as picked; null checks every fifth of the window, 1 to 5. */
	evaluationIntervalMinutes: Schema.NullOr(Schema.Number),
	/** Set when the scheduler slowed the rule after repeated query timeouts; cleared by an edit. */
	slowedIntervalMinutes: Schema.NullOr(Schema.Number),
	destinationIds: Schema.Array(Schema.String),
	/** Escalation chains the rule's tiers start, when any do; `name` only where it was looked up. */
	escalationChains: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				severity: Schema.String,
				chainId: Schema.String,
				name: Schema.optionalKey(NullableString),
			}),
		),
	),
	createdAt: Schema.String,
	updatedAt: Schema.String,
	/** The org's built-in default anomaly rule: it cannot be scoped, disabled or deleted. */
	isDefault: Schema.optionalKey(Schema.Boolean),
})

export const ListAlertRulesOutput = Schema.Struct({
	rules: Schema.Array(AlertRuleRow),
	total: Schema.Number,
	/** The filters that applied, echoed for the rendered scope. */
	services: Schema.optionalKey(Schema.Array(Schema.String)),
	signalType: Schema.optionalKey(Schema.String),
	severity: Schema.optionalKey(Schema.String),
	enabledOnly: Schema.optionalKey(Schema.Boolean),
	tags: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const AlertDestinationRow = Schema.Struct({
	id: Schema.String,
	/** The same destination's id in the REST API (`dest_…`). */
	publicId: Schema.String,
	name: Schema.String,
	type: Schema.String,
	enabled: Schema.Boolean,
	summary: Schema.String,
	channelLabel: NullableString,
	lastTestedAt: NullableString,
	lastTestError: NullableString,
	disabledReason: NullableString,
	createdAt: Schema.String,
	updatedAt: Schema.String,
	/** What routes to it: rules and chains by name, monitors and SLOs counted; set by the list only. */
	usedBy: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const ListAlertDestinationsOutput = Schema.Struct({
	destinations: Schema.Array(AlertDestinationRow),
	total: Schema.Number,
	type: Schema.optionalKey(Schema.String),
	enabledOnly: Schema.optionalKey(Schema.Boolean),
	/** Kinds of routing `usedBy` leaves out because the key's scopes cannot read them. */
	usageNotChecked: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const AlertDestinationMutationOutput = Schema.Struct({
	action: Schema.Literals(["created", "updated"]),
	destination: AlertDestinationRow,
})

export const TestAlertDestinationOutput = Schema.Struct({
	destination: AlertDestinationRow,
	/** The test ran without a delivery error. Not every passing test sends a message: see `message`. */
	passed: Schema.Boolean,
	/** What the test did, in the transport's words, or why it failed. */
	message: Schema.String,
})

export const DeleteAlertDestinationOutput = Schema.Struct({
	deleted: Schema.Boolean,
	id: Schema.String,
	name: Schema.String,
})

/** Configuration that saved but probably does not do what the caller meant. */
const RuleWriteWarnings = Schema.optionalKey(Schema.Array(Schema.String))

/** When the saved rule first runs, and what a preview of its latest window observes right now. */
export const AlertRuleFirstEvaluation = Schema.Struct({
	/** Next scheduler tick (every minute); null for a disabled rule. */
	nextEvaluationAt: NullableString,
	current: Schema.Array(
		Schema.Struct({
			groupKey: Schema.String,
			window: Schema.String,
			status: Schema.String,
			skipReason: NullableString,
			value: NullableNumber,
			sampleCount: Schema.Number,
		}),
	),
	/** Set when the preview could not run; the rule saved regardless. */
	previewError: Schema.optionalKey(Schema.String),
	/** Set when the rule has nothing to preview, e.g. an anomaly rule. */
	previewSkipped: Schema.optionalKey(Schema.String),
})

const FirstEvaluation = Schema.optionalKey(AlertRuleFirstEvaluation)

export const CreateAlertRuleOutput = Schema.Struct({
	rule: AlertRuleRow,
	warnings: RuleWriteWarnings,
	evaluation: FirstEvaluation,
})

export const UpdateAlertRuleOutput = Schema.Struct({
	rule: AlertRuleRow,
	/** Every rule a bulk (`rule_ids`) update changed; `rule` is the first of them. */
	rules: Schema.optionalKey(Schema.Array(AlertRuleRow)),
	warnings: RuleWriteWarnings,
	evaluation: FirstEvaluation,
})

export const DeleteAlertRuleOutput = Schema.Struct({ id: Schema.String })

export const AlertRuleDetailRow = Schema.Struct({
	...AlertRuleRow.fields,
	excludeServiceNames: Schema.Array(Schema.String),
	groupBy: Schema.NullOr(Schema.Array(Schema.String)),
	minimumSampleCount: Schema.Number,
	/** What an empty window does: skip, zero, or alert. */
	noDataBehavior: Schema.String,
	consecutiveBreachesRequired: Schema.Number,
	consecutiveHealthyRequired: Schema.Number,
	renotifyIntervalMinutes: Schema.Number,
	apdexThresholdMs: NullableNumber,
	queryBuilderDraft: Schema.NullOr(QueryBuilderQueryDraftSchema),
	rawQuerySql: NullableString,
	rawQueryReducer: NullableString,
	/** Every severity tier, lowest first, when the rule has more than one. */
	thresholds: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				severity: Schema.String,
				value: Schema.Number,
				recoveryValue: NullableNumber,
			}),
		),
	),
	notificationTitle: Schema.optionalKey(NullableString),
	notificationBody: Schema.optionalKey(NullableString),
	/** Most recent evaluation failure, if the rule's last check errored. */
	lastEvaluationError: Schema.optionalKey(NullableString),
	/** Why it failed: query_too_slow, query_too_much_memory, invalid_query or other. */
	lastEvaluationErrorKind: Schema.optionalKey(NullableString),
	/** When the scheduler slowed the rule down, alongside `slowedIntervalMinutes`. */
	slowedAt: Schema.optionalKey(NullableString),
	lastEvaluatedAt: Schema.optionalKey(NullableString),
	/** `destinationIds` resolved to their names; an id with no match is a deleted destination. */
	destinations: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: NullableString,
				type: NullableString,
				enabled: Schema.Boolean,
			}),
		),
	),
})

export const GetAlertRuleOutput = Schema.Struct({ rule: AlertRuleDetailRow })

/** One evaluation window of a preview: what the scheduler would have observed and decided. */
export const AlertPreviewPointRow = Schema.Struct({
	groupKey: Schema.String,
	bucket: Schema.String,
	status: Schema.String,
	skipReason: NullableString,
	value: NullableNumber,
	sampleCount: Schema.Number,
	provisional: Schema.Boolean,
})

/** One group's windows, counted by verdict. */
export const AlertPreviewGroupRow = Schema.Struct({
	groupKey: Schema.String,
	windows: Schema.Number,
	breached: Schema.Number,
	healthy: Schema.Number,
	noData: Schema.Number,
	belowMinSamples: Schema.Number,
	noValue: Schema.Number,
	minValue: NullableNumber,
	maxValue: NullableNumber,
	totalSamples: Schema.Number,
})

export const PreviewAlertRuleOutput = Schema.Struct({
	/** Set when an existing rule was previewed. */
	ruleId: Schema.optionalKey(Schema.String),
	timeRange: OutputTimeRange,
	/** Set when the range was clamped to the preview's window cap. */
	truncatedToStart: NullableString,
	windowMinutes: Schema.Number,
	comparator: Schema.String,
	threshold: Schema.Number,
	thresholdUpper: NullableNumber,
	minimumSampleCount: Schema.Number,
	groups: Schema.Array(AlertPreviewGroupRow),
	/** The latest 200 windows per group; `groups` counts the whole range. */
	points: Schema.Array(AlertPreviewPointRow),
	wouldFire: Schema.Array(
		Schema.Struct({ groupKey: Schema.String, start: Schema.String, end: Schema.String }),
	),
	warnings: Schema.Array(Schema.String),
	/** Raw SQL only: the range was too heavy to chart, or the SQL has no time bucket, so no windows were evaluated. */
	seriesFailure: Schema.optionalKey(AlertSeriesFailure),
	/** Raw SQL rules only: one check of the latest window, timed against the interval's limit. */
	queryTiming: Schema.optionalKey(
		Schema.Struct({
			/** Null when the check did not finish within `probeLimitMs`. */
			elapsedMs: NullableNumber,
			failure: NullableString,
			probeLimitMs: Schema.Number,
			intervalMinutes: Schema.Number,
			limitMs: Schema.Number,
			/** Check intervals whose limit the query fits with a fifth to spare. */
			fitsIntervalMinutes: Schema.Array(Schema.Number),
		}),
	),
	/** Raw SQL rules only: filters that would make the query cheaper, by SQL line. */
	performanceHints: Schema.optionalKey(
		Schema.Array(Schema.Struct({ code: Schema.String, message: Schema.String, line: Schema.Number })),
	),
})

export const AlertIncidentRow = Schema.Struct({
	id: Schema.String,
	ruleId: Schema.String,
	ruleName: Schema.String,
	groupKey: NullableString,
	signalType: Schema.String,
	severity: Schema.String,
	status: Schema.String,
	/** Set while an open incident is waiting on telemetry rather than observing a breach. */
	holdReason: NullableString,
	heldSince: NullableString,
	/** Set while an open incident is acknowledged; reminders pause until it is not. */
	acknowledgedAt: Schema.optionalKey(NullableString),
	acknowledgedBy: Schema.optionalKey(NullableString),
	threshold: Schema.Number,
	comparator: Schema.String,
	firstTriggeredAt: Schema.String,
	resolvedAt: NullableString,
	lastObservedValue: NullableNumber,
	/** Anomaly rules only: the anomaly incident this alert incident pages on. */
	anomalyIncidentId: Schema.optionalKey(NullableString),
	/** Shown in place of `groupKey` when set, e.g. an anomaly's "checkout (production)". */
	groupLabel: Schema.optionalKey(NullableString),
	/** The service and environment the incident is about; silences match on these first. */
	labels: Schema.optionalKey(Schema.NullOr(AlertIncidentLabels)),
})

/** Filters an incident list was narrowed by, echoed for the rendered scope. */
const IncidentFilters = {
	status: Schema.optionalKey(Schema.String),
	severity: Schema.optionalKey(Schema.String),
	groupKey: Schema.optionalKey(Schema.String),
	acknowledged: Schema.optionalKey(Schema.Boolean),
	limit: Schema.optionalKey(Schema.Number),
	/** More incidents matched than `limit` let through. */
	hasMore: Schema.optionalKey(Schema.Boolean),
}

export const ListAlertIncidentsOutput = Schema.Struct({
	incidents: Schema.Array(AlertIncidentRow),
	total: Schema.Number,
	openCount: Schema.Number,
	resolvedCount: Schema.Number,
	/** With status=open: incidents of the same filters resolved in the last 24 hours. */
	recentlyResolvedCount: Schema.optionalKey(Schema.Number),
	/** True when more resolved incidents were stored than read, so `recentlyResolvedCount` is a floor. */
	recentlyResolvedIsLowerBound: Schema.optionalKey(Schema.Boolean),
	...IncidentFilters,
})

export const AlertCheckRow = Schema.Struct({
	timestamp: Schema.String,
	groupKey: Schema.String,
	status: Schema.String,
	/** Why a skipped check skipped: no_data, below_min_samples or no_value. */
	skipReason: NullableString,
	observedValue: NullableNumber,
	threshold: Schema.Number,
	comparator: Schema.String,
	sampleCount: Schema.Number,
	windowStart: Schema.String,
	windowEnd: Schema.String,
	consecutiveBreaches: Schema.Number,
	consecutiveHealthy: Schema.Number,
	incidentId: NullableString,
	incidentTransition: Schema.String,
	evaluationDurationMs: Schema.Number,
	errorMessage: NullableString,
	errorCategory: NullableString,
})

export const ListAlertChecksOutput = Schema.Struct({
	ruleId: Schema.String,
	total: Schema.Number,
	breached: Schema.Number,
	healthy: Schema.Number,
	skipped: Schema.Number,
	/** Skipped checks whose window had no data (a raw query that returned no rows). */
	noData: Schema.Number,
	/** Skipped checks with fewer samples than the rule's minimum. */
	belowMinSamples: Schema.Number,
	errored: Schema.Number,
	transitions: Schema.Number,
	checks: Schema.Array(AlertCheckRow),
	timeRange: Schema.optionalKey(OutputTimeRange),
	groupKey: Schema.optionalKey(Schema.String),
	status: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(Schema.Number),
})

export const IncidentTimelineRow = Schema.Struct({
	id: Schema.String,
	ruleId: Schema.String,
	ruleName: Schema.String,
	groupKey: NullableString,
	/** Shown in place of `groupKey` when set, e.g. an anomaly's "checkout (production)". */
	groupLabel: Schema.optionalKey(NullableString),
	/** The service and environment the incident is about; silences match on these first. */
	labels: Schema.optionalKey(Schema.NullOr(AlertIncidentLabels)),
	signalType: Schema.String,
	severity: Schema.String,
	status: Schema.String,
	comparator: Schema.String,
	threshold: Schema.Number,
	lastObservedValue: NullableNumber,
	firstTriggeredAt: Schema.String,
	lastTriggeredAt: Schema.String,
	resolvedAt: NullableString,
	lastNotifiedAt: NullableString,
	/** The silence that last held back a notification for this incident. */
	silenceId: Schema.optionalKey(NullableString),
	/** Set while a silenced notification is still owed. */
	silencedAt: Schema.optionalKey(NullableString),
	/** The silence's reason, when it could be read. */
	silenceReason: Schema.optionalKey(Schema.String),
	acknowledgedAt: Schema.optionalKey(NullableString),
	acknowledgedBy: Schema.optionalKey(NullableString),
	/** People escalation steps paged, oldest first. Never the address. */
	pages: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				userId: Schema.String,
				name: NullableString,
				/** `email`, or the chat connector of the direct message. */
				channel: Schema.String,
				status: Schema.String,
				/** Why a page failed or was skipped, or why a queued one is being retried. */
				errorMessage: Schema.optionalKey(Schema.String),
				at: Schema.String,
			}),
		),
	),
})

export const AcknowledgeAlertIncidentOutput = Schema.Struct({
	id: Schema.String,
	ruleId: Schema.String,
	ruleName: Schema.String,
	status: Schema.String,
	acknowledged: Schema.Boolean,
	acknowledgedAt: NullableString,
	acknowledgedBy: NullableString,
	/** False when the incident was already in the requested state. */
	changed: Schema.Boolean,
})

export const ResolveAlertIncidentOutput = Schema.Struct({
	id: Schema.String,
	ruleId: Schema.String,
	ruleName: Schema.String,
	status: Schema.String,
	resolvedAt: NullableString,
})

export const GetIncidentTimelineOutput = Schema.Struct({
	incidents: Schema.Array(IncidentTimelineRow),
	total: Schema.Number,
	openCount: Schema.Number,
	resolvedCount: Schema.Number,
	/** Set when the call asked for one incident. */
	incidentId: Schema.optionalKey(Schema.String),
	ruleId: Schema.optionalKey(Schema.String),
	...IncidentFilters,
})
