import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Array as Arr, Effect, Schema } from "effect"
import { QueryEngineAlertReducer, QueryEngineNoDataBehavior } from "../../query-engine"
import { PostgresTransactionId, UserId } from "@maple/primitives"
import {
	AlertCheckStatus,
	AlertSkipReason,
	AlertComparator,
	AlertEvaluationStatus,
	AlertIncidentTransition,
	AlertNotificationTemplate,
	AlertDeliveryAuthError,
	AlertDeliveryError,
	AlertDeliveryRejectedError,
	AlertDeliveryTargetMissingError,
	AlertDestinationDecryptionError,
	AlertDestinationStoredConfigInvalidError,
	AlertForbiddenError,
	AlertPersistenceError,
	AlertRuleDestinationNotFoundError,
	AlertRuleNotFoundError,
	AlertRuleStoredConfigInvalidError,
	AlertSeriesFailure,
	AlertSeverity,
	AlertSignalType,
	AlertValidationError,
	AlertWindowMinutes,
	AlertBreachWindow,
	AlertEvaluationIntervalMinutes,
	AlertEvaluationErrorKind,
	AlertRuleTags,
	type AlertThreshold,
} from "../alerts"
import { AnomalySignalType } from "../anomalies"
import { AlertDestinationPublicId } from "./alert-destinations"

const EVALUATION_INTERVAL_DESCRIPTION =
	"Minutes between checks: 1, 5, 10, 15, 30 or 60, at most `window_minutes`. Raw SQL rules checked less often may run longer queries (5s at 1 minute, 15s at 5, 25s at 10 or more). `null` checks every fifth of the window, 1 to 5 minutes."
import { AuthorizationV2 } from "./auth"
import { wireExample, ListOf, ListQuery, Timestamp } from "./envelopes"
import { V2ParameterInvalid } from "./errors"
import { publicError, publicErrors } from "./public-error"
import { V2ManagedWarehouseErrors, V2QueryEngineRouteErrors, V2WarehouseErrors } from "./query-errors"
import { AlertIncidentPublicId, AlertRulePublicId, EscalationChainPublicId } from "./resource-ids"
import { EndpointAccess, handlerChecks, requires } from "../endpoint-access"
import { AuditedRead } from "../audit-log"

export { AlertIncidentPublicId, AlertRulePublicId } from "./resource-ids"

const NonEmptyString = Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isTrimmed()))
const PositiveInt = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThan(0)))
const NonNegativeInt = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
const PositiveFloat = Schema.Number.pipe(Schema.check(Schema.isFinite(), Schema.isGreaterThan(0)))

const GroupBy = Schema.Array(NonEmptyString).pipe(Schema.check(Schema.isMinLength(1)))

export const V2AlertThreshold = Schema.Struct({
	severity: AlertSeverity.annotate({ description: "The severity this tier opens or escalates to." }),
	value: Schema.Number.annotate({
		description: "The value that breaches this tier, compared with the rule's `comparator`.",
		examples: [0.05],
	}),
	// Both may be omitted on input and read as `null`; responses always carry them.
	upper: Schema.NullOr(Schema.Number)
		.annotate({
			description:
				"Upper bound for range comparators (`between` / `not_between`), otherwise `null`. Defaults to `null`.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	recovery_value: Schema.NullOr(Schema.Number)
		.annotate({
			description:
				"The value the signal must cross back over before this tier clears, or `null` (the default) to clear as soon as it stops breaching. Must sit on the healthy side of `value`.",
			examples: [0.03],
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	destination_ids: Schema.Array(AlertDestinationPublicId).annotate({
		description:
			"Destinations (`dest_…`) this severity notifies. A `critical` incident also notifies every `warning` destination.",
	}),
	// Optional rather than defaulted: a PATCH tier without it keeps the stored chain.
	escalation_chain_id: Schema.optionalKey(
		Schema.NullOr(EscalationChainPublicId).annotate({
			description:
				"Escalation chain (`esc_…`) an incident at this severity starts, on top of `destination_ids`, or `null` for none. It pages step by step until the incident is acknowledged or resolved. Omitted on create means none; omitted on update keeps the tier's current chain.",
		}),
	),
}).annotate({
	identifier: "AlertThreshold",
	title: "Alert threshold",
	description: "One severity tier of an alert rule.",
})
export type V2AlertThreshold = typeof V2AlertThreshold.Type

// A bounded array on the wire, not a tuple: generated clients (the iOS app's) do not
// all read `prefixItems`. The refine narrows the decoded type to non-empty.
// The refine goes first: annotations land on the last check, and a guard has no JSON Schema.
const V2AlertThresholds = Schema.Array(V2AlertThreshold)
	.pipe(Schema.refine(Arr.isReadonlyArrayNonEmpty))
	.check(Schema.isMinLength(1), Schema.isMaxLength(2))

export const fromV2Threshold = (tier: V2AlertThreshold): AlertThreshold => ({
	severity: tier.severity,
	value: tier.value,
	upper: tier.upper,
	recoveryValue: tier.recovery_value,
	destinationIds: tier.destination_ids,
	escalationChainId: tier.escalation_chain_id ?? null,
})

export const toV2Threshold = (tier: AlertThreshold): V2AlertThreshold => ({
	severity: tier.severity,
	value: tier.value,
	upper: tier.upper,
	recovery_value: tier.recoveryValue,
	destination_ids: tier.destinationIds,
	escalation_chain_id: tier.escalationChainId ?? null,
})

/**
 * The dashboard query-builder draft backing `builder_query` rules, passed
 * through **verbatim** (no snake_case↔camelCase key remapping): the draft
 * embeds user telemetry-attribute keys whose casing is significant. The server
 * validates the document against the full draft schema on create/update.
 */
const QueryBuilderDraftPassthrough = Schema.Record(Schema.String, Schema.Unknown).annotate({
	identifier: "AlertQueryBuilderDraft",
	title: "Query-builder draft",
	description:
		"The query-builder draft document for `builder_query` rules, exactly as produced by the Maple dashboard. Treat it as an opaque document: keys are passed through verbatim (no case conversion) and the server validates the structure on write.",
})

const alertRuleExample = {
	id: "alrt_gU26thvJECdQvu54Ad9jiz",
	object: "alert_rule",
	name: "Checkout error rate",
	notes: null,
	notification_template: null,
	enabled: true,
	severity: "critical",
	service_names: ["checkout"],
	exclude_service_names: [],
	environments: ["production"],
	tags: ["payments"],
	group_by: null,
	signal_type: "error_rate",
	comparator: "gt",
	threshold: 0.05,
	threshold_upper: null,
	thresholds: [
		{
			severity: "critical",
			value: 0.05,
			upper: null,
			recovery_value: null,
			destination_ids: ["dest_oybbpTBhtSFGShMjjLiCrh"],
			escalation_chain_id: null,
		},
	],
	window_minutes: 5,
	evaluation_interval_minutes: null,
	slowed_interval_minutes: null,
	slowed_at: null,
	minimum_sample_count: 50,
	consecutive_breaches_required: 2,
	breaches_out_of: null,
	consecutive_healthy_required: 3,
	renotify_interval_minutes: 60,
	apdex_threshold_ms: null,
	query_builder_draft: null,
	raw_query_sql: null,
	raw_query_reducer: null,
	destination_ids: ["dest_oybbpTBhtSFGShMjjLiCrh"],
	no_data_behavior: "skip",
	alert_on_no_data: false,
	last_evaluation_error: null,
	last_evaluation_error_kind: null,
	last_evaluated_at: "2026-07-15T09:10:00.000Z",
	last_scheduled_at: "2026-07-15T09:10:00.000Z",
	created_at: "2026-07-01T12:00:00.000Z",
	updated_at: "2026-07-14T08:30:00.000Z",
	created_by: "user_2Nk8mXqPfR3yZ1aB4cD5eF6g",
	updated_by: "user_2Nk8mXqPfR3yZ1aB4cD5eF6g",
} as const

// v2 wire schemas are annotated `Schema.Struct`s (not `Schema.Class`) — see the
// note in api-keys.ts.
export const V2AlertRule = Schema.Struct({
	id: AlertRulePublicId,
	object: Schema.Literal("alert_rule").annotate({
		description: 'The object type — always `"alert_rule"`.',
		examples: ["alert_rule"],
	}),
	name: Schema.String.annotate({
		description: "Human-readable name of the rule.",
		examples: ["Checkout error rate"],
	}),
	notes: Schema.NullOr(Schema.String).annotate({
		description: "Free-form operator notes shown alongside the rule, or `null`.",
	}),
	notification_template: Schema.NullOr(AlertNotificationTemplate).annotate({
		description:
			"Custom notification message (`title` + Markdown `body` with `{{ variable }}` substitution, plus per-channel `overrides`), or `null` for Maple's built-in format.",
	}),
	enabled: Schema.Boolean.annotate({
		description: "Whether the scheduler evaluates this rule.",
		examples: [true],
	}),
	severity: AlertSeverity.annotate({
		description:
			"The highest severity this rule can open an incident at: `warning` or `critical`. Derived from `thresholds`.",
		examples: ["critical"],
	}),
	thresholds: V2AlertThresholds.annotate({
		description:
			"Severity tiers, lowest first. An incident opens at the tier the value breaches and moves between tiers as it changes.",
	}),
	service_names: Schema.Array(Schema.String).annotate({
		description: "Services the rule is scoped to. Empty for all services.",
		examples: [["checkout"]],
	}),
	exclude_service_names: Schema.Array(Schema.String).annotate({
		description: "Services excluded from evaluation.",
	}),
	environments: Schema.Array(Schema.String).annotate({
		description:
			"Deployment environments the rule is scoped to. Empty for all environments. Always empty for `builder_query` / `raw_query`, whose queries carry their own filters.",
		examples: [["production"]],
	}),
	anomaly_signals: Schema.optionalKey(
		Schema.Array(AnomalySignalType).annotate({
			description:
				"`anomaly` rules only: the detector signals the rule pages on. Empty for every signal. Absent on other rules.",
			examples: [["error_rate", "latency_p95"]],
		}),
	),
	tags: Schema.Array(Schema.String).annotate({
		description: "Free-form tags used to group and filter rules.",
		examples: [["payments"]],
	}),
	group_by: Schema.NullOr(GroupBy).annotate({
		description:
			"Attribute dimensions to evaluate per-group (each group gets its own incident lifecycle), or `null` for a single aggregate evaluation.",
	}),
	signal_type: AlertSignalType.annotate({
		description:
			"What the rule measures: `error_rate`, `p95_latency`, `p99_latency`, `apdex`, `throughput`, `builder_query`, or `raw_query`. Metrics use `builder_query` with a metrics draft.",
		examples: ["error_rate"],
	}),
	comparator: AlertComparator.annotate({
		description:
			"Comparison operator: `gt`, `gte`, `lt`, `lte`, `eq`, `neq`, or the range forms `between` / `not_between` (which also require `threshold_upper`).",
		examples: ["gt"],
	}),
	threshold: Schema.Number.annotate({
		description: "The lowest tier's threshold. Error rates are 0–1 ratios. Derived from `thresholds`.",
		examples: [0.05],
	}),
	threshold_upper: Schema.NullOr(Schema.Number).annotate({
		description: "The lowest tier's upper bound for range comparators, otherwise `null`.",
	}),
	window_minutes: AlertWindowMinutes.annotate({
		description: "Length of the evaluation window in minutes.",
		examples: [5],
	}),
	evaluation_interval_minutes: Schema.NullOr(AlertEvaluationIntervalMinutes).annotate({
		description: EVALUATION_INTERVAL_DESCRIPTION,
		examples: [null],
	}),
	slowed_interval_minutes: Schema.NullOr(AlertEvaluationIntervalMinutes).annotate({
		description:
			"Set when Maple slowed the rule down after its query hit its time or memory limit 3 checks in a row: it is checked at least this many minutes apart, which allows a longer query. Any update clears it.",
		examples: [null],
	}),
	slowed_at: Schema.NullOr(Timestamp).annotate({
		description: "When the rule was last slowed down, or `null`.",
		examples: [null],
	}),
	minimum_sample_count: NonNegativeInt.annotate({
		description:
			"Minimum samples required in the window before the rule can breach; below it the check is skipped.",
		examples: [50],
	}),
	consecutive_breaches_required: PositiveInt.annotate({
		description:
			"Breached checks required before an incident opens or escalates (N). In a row unless `breaches_out_of` is set.",
		examples: [2],
	}),
	breaches_out_of: Schema.NullOr(AlertBreachWindow).annotate({
		description:
			'Count the required breaches over the last M checks instead of in a row ("N of M"), or `null`.',
		examples: [null],
	}),
	consecutive_healthy_required: PositiveInt.annotate({
		description: "Consecutive healthy checks required before an open incident resolves.",
		examples: [3],
	}),
	renotify_interval_minutes: PositiveInt.annotate({
		description: "How often an open incident re-notifies its destinations, in minutes.",
		examples: [60],
	}),
	apdex_threshold_ms: Schema.NullOr(PositiveFloat).annotate({
		description: "For `apdex` rules: the satisfied-latency threshold in milliseconds.",
	}),
	query_builder_draft: Schema.NullOr(QueryBuilderDraftPassthrough),
	raw_query_sql: Schema.NullOr(Schema.String).annotate({
		description: "For `raw_query` rules: the SQL evaluated each window. `null` for other signal types.",
	}),
	raw_query_reducer: Schema.NullOr(QueryEngineAlertReducer).annotate({
		description:
			"For `raw_query` rules: how multi-row results reduce to one value (`identity`, `sum`, `avg`, `min`, `max`).",
	}),
	destination_ids: Schema.Array(AlertDestinationPublicId).annotate({
		description: "Every destination (`dest_…`) any tier notifies. Derived from `thresholds`.",
	}),
	no_data_behavior: QueryEngineNoDataBehavior.annotate({
		description:
			"What the evaluator does when the window has no data: `skip` the check, treat the value as `zero`, or `alert` (count it as a breach; set with `alert_on_no_data`).",
		examples: ["skip"],
	}),
	alert_on_no_data: Schema.Boolean.annotate({
		description: "Whether a window with no data counts as a breach (`no_data_behavior` is `alert`).",
		examples: [false],
	}),
	last_evaluation_error: Schema.NullOr(Schema.String).annotate({
		description:
			"The most recent evaluation error for this rule, or `null` if the last evaluation succeeded.",
	}),
	last_evaluation_error_kind: Schema.NullOr(AlertEvaluationErrorKind).annotate({
		description:
			"Why the last evaluation failed: `query_too_slow` or `query_too_much_memory` (the query hit its limit; check less often or narrow it), `invalid_query`, or `other`. `null` with no error.",
	}),
	last_evaluated_at: Schema.NullOr(Timestamp).annotate({
		description: "When the rule was last evaluated, or `null` if never.",
	}),
	last_scheduled_at: Schema.NullOr(Timestamp).annotate({
		description: "When the scheduler last picked the rule up, or `null` if never.",
	}),
	created_at: Timestamp.annotate({ description: "When the rule was created." }),
	updated_at: Timestamp.annotate({ description: "When the rule was last updated." }),
	created_by: UserId.annotate({ description: "Maple user ID of the rule's creator." }),
	updated_by: UserId.annotate({ description: "Maple user ID of the last editor." }),
}).annotate({
	identifier: "AlertRule",
	title: "Alert Rule",
	description:
		"A monitor that evaluates a built-in signal, query-builder query, or raw SQL over a rolling window and opens incidents when the threshold condition holds for enough consecutive checks. Metrics use the same query-builder path as metric charts. Notifications are delivered to the referenced alert destinations.",
	examples: [wireExample(alertRuleExample)],
})
export type V2AlertRule = typeof V2AlertRule.Type

const MutationTxidFields = {
	txid: Schema.optionalKey(PostgresTransactionId),
}

/** Returned by create/update: the rule plus optional Electric reconciliation metadata. */
export const V2AlertRuleMutationResponse = Schema.Struct({
	...V2AlertRule.fields,
	...MutationTxidFields,
}).annotate({
	identifier: "AlertRuleMutationResponse",
	title: "Alert rule mutation response",
	description:
		"The alert rule state after a create or update. `txid` is optional reconciliation metadata for ElectricSQL-integrated clients; other public API consumers do not need it.",
	examples: [wireExample({ ...alertRuleExample, txid: "81234" })],
})
export type V2AlertRuleMutationResponse = typeof V2AlertRuleMutationResponse.Type

export const V2AlertRuleDeleteResponse = Schema.Struct({
	id: AlertRulePublicId,
	object: Schema.Literal("alert_rule").annotate({
		description: 'The object type — always `"alert_rule"`.',
	}),
	deleted: Schema.Literal(true).annotate({
		description: "Always `true` — the rule no longer exists.",
	}),
	...MutationTxidFields,
}).annotate({
	identifier: "AlertRuleDeleteResponse",
	title: "Alert rule delete response",
	description: "Confirmation that an alert rule was deleted.",
	examples: [
		wireExample({
			id: "alrt_gU26thvJECdQvu54Ad9jiz",
			object: "alert_rule",
			deleted: true,
			txid: "81234",
		}),
	],
})
export type V2AlertRuleDeleteResponse = typeof V2AlertRuleDeleteResponse.Type

const createParamsFields = {
	name: NonEmptyString.annotate({
		description: "Human-readable name of the rule. Required, non-empty.",
		examples: ["Checkout error rate"],
	}),
	notes: Schema.optionalKey(Schema.NullOr(Schema.String)),
	notification_template: Schema.optionalKey(Schema.NullOr(AlertNotificationTemplate)),
	enabled: Schema.optionalKey(
		Schema.Boolean.annotate({ description: "Whether the rule starts enabled. Defaults to `true`." }),
	),
	thresholds: Schema.optionalKey(
		V2AlertThresholds.annotate({
			description:
				"Severity tiers (at most one `warning` and one `critical`). When set, `severity`, `threshold`, `threshold_upper` and `destination_ids` are ignored.",
		}),
	),
	severity: Schema.optionalKey(
		AlertSeverity.annotate({
			description: "Severity of a single-threshold rule. Required unless `thresholds` is set.",
			examples: ["critical"],
		}),
	),
	service_names: Schema.optionalKey(Schema.Array(Schema.String)),
	exclude_service_names: Schema.optionalKey(Schema.Array(Schema.String)),
	environments: Schema.optionalKey(
		Schema.Array(Schema.String).annotate({
			description:
				"Deployment environments to scope the rule to. Omit or pass `[]` for all environments.",
			examples: [["production"]],
		}),
	),
	anomaly_signals: Schema.optionalKey(
		Schema.Array(AnomalySignalType).annotate({
			description:
				"`anomaly` rules only: the detector signals to page on. Omit or pass `[]` for every signal.",
			examples: [["error_rate"]],
		}),
	),
	tags: Schema.optionalKey(AlertRuleTags),
	group_by: Schema.optionalKey(Schema.NullOr(GroupBy)),
	signal_type: AlertSignalType.annotate({
		description: "What the rule measures.",
		examples: ["error_rate"],
	}),
	comparator: AlertComparator.annotate({
		description:
			"Comparison operator. Range forms (`between` / `not_between`) also require `threshold_upper`.",
		examples: ["gt"],
	}),
	threshold: Schema.optionalKey(
		Schema.Number.annotate({
			description:
				"Threshold of a single-threshold rule. Error rates are 0–1 ratios. Required unless `thresholds` is set.",
			examples: [0.05],
		}),
	),
	threshold_upper: Schema.optionalKey(Schema.NullOr(Schema.Number)),
	window_minutes: PositiveInt.annotate({
		description: "Length of the evaluation window in minutes.",
		examples: [5],
	}),
	evaluation_interval_minutes: Schema.optionalKey(
		Schema.NullOr(AlertEvaluationIntervalMinutes).annotate({
			description: EVALUATION_INTERVAL_DESCRIPTION,
			examples: [10],
		}),
	),
	minimum_sample_count: Schema.optionalKey(NonNegativeInt),
	consecutive_breaches_required: Schema.optionalKey(PositiveInt),
	breaches_out_of: Schema.optionalKey(Schema.NullOr(AlertBreachWindow)),
	consecutive_healthy_required: Schema.optionalKey(PositiveInt),
	renotify_interval_minutes: Schema.optionalKey(PositiveInt),
	apdex_threshold_ms: Schema.optionalKey(Schema.NullOr(PositiveFloat)),
	query_builder_draft: Schema.optionalKey(Schema.NullOr(QueryBuilderDraftPassthrough)),
	raw_query_sql: Schema.optionalKey(Schema.NullOr(Schema.String)),
	raw_query_reducer: Schema.optionalKey(Schema.NullOr(QueryEngineAlertReducer)),
	alert_on_no_data: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Count a window with no data (e.g. a raw query returning no rows) as a breach, so a rule that goes blind opens an incident. Default `false`: such windows are skipped. On a rule with `group_by` it applies to each group: a group the rule has seen that stops reporting counts as a breach until it reports again, its incident is resolved by hand, or it has sent no data for 24 hours, when the rule stops expecting it and resolves the incident. Resolving by hand does not retire the group while a live alert flow handles the rule.",
		}),
	),
	destination_ids: Schema.optionalKey(
		Schema.Array(AlertDestinationPublicId).annotate({
			description: "Destinations (`dest_…`) of a single-threshold rule.",
		}),
	),
}

export const V2AlertRuleCreateParams = Schema.Struct(createParamsFields).annotate({
	identifier: "AlertRuleCreateParams",
	title: "Alert rule create parameters",
	description:
		"Request body for creating an alert rule. Signal-specific fields (`apdex_threshold_ms`, `query_builder_draft`, `raw_query_*`) are required by their respective `signal_type` and validated server-side.",
	examples: [
		wireExample({
			name: "Checkout error rate",
			severity: "critical",
			service_names: ["checkout"],
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			window_minutes: 5,
			destination_ids: ["dest_oybbpTBhtSFGShMjjLiCrh"],
		}),
	],
})
export type V2AlertRuleCreateParams = typeof V2AlertRuleCreateParams.Type

/** Every field optional: a true PATCH — omitted fields are left unchanged. */
export const V2AlertRuleUpdateParams = Schema.Struct({
	name: Schema.optionalKey(createParamsFields.name),
	thresholds: createParamsFields.thresholds,
	severity: createParamsFields.severity,
	signal_type: Schema.optionalKey(createParamsFields.signal_type),
	comparator: Schema.optionalKey(createParamsFields.comparator),
	threshold: createParamsFields.threshold,
	window_minutes: Schema.optionalKey(createParamsFields.window_minutes),
	evaluation_interval_minutes: createParamsFields.evaluation_interval_minutes,
	destination_ids: createParamsFields.destination_ids,
	breaches_out_of: createParamsFields.breaches_out_of,
	notes: createParamsFields.notes,
	notification_template: createParamsFields.notification_template,
	enabled: createParamsFields.enabled,
	service_names: createParamsFields.service_names,
	exclude_service_names: createParamsFields.exclude_service_names,
	environments: createParamsFields.environments,
	anomaly_signals: createParamsFields.anomaly_signals,
	tags: createParamsFields.tags,
	group_by: createParamsFields.group_by,
	threshold_upper: createParamsFields.threshold_upper,
	minimum_sample_count: createParamsFields.minimum_sample_count,
	consecutive_breaches_required: createParamsFields.consecutive_breaches_required,
	consecutive_healthy_required: createParamsFields.consecutive_healthy_required,
	renotify_interval_minutes: createParamsFields.renotify_interval_minutes,
	apdex_threshold_ms: createParamsFields.apdex_threshold_ms,
	query_builder_draft: createParamsFields.query_builder_draft,
	raw_query_sql: createParamsFields.raw_query_sql,
	raw_query_reducer: createParamsFields.raw_query_reducer,
	alert_on_no_data: createParamsFields.alert_on_no_data,
}).annotate({
	identifier: "AlertRuleUpdateParams",
	title: "Alert rule update parameters",
	description: "Request body for updating an alert rule. Omitted fields are left unchanged.",
	examples: [wireExample({ enabled: false })],
})
export type V2AlertRuleUpdateParams = typeof V2AlertRuleUpdateParams.Type

export const V2AlertRuleTestParams = Schema.Struct({
	rule: V2AlertRuleCreateParams,
	send_notification: Schema.optionalKey(
		Schema.Boolean.annotate({
			description: "Also deliver a test notification to the rule's destinations. Defaults to `false`.",
		}),
	),
}).annotate({
	identifier: "AlertRuleTestParams",
	title: "Alert rule test parameters",
	description: "Request body for a one-off evaluation of a rule definition against live data.",
})
export type V2AlertRuleTestParams = typeof V2AlertRuleTestParams.Type

export const V2AlertRuleTestResult = Schema.Struct({
	object: Schema.Literal("alert_rule.test_result").annotate({
		description: 'The object type — always `"alert_rule.test_result"`.',
	}),
	status: AlertEvaluationStatus.annotate({
		description:
			"The evaluation verdict: `breached`, `healthy`, or `skipped` (not enough samples / no data).",
		examples: ["breached"],
	}),
	value: Schema.NullOr(Schema.Number).annotate({
		description: "The observed value, or `null` when the check was skipped.",
		examples: [0.09],
	}),
	sample_count: Schema.Number.annotate({
		description: "Number of samples in the evaluated window.",
		examples: [132],
	}),
	threshold: Schema.Number,
	threshold_upper: Schema.NullOr(Schema.Number),
	comparator: AlertComparator,
	reason: Schema.String.annotate({
		description: "Human-readable explanation of the verdict.",
		examples: ["error rate 9.0% > threshold 5.0%"],
	}),
}).annotate({
	identifier: "AlertRuleTestResult",
	title: "Alert rule test result",
	description: "The outcome of a one-off rule evaluation against live data.",
	examples: [
		wireExample({
			object: "alert_rule.test_result",
			status: "breached",
			value: 0.09,
			sample_count: 132,
			threshold: 0.05,
			threshold_upper: null,
			comparator: "gt",
			reason: "error rate 9.0% > threshold 5.0%",
		}),
	],
})
export type V2AlertRuleTestResult = typeof V2AlertRuleTestResult.Type

export const V2AlertRulePreviewParams = Schema.Struct({
	rule: V2AlertRuleCreateParams,
	start_time: Timestamp.annotate({
		description: "Start of the preview range (ISO-8601 UTC), e.g. `2026-07-14T00:00:00.000Z`.",
	}),
	end_time: Timestamp.annotate({
		description: "End of the preview range (ISO-8601 UTC), e.g. `2026-07-15T00:00:00.000Z`.",
	}),
}).annotate({
	identifier: "AlertRulePreviewParams",
	title: "Alert rule preview parameters",
	description:
		"Request body for previewing what a rule definition would have observed over a historical range.",
})
export type V2AlertRulePreviewParams = typeof V2AlertRulePreviewParams.Type

const V2AlertRulePreviewPoint = Schema.Struct({
	bucket: Timestamp.annotate({ description: "End of the evaluation window this point describes." }),
	value: Schema.NullOr(Schema.Number),
	sample_count: Schema.Number,
	status: AlertEvaluationStatus,
	skip_reason: Schema.optionalKey(
		AlertSkipReason.annotate({
			description:
				"Set on `skipped` points: `no_data` (the window had no data), `below_min_samples`, or `no_value`.",
		}),
	),
	provisional: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Set on the trailing in-progress window: evaluated over less than a full window, so its value may still move.",
		}),
	),
	level: Schema.optionalKey(
		AlertSeverity.annotate({ description: "The highest tier this window breached, when any." }),
	),
}).annotate({ identifier: "AlertRulePreviewPoint", title: "Alert rule preview point" })

const V2AlertRulePreviewSeries = Schema.Struct({
	group_key: Schema.String.annotate({
		description: 'The group this series describes, or `"__total__"` for ungrouped rules.',
	}),
	points: Schema.Array(V2AlertRulePreviewPoint),
}).annotate({ identifier: "AlertRulePreviewSeries", title: "Alert rule preview series" })

const V2AlertRulePreviewFiringSpan = Schema.Struct({
	group_key: Schema.String,
	start: Timestamp,
	end: Timestamp,
	severity: AlertSeverity.annotate({
		description: "The incident's severity during this span. A span splits at each severity change.",
	}),
}).annotate({
	identifier: "AlertRulePreviewFiringSpan",
	title: "Alert rule preview firing span",
	description: "A span during which the rule's state machine would have held an open incident.",
})

export const V2AlertQueryTiming = Schema.Struct({
	elapsed_ms: Schema.NullOr(Schema.Number).annotate({
		description:
			"Milliseconds one check of the latest window took, or null when it did not finish within `probe_limit_ms`.",
	}),
	failure: Schema.NullOr(Schema.Literals(["query_too_slow", "query_too_much_memory"])).annotate({
		description: "Why the check did not finish, when it did not.",
	}),
	probe_limit_ms: Schema.Number.annotate({
		description:
			"The longest any check may run (the limit at the slowest intervals), where timing stops.",
	}),
	interval_minutes: Schema.Number.annotate({ description: "The rule's check interval, in minutes." }),
	limit_ms: Schema.Number.annotate({
		description:
			"The query time limit at that interval: 5s under 5 minutes, 15s at 5, 25s at 10 or more.",
	}),
	fits_interval_minutes: Schema.Array(AlertEvaluationIntervalMinutes).annotate({
		description: "Check intervals whose time limit the query fits with a fifth to spare.",
	}),
}).annotate({
	identifier: "AlertQueryTiming",
	title: "Alert query timing",
	description: "How long one check of a raw SQL rule takes, timed once on the latest window.",
})

export const V2AlertRulePreviewResult = Schema.Struct({
	object: Schema.Literal("alert_rule.preview").annotate({
		description: 'The object type — always `"alert_rule.preview"`.',
	}),
	bucket_seconds: Schema.Number.annotate({ description: "Width of each preview bucket, in seconds." }),
	window_minutes: Schema.Number,
	threshold: Schema.Number,
	threshold_upper: Schema.NullOr(Schema.Number),
	thresholds: V2AlertThresholds,
	comparator: AlertComparator,
	truncated_to_start: Schema.NullOr(Timestamp).annotate({
		description: "Set when the requested range was clamped to the preview bucket cap.",
	}),
	series: Schema.Array(V2AlertRulePreviewSeries),
	would_fire: Schema.Array(V2AlertRulePreviewFiringSpan).annotate({
		description: "Spans during which the rule would have held an open incident.",
	}),
	query_timing: Schema.optionalKey(V2AlertQueryTiming).annotate({
		description: "Raw SQL rules only: one check timed against the time limit of the rule's interval.",
	}),
	series_failure: Schema.optionalKey(AlertSeriesFailure).annotate({
		description:
			"Raw SQL rules only: `series` is empty. `query_too_slow` / `query_too_much_memory`: the range was too heavy to chart within the longest limit (`query_timing` still says whether one check fits; preview a shorter range). `not_time_grouped`: the SQL returns no `bucket` column, so it has one value for the whole range and no per-window series; select `$__timeGroup(<time column>) AS bucket` to chart it.",
	}),
}).annotate({
	identifier: "AlertRulePreviewResult",
	title: "Alert rule preview result",
	description:
		"Evaluator-faithful preview of a rule over a historical range: the per-window observations the scheduler would have computed, and when incidents would have fired.",
	examples: [
		wireExample({
			object: "alert_rule.preview",
			bucket_seconds: 300,
			window_minutes: 5,
			threshold: 0.05,
			threshold_upper: null,
			thresholds: alertRuleExample.thresholds,
			comparator: "gt",
			truncated_to_start: null,
			series: [
				{
					group_key: "__total__",
					points: [
						{
							bucket: "2026-07-15T09:10:00.000Z",
							value: 0.09,
							sample_count: 132,
							status: "breached",
						},
					],
				},
			],
			would_fire: [
				{
					group_key: "__total__",
					start: "2026-07-15T09:10:00.000Z",
					end: "2026-07-15T09:40:00.000Z",
					severity: "critical",
				},
			],
		}),
	],
})
export type V2AlertRulePreviewResult = typeof V2AlertRulePreviewResult.Type

export const V2AlertCheck = Schema.Struct({
	object: Schema.Literal("alert_check").annotate({
		description: 'The object type — always `"alert_check"`.',
	}),
	timestamp: Timestamp.annotate({ description: "When the check was recorded." }),
	group_key: Schema.String.annotate({
		description: 'The evaluated group, or `"__total__"` for ungrouped rules.',
		examples: ["__total__"],
	}),
	status: AlertCheckStatus.annotate({
		description: "`breached`, `healthy`, `skipped`, or `error` (the evaluation query failed).",
		examples: ["breached"],
	}),
	skip_reason: Schema.NullOr(AlertSkipReason).annotate({
		description:
			"Why a `skipped` check skipped: `no_data` (the window had no data, e.g. a raw query returned no rows), `below_min_samples`, or `no_value`. `null` on other checks and on checks recorded before this field existed.",
	}),
	signal_type: AlertSignalType,
	comparator: AlertComparator,
	threshold: Schema.Number,
	threshold_upper: Schema.NullOr(Schema.Number),
	observed_value: Schema.NullOr(Schema.Number),
	sample_count: Schema.Number,
	window_minutes: Schema.Number,
	window_start: Timestamp,
	window_end: Timestamp,
	consecutive_breaches: Schema.Number,
	consecutive_healthy: Schema.Number,
	incident_id: Schema.NullOr(AlertIncidentPublicId).annotate({
		description: "The incident (`inc_…`) this check opened or continued, or `null`.",
	}),
	incident_transition: AlertIncidentTransition.annotate({
		description:
			"How this check moved the incident state machine: `none`, `opened`, `continued`, or `resolved`. A change of severity is `continued`; see `level`.",
		examples: ["opened"],
	}),
	level: Schema.NullOr(AlertSeverity).annotate({
		description:
			"The highest severity tier this check breached, or `null` when none did (and on checks recorded before tiers).",
		examples: ["critical"],
	}),
	evaluation_duration_ms: Schema.Number,
	error_message: Schema.NullOr(Schema.String).annotate({
		description: "Why the evaluation failed — populated only on `error` checks.",
	}),
	error_category: Schema.NullOr(Schema.String).annotate({
		description: 'Failure category (e.g. `"validation"`) — populated only on `error` checks.',
	}),
}).annotate({
	identifier: "AlertCheck",
	title: "Alert Check",
	description:
		"One recorded evaluation of an alert rule: the observed value, the verdict, and how it moved the incident state machine. Checks form the rule's audit trail.",
	examples: [
		wireExample({
			object: "alert_check",
			timestamp: "2026-07-15T09:10:00.000Z",
			group_key: "__total__",
			status: "breached",
			skip_reason: null,
			signal_type: "error_rate",
			comparator: "gt",
			threshold: 0.05,
			threshold_upper: null,
			observed_value: 0.09,
			sample_count: 132,
			window_minutes: 5,
			window_start: "2026-07-15T09:05:00.000Z",
			window_end: "2026-07-15T09:10:00.000Z",
			consecutive_breaches: 2,
			consecutive_healthy: 0,
			incident_id: "inc_tC4d9V79DCDzgbGKhAnff9",
			incident_transition: "opened",
			level: "critical",
			evaluation_duration_ms: 412,
			error_message: null,
			error_category: null,
		}),
	],
})
export type V2AlertCheck = typeof V2AlertCheck.Type

const ChecksQuery = Schema.Struct({
	...ListQuery.fields,
	group_key: Schema.optional(
		Schema.String.annotate({
			description: "Only return checks for this group key.",
			examples: ["__total__"],
		}),
	),
	since: Schema.optional(
		Timestamp.annotate({
			description: "Only return checks recorded at or after this time (ISO-8601 UTC).",
		}),
	),
	until: Schema.optional(
		Timestamp.annotate({
			description: "Only return checks recorded before this time (ISO-8601 UTC).",
		}),
	),
	status: Schema.optional(
		AlertCheckStatus.annotate({
			description: "Only return checks with this evaluation status.",
		}),
	),
}).annotate({
	identifier: "AlertCheckListQuery",
	title: "Alert check list query",
	description: "Pagination plus optional group/time filters for a rule's check history.",
})

const [alertForbidden, alertValidation, alertPersistence, alertRuleNotFound] = publicErrors(
	AlertForbiddenError,
	AlertValidationError,
	AlertPersistenceError,
	AlertRuleNotFoundError,
)
/**
 * Delivery fails as one of four classes, split by whether the failure is worth
 * retrying (see `alerts.ts`). All four must be declared here — an endpoint that
 * can produce an error it cannot encode answers 500 instead of the real status.
 */
const alertDeliveryErrors = publicErrors(
	AlertDeliveryError,
	AlertDeliveryAuthError,
	AlertDeliveryTargetMissingError,
	AlertDeliveryRejectedError,
)
const alertRuleDestinationNotFound = publicError(AlertRuleDestinationNotFoundError)
const alertRuleStoredConfigInvalid = publicError(AlertRuleStoredConfigInvalidError)
const alertDestinationStorageErrors = publicErrors(
	AlertDestinationDecryptionError,
	AlertDestinationStoredConfigInvalidError,
)

const AlertRuleList = ListOf(V2AlertRule).annotate({
	identifier: "AlertRuleList",
	title: "Alert rule list",
	description: "A cursor-paginated page of alert rules.",
})

const AlertCheckList = ListOf(V2AlertCheck).annotate({
	identifier: "AlertCheckList",
	title: "Alert check list",
	description: "A cursor-paginated page of alert checks, newest first.",
})

const AlertCheckSummaryQuery = Schema.Struct({
	since: Timestamp.annotate({
		description: "Start of the summary window (inclusive), ISO-8601 UTC.",
	}),
	until: Timestamp.annotate({
		description: "End of the summary window (inclusive), ISO-8601 UTC.",
	}),
}).annotate({
	identifier: "AlertCheckSummaryQuery",
	title: "Alert check summary query",
})

const AlertCheckSummaryTotals = Schema.Struct({
	total: Schema.Number,
	breached: Schema.Number,
	healthy: Schema.Number,
	skipped: Schema.Number,
	error: Schema.Number,
	transitions: Schema.Number,
})

const AlertCheckSummaryPoint = Schema.Struct({
	bucket: Timestamp,
	group_key: Schema.String,
	total_count: Schema.Number,
	breached_count: Schema.Number,
	healthy_count: Schema.Number,
	skipped_count: Schema.Number,
	error_count: Schema.Number,
	transition_count: Schema.Number,
	observed_value: Schema.NullOr(Schema.Number),
	threshold: Schema.Number,
})

const AlertCheckSummary = Schema.Struct({
	object: Schema.Literal("alert_check.summary"),
	bucket_seconds: Schema.Number,
	top_group_keys: Schema.Array(Schema.String),
	totals: AlertCheckSummaryTotals,
	points: Schema.Array(AlertCheckSummaryPoint),
}).annotate({
	identifier: "AlertCheckSummary",
	title: "Alert check summary",
	description:
		"Adaptive time buckets for up to one year of checks. The busiest 20 groups are preserved and the remainder is returned as `__other__`.",
})

export class V2AlertRulesApiGroup extends HttpApiGroup.make("alertRules")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: ListQuery,
			success: AlertRuleList,
			error: [V2ParameterInvalid.schema, alertPersistence, alertRuleStoredConfigInvalid],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "listAlertRules",
				summary: "List alert rules",
				description:
					"Returns your organization's alert rules, most recently created first. Cursor-paginated. Requires the `alerts:read` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("create", "/", {
			payload: V2AlertRuleCreateParams,
			success: V2AlertRuleMutationResponse,
			error: [
				V2ParameterInvalid.schema,
				alertForbidden,
				alertValidation,
				alertPersistence,
				alertRuleDestinationNotFound,
			],
		})
			.annotate(EndpointAccess, handlerChecks("alerts:manage", "query:sql"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "createAlertRule",
					summary: "Create an alert rule",
					description:
						"Creates an alert rule. Referenced `destination_ids` must exist. Requires an org-admin or engineer role and the `alerts:write` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: AlertRulePublicId },
			success: V2AlertRule,
			error: [alertPersistence, alertRuleNotFound, alertRuleStoredConfigInvalid],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getAlertRule",
				summary: "Retrieve an alert rule",
				description:
					"Returns a single alert rule by its `alrt_…` ID. Requires the `alerts:read` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.patch("update", "/:id", {
			params: { id: AlertRulePublicId },
			payload: V2AlertRuleUpdateParams,
			success: V2AlertRuleMutationResponse,
			error: [
				V2ParameterInvalid.schema,
				alertForbidden,
				alertValidation,
				alertPersistence,
				alertRuleNotFound,
				alertRuleDestinationNotFound,
				alertRuleStoredConfigInvalid,
			],
		})
			.annotate(EndpointAccess, handlerChecks("alerts:manage", "query:sql"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "updateAlertRule",
					summary: "Update an alert rule",
					description:
						'Updates an alert rule. Omitted fields are left unchanged — `{"enabled": false}` pauses a rule without touching its condition. Requires an org-admin or engineer role and the `alerts:write` scope.',
				}),
			),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/:id", {
			params: { id: AlertRulePublicId },
			success: V2AlertRuleDeleteResponse,
			error: [alertForbidden, alertValidation, alertPersistence, alertRuleNotFound],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "deleteAlertRule",
				summary: "Delete an alert rule",
				description:
					"Permanently deletes an alert rule and its incident history linkage. Requires an org-admin or engineer role and the `alerts:write` scope.",
			}),
		),
	)
	.add(
		HttpApiEndpoint.post("test", "/test", {
			payload: V2AlertRuleTestParams,
			success: V2AlertRuleTestResult,
			error: [
				V2ParameterInvalid.schema,
				alertForbidden,
				alertValidation,
				alertPersistence,
				alertRuleDestinationNotFound,
				...alertDeliveryErrors,
				...alertDestinationStorageErrors,
				...V2WarehouseErrors,
				...V2QueryEngineRouteErrors,
			],
		})
			// It answers with the rule's live result, so it reads telemetry.
			.annotate(EndpointAccess, [
				requires("telemetry:read"),
				handlerChecks("alerts:manage", "query:sql"),
			])
			.annotate(AuditedRead, "telemetry.read")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "testAlertRule",
					summary: "Test an alert rule",
					description:
						"Evaluates a rule definition once against live data without saving it, optionally delivering a test notification. Requires an org-admin or engineer role, the `alerts:write` scope, and read scopes for the telemetry the rule queries (`traces:read` for the built-in signals, the draft's source for `builder_query`, and all of `traces:read`, `logs:read`, `metrics:read` for `raw_query`).",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("preview", "/preview", {
			payload: V2AlertRulePreviewParams,
			success: V2AlertRulePreviewResult,
			error: [
				V2ParameterInvalid.schema,
				alertForbidden,
				alertValidation,
				...V2WarehouseErrors,
				...V2QueryEngineRouteErrors,
			],
		})
			.annotate(EndpointAccess, [
				requires("telemetry:read"),
				handlerChecks("alerts:manage", "query:sql"),
			])
			.annotate(AuditedRead, "telemetry.read")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "previewAlertRule",
					summary: "Preview an alert rule",
					description:
						"Replays a rule definition over a historical range and returns the per-window observations and would-have-fired spans. Read-only (sends nothing). Requires the `alerts:read` scope (`alerts:write` for `raw_query`) plus read scopes for the telemetry the rule queries (`traces:read` for the built-in signals, the draft's source for `builder_query`, and all of `traces:read`, `logs:read`, `metrics:read` for `raw_query`).",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("checks", "/:id/checks", {
			params: { id: AlertRulePublicId },
			query: ChecksQuery,
			success: AlertCheckList,
			error: [
				V2ParameterInvalid.schema,
				alertPersistence,
				alertRuleNotFound,
				...V2ManagedWarehouseErrors,
			],
		})
			.annotate(EndpointAccess, requires("telemetry:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listAlertRuleChecks",
					summary: "List a rule's checks",
					description:
						"Returns the rule's recorded evaluations (its audit trail), newest first, optionally filtered by group key and time range. Requires the `alerts:read` scope.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("checksSummary", "/:id/checks/summary", {
			params: { id: AlertRulePublicId },
			query: AlertCheckSummaryQuery,
			success: AlertCheckSummary,
			error: [alertValidation, alertPersistence, alertRuleNotFound, ...V2ManagedWarehouseErrors],
		})
			.annotate(EndpointAccess, requires("telemetry:read"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "summarizeAlertRuleChecks",
					summary: "Summarize a rule's checks",
					description:
						"Returns adaptive check-history buckets for a range of up to 365 days. Requires the `alerts:read` scope.",
				}),
			),
	)
	.prefix("/v2/alerts/rules")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Alert Rules",
			description:
				"Monitors over your telemetry: error rate, latency percentiles, Apdex, throughput, metrics, query-builder queries, and raw SQL. Rules evaluate on a rolling window, open incidents after consecutive breaches, and notify their alert destinations. Mutations are admin-only.",
		}),
	)
	.annotate(EndpointAccess, handlerChecks("alerts:manage")) {}
