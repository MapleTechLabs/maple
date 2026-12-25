import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Effect, Option, Schema, String as Str } from "effect"
import { MAX_RAW_SQL_ALERT_GROUPS } from "@maple/domain/raw-sql"
import { toMcpHttpError } from "../lib/map-http-error"
import { CurrentMcpTenant } from "../tenant"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import {
	ALERT_EVALUATION_INTERVALS,
	AlertRuleUpsertRequest,
	MAX_ALERT_WINDOW_MINUTES,
	QueryBuilderQueryDraftSchema,
	type AlertComparator,
	type AlertSignalType,
} from "@maple/domain/http"
import {
	ALERT_COMPARATORS,
	ALERT_REDUCERS,
	ALERT_SEVERITIES,
	ALERT_SIGNAL_TYPES,
	ANOMALY_SIGNAL_TYPES,
	ANOMALY_SIGNALS_DESCRIPTION,
	BREACHES_OUT_OF_DESCRIPTION,
	checkAnomalyCondition,
	checkBreachWindow,
	checkRuleCondition,
	COMPARATOR_DESCRIPTION,
	RECOVERY_VALUE_DESCRIPTION,
	renderRuleWrite,
	ruleConfigWarnings,
	ruleWriteInputErrors,
	TAGS_DESCRIPTION,
	THRESHOLD_UPPER_DESCRIPTION,
	toAlertRuleRow,
} from "../lib/alert-rules"
import { firstEvaluation } from "../lib/alert-rule-evaluation"
import * as P from "../lib/params"

const decodeAlertRuleRequest = Schema.decodeUnknownEffect(AlertRuleUpsertRequest)

interface AlertTemplate {
	readonly signalType: AlertSignalType
	readonly comparator: AlertComparator
	readonly defaultThreshold: number
	readonly groupBy?: ReadonlyArray<string>
	readonly apdexThresholdMs?: number
}

const TEMPLATE_NAMES = [
	"high_error_rate",
	"slow_p95",
	"slow_p99",
	"low_apdex",
	"throughput_drop",
	"custom",
] as const
type TemplateName = Exclude<(typeof TEMPLATE_NAMES)[number], "custom">

const ALERT_TEMPLATES = {
	high_error_rate: {
		signalType: "error_rate",
		comparator: "gt",
		defaultThreshold: 0.05,
		// Group per service by default. Ungrouped, the rule evaluates one org-wide
		// ratio whose denominator is every entry span in the org, so a service can be
		// failing outright and still not move a 5% threshold.
		groupBy: ["service.name"],
	},
	slow_p95: { signalType: "p95_latency", comparator: "gt", defaultThreshold: 1000 },
	slow_p99: { signalType: "p99_latency", comparator: "gt", defaultThreshold: 2000 },
	low_apdex: { signalType: "apdex", comparator: "lt", defaultThreshold: 0.8, apdexThresholdMs: 500 },
	throughput_drop: { signalType: "throughput", comparator: "lt", defaultThreshold: 100 },
} satisfies Record<TemplateName, AlertTemplate>

export const CreateAlertRuleParameters = Schema.Struct({
	name: P.text("Rule name"),
	destination_ids: P.resourceIdList(
		"alertDestination",
		"Required, at least one: destination IDs to notify, from list_alert_destinations",
		{ blankIsEmpty: true },
	),
	template: P.optionalOneOf(
		TEMPLATE_NAMES,
		"Preset for signal_type, comparator and threshold; signal_type and comparator you pass are ignored, threshold overrides. " +
			"high_error_rate: error_rate > 0.05, grouped by service.name unless services is set. slow_p95: p95_latency > 1000 ms. slow_p99: p99_latency > 2000 ms. " +
			"low_apdex: apdex < 0.8 with apdex_threshold_ms 500. throughput_drop: throughput < 100 requests in the window. " +
			"Omit (or pass custom) to set the three yourself.",
	),
	severity: P.optionalOneOf(ALERT_SEVERITIES, "Alert severity (default: warning)"),
	threshold: P.optionalNumber(
		"The value compared against. Units: error_rate and apdex are 0-1 ratios, latency is milliseconds, throughput is the number of requests in window_minutes. Overrides the template's.",
	),
	threshold_upper: P.optionalNumber(THRESHOLD_UPPER_DESCRIPTION),
	recovery_value: P.optionalNumber(RECOVERY_VALUE_DESCRIPTION),
	window_minutes: P.optionalNumber(
		`Evaluation window in minutes, at most ${MAX_ALERT_WINDOW_MINUTES} (default: 5)`,
	),
	evaluation_interval_minutes: P.optionalNullableNumberOneOf(
		ALERT_EVALUATION_INTERVALS,
		'Minutes between checks, at most window_minutes. A raw_query rule checked less often gets a longer query time limit: 5s under 5 min, 15s at 5, 25s at 10 or more. Omit (or pass "auto") to derive it: a fifth of the window, 1 to 5.',
	),
	services: P.optionalList("Service names to scope the alert to"),
	tags: P.optionalList(TAGS_DESCRIPTION),
	environments: P.optionalList(
		"Deployment environments to scope the alert to (e.g. 'production'). Omit for all environments. Ignored for builder_query / raw_query, which filter inside their own query.",
	),
	enabled: P.optionalFlag("Whether the rule evaluates (default true)"),
	// Custom-mode params (used when template is 'custom' or omitted)
	signal_type: P.optionalOneOf(
		ALERT_SIGNAL_TYPES,
		"What the rule measures. builder_query takes query_builder_draft, raw_query takes raw_query_sql, anomaly pages on the anomaly detector's incidents (see anomaly_signals). " +
			// Load-bearing caveat, not filler: without it an agent will happily create a
			// rule that can never fire. Compressed, not dropped.
			"All other signals are computed over each service's ENTRY spans (Server and Consumer kinds, plus trace roots), so queue workers and cron jobs are measured. " +
			"A service that fails on child spans but returns success from its entry span (audit_setup STAT-04 lists them) reads healthy at any threshold. Use raw_query there or rely on error-issue notifications.",
	),
	comparator: P.optionalOneOf(
		ALERT_COMPARATORS,
		`How the observed value is compared with threshold. ${COMPARATOR_DESCRIPTION} Ignored when a template is set.`,
	),
	anomaly_signals: P.optionalOneOfList(ANOMALY_SIGNAL_TYPES, ANOMALY_SIGNALS_DESCRIPTION),
	group_by: P.optionalList(
		"Evaluate one value per group. Built-in tokens: service.name, span.name, status.code, http.method, severity; attribute keys as attr.<key> (e.g. attr.http.route); one resource attribute key as resource.<key> (e.g. resource.k8s.pod.name).",
	),
	minimum_sample_count: P.optionalNumber(
		"Skip evaluation below this many samples in the window (default: 0). For raw_query it sums the `samples` column; without one each returned row counts as 1, so it gates on buckets, not events.",
	),
	alert_on_no_data: P.optionalFlag(
		"Count a window with no data as a breach, so a rule whose query stops matching opens an incident instead of going quiet (default false: such windows are skipped). With group_by it applies per group: a group the rule has seen that stops reporting breaches, until it reports again, its incident is resolved by hand, or it has sent no data for 24 hours, when the rule stops expecting it and resolves the incident. Resolving by hand does not retire the group while a live alert flow handles the rule.",
	),
	consecutive_breaches: P.optionalNumber("Consecutive breaches before alerting (default: 2)"),
	breaches_out_of: P.optionalNumber(BREACHES_OUT_OF_DESCRIPTION),
	consecutive_healthy: P.optionalNumber("Consecutive healthy evaluations before resolving (default: 2)"),
	renotify_interval_minutes: P.optionalNumber("Re-notification interval in minutes (default: 30)"),
	apdex_threshold_ms: P.optionalNumber(
		"Response time counted as satisfactory, in ms. Required for signal_type=apdex.",
	),
	query_builder_draft: P.optionalJson(
		QueryBuilderQueryDraftSchema,
		"The query to evaluate, in the query-builder draft shape dashboard custom-query widgets use ({ id, name, dataSource, aggregation, whereClause, groupBy, ... }). Required for signal_type=builder_query.",
	),
	raw_query_sql: P.optionalText(
		`ClickHouse SQL returning a numeric \`value\` column and optional \`group\` / \`samples\` columns (\`samples\` is the event count behind each row; it feeds minimum_sample_count). A query returning no rows is a no-data check, not a healthy one. Must reference $__orgFilter and $__timeFilter(col); $__startTime, $__endTime and $__interval_s are also available. At most ${MAX_RAW_SQL_ALERT_GROUPS} distinct groups. Required for signal_type=raw_query.`,
	),
	raw_query_reducer: P.optionalOneOf(
		ALERT_REDUCERS,
		"How several raw_query rows collapse into one value (default identity: the single row's value).",
	),
	notification_title: P.optionalText(
		"Custom notification title template. Supports {{ variable }} substitution, e.g. " +
			'"{{ event.emoji }} {{ rule.name }}: {{ event.label }}". Omit for the built-in format. ' +
			"Variables: rule.name, severity, signal.label, comparator.label, threshold, value, observed.summary, group, window, links.app, links.chat.",
	),
	notification_body: P.optionalText(
		"Custom notification body template (Markdown). Supports {{ variable }} substitution and " +
			'{{#if key}}…{{/if}} blocks, e.g. "*Severity:* {{ severity }}\\n*Observed:* {{ observed.summary }}". Omit for the built-in format.',
	),
	escalation_chain_id: P.optionalResourceId(
		"escalationChain",
		"Escalation chain an incident starts on top of destination_ids, paging step by step until acknowledged (from list_escalation_chains)",
	),
})

const invalid = (message: string, parameter: string, example?: string) =>
	Effect.fail(
		new McpInvalidInputError({
			message,
			parameter,
			...Option.match(Option.fromUndefinedOr(example), {
				onNone: () => undefined,
				onSome: (example) => ({ example }),
			}),
		}),
	)

/** The upsert request the params describe, before the domain schema checks it. */
export const buildAlertRuleRequest = Effect.fnUntraced(function* (
	params: typeof CreateAlertRuleParameters.Type,
) {
	const template: AlertTemplate | undefined =
		params.template === undefined || params.template === "custom"
			? undefined
			: ALERT_TEMPLATES[params.template]
	const signalType = template?.signalType ?? params.signal_type
	// An anomaly rule's comparator and tier values are pinned by the server; these are placeholders.
	const anomaly = signalType === "anomaly"
	const comparator = anomaly ? "gte" : (template?.comparator ?? params.comparator)
	const threshold = anomaly ? 0 : (params.threshold ?? template?.defaultThreshold)

	if (signalType === undefined) {
		return yield* invalid(
			"signal_type is required (or use a template).",
			"signal_type",
			'signal_type="error_rate" comparator="gt" threshold=0.05, or template="high_error_rate"',
		)
	}
	if (comparator === undefined) {
		return yield* invalid(
			"comparator is required (or use a template). Values: gt (>), gte (>=), lt (<), lte (<=), eq, neq, between and not_between (with threshold_upper).",
			"comparator",
			'comparator="gt" threshold=0.05',
		)
	}
	if (threshold === undefined) {
		return yield* invalid(
			"threshold is required (or use a template).",
			"threshold",
			"threshold=0.05 (for 5% error rate)",
		)
	}

	const thresholdUpper = Option.getOrNull(Option.fromUndefinedOr(params.threshold_upper))
	const recoveryValue = Option.getOrNull(Option.fromUndefinedOr(params.recovery_value))
	if (anomaly) {
		yield* checkAnomalyCondition(params)
	} else {
		yield* checkRuleCondition({ comparator, threshold, thresholdUpper, recoveryValue })
		yield* checkBreachWindow({
			breachesRequired: Option.getOrElse(Option.fromUndefinedOr(params.consecutive_breaches), () => 2),
			breachesOutOf: Option.getOrNull(Option.fromUndefinedOr(params.breaches_out_of)),
		})
	}

	const apdexThresholdMs = params.apdex_threshold_ms ?? template?.apdexThresholdMs
	if (signalType === "apdex" && (apdexThresholdMs ?? 0) === 0) {
		return yield* invalid(
			"signal_type=apdex requires apdex_threshold_ms (milliseconds defining satisfactory response time).",
			"apdex_threshold_ms",
			'signal_type="apdex" apdex_threshold_ms=500 comparator="lt" threshold=0.8',
		)
	}
	if (signalType === "builder_query" && params.query_builder_draft === undefined) {
		return yield* invalid(
			"signal_type=builder_query requires query_builder_draft: a query-builder draft (the same shape dashboard custom-query widgets use).",
			"query_builder_draft",
			'{"id":"a","name":"A","dataSource":"traces","aggregation":"error_rate","whereClause":"","groupBy":["none"]}',
		)
	}
	if (signalType === "raw_query") {
		if (params.raw_query_sql === undefined) {
			return yield* invalid(
				"signal_type=raw_query requires raw_query_sql: ClickHouse SQL returning a numeric `value` column (optional `group`, `samples` columns). Must reference $__orgFilter and $__timeFilter(col); may also use $__startTime, $__endTime, and $__interval_s.",
				"raw_query_sql",
			)
		}
		if (!Str.includes("$__orgFilter")(params.raw_query_sql)) {
			return yield* invalid(
				"raw_query_sql must reference $__orgFilter for org scoping",
				"raw_query_sql",
			)
		}
		if (!Str.includes("$__timeFilter(")(params.raw_query_sql)) {
			return yield* invalid(
				"raw_query_sql must reference $__timeFilter(...) to bound alert reads",
				"raw_query_sql",
			)
		}
	}

	const services = params.services !== undefined && params.services.length > 0 ? params.services : undefined
	const groupBy = params.group_by !== undefined && params.group_by.length > 0 ? params.group_by : undefined
	// A template's groupBy is a default, not an assertion. Grouping and an explicit
	// service scope are mutually exclusive, so an inherited groupBy must step aside
	// for a caller-supplied service; an explicit group_by is left to be rejected on its own terms.
	const effectiveGroupBy = groupBy ?? (services === undefined ? template?.groupBy : undefined)
	const severity = params.severity ?? "warning"
	// A chain and a recovery value live on a tier, so a rule with either is sent as its single tier.
	const escalationChainId =
		params.escalation_chain_id === undefined
			? undefined
			: yield* P.decodeResourceId("escalationChain", "escalation_chain_id")(params.escalation_chain_id)

	return {
		name: params.name,
		severity,
		signalType,
		comparator,
		threshold,
		windowMinutes: params.window_minutes ?? 5,
		...(params.evaluation_interval_minutes == null
			? undefined
			: { evaluationIntervalMinutes: params.evaluation_interval_minutes }),
		destinationIds: params.destination_ids,
		...(thresholdUpper === null ? undefined : { thresholdUpper }),
		...(escalationChainId === undefined && recoveryValue === null
			? undefined
			: {
					thresholds: [
						{
							severity,
							value: threshold,
							upper: thresholdUpper,
							recoveryValue,
							destinationIds: params.destination_ids,
							...Option.match(Option.fromUndefinedOr(escalationChainId), {
								onNone: () => undefined,
								onSome: (escalationChainId) => ({ escalationChainId }),
							}),
						},
					],
				}),
		...(params.tags === undefined || params.tags.length === 0 ? undefined : { tags: params.tags }),
		...Option.match(Option.fromUndefinedOr(params.breaches_out_of), {
			onNone: () => undefined,
			onSome: (breaches_out_of) => ({ breachesOutOf: breaches_out_of }),
		}),
		...Option.match(Option.fromUndefinedOr(params.enabled), {
			onNone: () => undefined,
			onSome: (enabled) => ({ enabled }),
		}),
		...Option.match(Option.fromUndefinedOr(services), {
			onNone: () => undefined,
			onSome: (services) => ({ serviceNames: services }),
		}),
		...(params.environments === undefined || params.environments.length === 0
			? undefined
			: { environments: params.environments }),
		...Option.match(Option.fromUndefinedOr(params.anomaly_signals), {
			onNone: () => undefined,
			onSome: (anomaly_signals) => ({ anomalySignals: anomaly_signals }),
		}),
		...Option.match(Option.fromUndefinedOr(effectiveGroupBy), {
			onNone: () => undefined,
			onSome: (effectiveGroupBy) => ({ groupBy: effectiveGroupBy }),
		}),
		...Option.match(Option.fromUndefinedOr(params.minimum_sample_count), {
			onNone: () => undefined,
			onSome: (minimum_sample_count) => ({ minimumSampleCount: minimum_sample_count }),
		}),
		...Option.match(Option.fromUndefinedOr(params.alert_on_no_data), {
			onNone: () => undefined,
			onSome: (alert_on_no_data) => ({ alertOnNoData: alert_on_no_data }),
		}),
		...Option.match(Option.fromUndefinedOr(params.consecutive_breaches), {
			onNone: () => undefined,
			onSome: (consecutive_breaches) => ({ consecutiveBreachesRequired: consecutive_breaches }),
		}),
		...Option.match(Option.fromUndefinedOr(params.consecutive_healthy), {
			onNone: () => undefined,
			onSome: (consecutive_healthy) => ({ consecutiveHealthyRequired: consecutive_healthy }),
		}),
		...Option.match(Option.fromUndefinedOr(params.renotify_interval_minutes), {
			onNone: () => undefined,
			onSome: (renotify_interval_minutes) => ({ renotifyIntervalMinutes: renotify_interval_minutes }),
		}),
		...Option.match(Option.fromUndefinedOr(apdexThresholdMs), {
			onNone: () => undefined,
			onSome: (apdexThresholdMs) => ({ apdexThresholdMs }),
		}),
		...Option.match(Option.fromUndefinedOr(params.query_builder_draft), {
			onNone: () => undefined,
			onSome: (query_builder_draft) => ({ queryBuilderDraft: query_builder_draft }),
		}),
		...Option.match(Option.fromUndefinedOr(params.raw_query_sql), {
			onNone: () => undefined,
			onSome: (raw_query_sql) => ({ rawQuerySql: raw_query_sql }),
		}),
		...Option.match(Option.fromUndefinedOr(params.raw_query_reducer), {
			onNone: () => undefined,
			onSome: (raw_query_reducer) => ({ rawQueryReducer: raw_query_reducer }),
		}),
		// {{ variable }} substitution; omit both for the built-in format.
		...(params.notification_title === undefined && params.notification_body === undefined
			? undefined
			: {
					notificationTemplate: {
						...Option.match(Option.fromUndefinedOr(params.notification_title), {
							onNone: () => undefined,
							onSome: (notification_title) => ({ title: notification_title }),
						}),
						...Option.match(Option.fromUndefinedOr(params.notification_body), {
							onNone: () => undefined,
							onSome: (notification_body) => ({ body: notification_body }),
						}),
					},
				}),
	}
})

export function registerCreateAlertRuleTool(server: McpToolRegistrar) {
	server.define({
		name: "create_alert_rule",
		title: "Create Alert Rule",
		// The template names live on the `template` parameter, with their thresholds;
		// repeating them here cost tokens twice for one fact.
		description:
			"Create an alert rule. Pick a `template` for the common cases; otherwise pass signal_type, comparator and threshold yourself. " +
			"Optional: threshold_upper for a between range, recovery_value for hysteresis, breaches_out_of for N of M checks, tags. " +
			"destination_ids is required (at least one, from list_alert_destinations). escalation_chain_id adds step-by-step paging on top.",
		parameters: CreateAlertRuleParameters,
		aliases: { service_names: "services" },
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "alerts:manage",
		phrases: ["Creating an alert rule"],
		handler: Effect.fn("McpTool.createAlertRule")(function* (params) {
			const request = yield* buildAlertRuleRequest(params)
			const decoded = yield* decodeAlertRuleRequest(request).pipe(
				Effect.mapError(
					(error) => new McpInvalidInputError({ message: `Invalid alert rule: ${String(error)}` }),
				),
			)

			const tenant = yield* CurrentMcpTenant
			const alerts = yield* AlertRulesService

			const rule = yield* alerts
				.createRule(tenant.orgId, tenant.userId, tenant.permissions, decoded)
				.pipe(
					Effect.catchTags(ruleWriteInputErrors),
					Effect.catchTags({
						"@maple/http/errors/AlertForbiddenError": (error) =>
							Effect.fail(toMcpHttpError("create_alert_rule")(error)),
						"@maple/http/errors/AlertPersistenceError": (error) =>
							Effect.fail(toMcpHttpError("create_alert_rule")(error)),
					}),
				)

			const evaluated = yield* firstEvaluation(decoded, rule.enabled)
			const warnings = [...ruleConfigWarnings(rule), ...evaluated.warnings]
			return {
				rule: toAlertRuleRow(rule),
				...(warnings.length > 0 ? { warnings } : undefined),
				evaluation: evaluated.evaluation,
			}
		}),
		render: (output) =>
			renderRuleWrite("Alert Rule Created", output.rule, output.warnings, output.evaluation),
	})
}
