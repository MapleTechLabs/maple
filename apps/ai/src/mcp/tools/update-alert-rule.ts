import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Number as Num, Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { toMcpHttpError } from "../lib/map-http-error"
import { CurrentMcpTenant } from "../tenant"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { recoveryValueFits } from "@maple/backend-alerting/alert-thresholds"
import {
	ALERT_EVALUATION_INTERVALS,
	AlertRuleUpsertRequest,
	isRangeComparator,
	MAX_ALERT_WINDOW_MINUTES,
	QueryBuilderQueryDraftSchema,
	type AlertComparator,
	type AlertRuleDocument,
	type AlertThreshold,
	type EscalationChainId,
} from "@maple/domain/http"
import { MAX_RAW_SQL_ALERT_GROUPS } from "@maple/domain/raw-sql"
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
	clearedRecoveryWarnings,
	COMPARATOR_DESCRIPTION,
	defaultAnomalyRuleRefused,
	isDefaultAnomalyRule,
	RECOVERY_VALUE_DESCRIPTION,
	renderBulkRuleWrite,
	renderRuleWrite,
	ruleConfigWarnings,
	ruleNotFound,
	ruleNotFoundFromError,
	ruleWriteInputErrors,
	TAGS_DESCRIPTION,
	THRESHOLD_UPPER_DESCRIPTION,
	toAlertRuleRow,
} from "../lib/alert-rules"
import { firstEvaluation } from "../lib/alert-rule-evaluation"
import * as P from "../lib/params"

const decodeAlertRuleRequest = Schema.decodeUnknownEffect(AlertRuleUpsertRequest)

export const UpdateAlertRuleParameters = Schema.Struct({
	rule_id: P.optionalResourceId("alertRule", "Alert rule ID to update (use list_alert_rules to find IDs)"),
	rule_ids: P.optionalResourceIdList(
		"alertRule",
		'Apply the same change to several rules in one call instead of rule_id; ["*"] means every rule. name cannot be set in bulk',
	),
	name: P.optionalText("New rule name"),
	severity: P.optionalOneOf(ALERT_SEVERITIES, "Alert severity"),
	threshold: P.optionalNumber("Threshold value. E.g. 0.05 for 5% error rate, 1000 for 1s latency"),
	threshold_upper: P.optionalNumber(THRESHOLD_UPPER_DESCRIPTION),
	recovery_value: P.optionalNullableNumber(
		`${RECOVERY_VALUE_DESCRIPTION} Pass "none" to clear it. One the new threshold or comparator no longer fits is cleared, with a warning.`,
	),
	window_minutes: P.optionalNumber(`Evaluation window in minutes, at most ${MAX_ALERT_WINDOW_MINUTES}`),
	evaluation_interval_minutes: P.optionalNullableNumberOneOf(
		ALERT_EVALUATION_INTERVALS,
		'Minutes between checks, at most window_minutes. A raw_query rule checked less often gets a longer query time limit: 5s under 5 min, 15s at 5, 25s at 10 or more. Omit to keep the current one; pass "auto" to derive it from the window (a fifth, 1 to 5). Any edit also clears a slowdown the scheduler applied.',
	),
	services: P.optionalList("Service scope (replaces the current one; an empty list means all services)"),
	environments: P.optionalList(
		"Deployment environments to scope the alert to (replaces the current scope; pass an empty list for all environments). Ignored for builder_query / raw_query.",
	),
	tags: P.optionalList(`${TAGS_DESCRIPTION} Replaces the current tags; an empty list removes them.`),
	enabled: P.optionalFlag("Whether the rule is enabled"),
	destination_ids: P.optionalResourceIdList(
		"alertDestination",
		"Destination IDs to notify, from list_alert_destinations; replaces the current ones. A rule needs at least one",
	),
	add_destination_ids: P.optionalResourceIdList(
		"alertDestination",
		"Destination IDs to add, keeping the current ones",
	),
	remove_destination_ids: P.optionalResourceIdList(
		"alertDestination",
		"Destination IDs to remove, keeping the rest",
	),
	signal_type: P.optionalOneOf(
		ALERT_SIGNAL_TYPES,
		"What the rule measures. builder_query takes query_builder_draft, raw_query takes raw_query_sql, anomaly pages on the anomaly detector's incidents.",
	),
	anomaly_signals: P.optionalOneOfList(
		ANOMALY_SIGNAL_TYPES,
		`${ANOMALY_SIGNALS_DESCRIPTION} Replaces the current list; an empty list means every signal.`,
	),
	comparator: P.optionalOneOf(
		ALERT_COMPARATORS,
		`How the observed value is compared with threshold. ${COMPARATOR_DESCRIPTION}`,
	),
	group_by: P.optionalList(
		"Dimensions to evaluate the alert per-group (replaces the current grouping; an empty list removes it). " +
			"Built-in tokens: service.name, span.name, status.code, http.method, severity. Attribute keys: attr.<key>. One resource attribute key: resource.<key>.",
	),
	minimum_sample_count: P.optionalNumber(
		"Skip evaluation below this many samples in the window. For raw_query it sums the `samples` column; without one each returned row counts as 1.",
	),
	alert_on_no_data: P.optionalFlag(
		"Count a window with no data as a breach instead of skipping it. With group_by, a group the rule has seen that stops reporting breaches.",
	),
	consecutive_breaches: P.optionalNumber("Consecutive breaches before alerting"),
	breaches_out_of: P.optionalNullableNumber(
		`${BREACHES_OUT_OF_DESCRIPTION} Pass "none" to go back to breaches in a row.`,
	),
	consecutive_healthy: P.optionalNumber("Consecutive healthy evaluations before resolving"),
	renotify_interval_minutes: P.optionalNumber("Re-notification interval in minutes"),
	apdex_threshold_ms: P.optionalNumber("Apdex threshold in milliseconds (for signal_type=apdex)"),
	query_builder_draft: P.optionalJson(
		QueryBuilderQueryDraftSchema,
		"Query-builder draft, same shape as create_alert_rule (for signal_type=builder_query)",
	),
	raw_query_sql: P.optionalText(
		`ClickHouse SQL returning a numeric \`value\` column (for signal_type=raw_query), at most ${MAX_RAW_SQL_ALERT_GROUPS} groups. Must reference $__orgFilter and $__timeFilter(col).`,
	),
	raw_query_reducer: P.optionalOneOf(
		ALERT_REDUCERS,
		"How to collapse raw_query result rows into one value.",
	),
	notification_title: P.optionalText(
		"Notification title template with {{ variable }} substitution; variables as in create_alert_rule",
	),
	notification_body: P.optionalText(
		"Notification body template (Markdown) with {{ variable }} and {{#if key}}...{{/if}}",
	),
	escalation_chain_id: P.optionalResourceId(
		"escalationChain",
		'Escalation chain an incident starts on top of the destinations (from list_escalation_chains), or "none" to detach. Applies to escalation_chain_tier; without it, an id sets the critical (or only) tier and "none" detaches every tier',
	),
	escalation_chain_tier: P.optionalOneOf(
		["warning", "critical"],
		"The tier escalation_chain_id sets or detaches, leaving the other tier's chain as it is",
	),
})

/**
 * `AlertRuleUpsertRequest` is a full replacement, not a patch, so the request is seeded from the
 * rule's current config and overlaid with only the params the caller provided. A field the new
 * signal type or comparator does not use is dropped rather than carried over, as v2 PATCH does,
 * because `normalizeRule` rejects it.
 */
export const buildUpdatedRequest = Effect.fnUntraced(function* (
	current: AlertRuleDocument,
	params: typeof UpdateAlertRuleParameters.Type,
) {
	const touchesTemplate = params.notification_title !== undefined || params.notification_body !== undefined
	const title = params.notification_title ?? current.notificationTemplate?.title ?? undefined
	const body = params.notification_body ?? current.notificationTemplate?.body ?? undefined
	const notificationTemplate = touchesTemplate
		? title === undefined && body === undefined
			? null
			: {
					...Option.match(Option.fromUndefinedOr(title), {
						onNone: () => undefined,
						onSome: (title) => ({ title }),
					}),
					...Option.match(Option.fromUndefinedOr(body), {
						onNone: () => undefined,
						onSome: (body) => ({ body }),
					}),
				}
		: current.notificationTemplate
	const signalType = params.signal_type ?? current.signalType
	const comparator = params.comparator ?? current.comparator
	const keepsRawQuery = signalType === "raw_query"
	if (signalType === "anomaly") yield* checkAnomalyCondition(params)
	const chain =
		params.escalation_chain_id === undefined
			? undefined
			: Str.toLowerCase(params.escalation_chain_id) === "none"
				? null
				: yield* P.decodeResourceId(
						"escalationChain",
						"escalation_chain_id",
					)(params.escalation_chain_id)
	const merged = yield* mergeThresholds(current, params, comparator)
	const thresholds = yield* withEscalationChain(current.name, merged, chain, params.escalation_chain_tier)
	const consecutiveBreachesRequired = params.consecutive_breaches ?? current.consecutiveBreachesRequired
	// Omitted keeps the stored window; null ("none") goes back to breaches in a row.
	const breachesOutOf =
		params.breaches_out_of === undefined ? current.breachesOutOf : params.breaches_out_of
	yield* checkBreachWindow({
		breachesRequired: consecutiveBreachesRequired,
		breachesOutOf,
		stored: true,
	})

	return {
		name: params.name ?? current.name,
		notes: current.notes,
		notificationTemplate,
		enabled: params.enabled ?? current.enabled,
		serviceNames: [...(params.services ?? current.serviceNames)],
		excludeServiceNames: [...current.excludeServiceNames],
		environments: [...(params.environments ?? current.environments)],
		// Only an anomaly rule has a signal scope; the server rejects one on any other rule.
		...(signalType === "anomaly"
			? { anomalySignals: [...(params.anomaly_signals ?? current.anomalySignals ?? [])] }
			: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(params.anomaly_signals), (anomaly_signals) => ({
						anomalySignals: [...anomaly_signals],
					})),
				)),
		tags: [...(params.tags ?? current.tags)],
		groupBy:
			params.group_by !== undefined
				? params.group_by.length > 0
					? [...params.group_by]
					: null
				: current.groupBy
					? [...current.groupBy]
					: null,
		signalType,
		comparator,
		thresholds,
		breachesOutOf,
		windowMinutes: params.window_minutes ?? current.windowMinutes,
		// Omitted keeps the picked interval, unless the window shrinks below it: then the window's own.
		evaluationIntervalMinutes:
			params.evaluation_interval_minutes !== undefined
				? params.evaluation_interval_minutes
				: current.evaluationIntervalMinutes !== null &&
					  current.evaluationIntervalMinutes > (params.window_minutes ?? current.windowMinutes)
					? null
					: current.evaluationIntervalMinutes,
		minimumSampleCount: params.minimum_sample_count ?? current.minimumSampleCount,
		consecutiveBreachesRequired,
		consecutiveHealthyRequired: params.consecutive_healthy ?? current.consecutiveHealthyRequired,
		renotifyIntervalMinutes: params.renotify_interval_minutes ?? current.renotifyIntervalMinutes,
		apdexThresholdMs: params.apdex_threshold_ms ?? current.apdexThresholdMs,
		queryBuilderDraft:
			signalType === "builder_query" ? (params.query_builder_draft ?? current.queryBuilderDraft) : null,
		rawQuerySql: keepsRawQuery ? (params.raw_query_sql ?? current.rawQuerySql) : null,
		rawQueryReducer: keepsRawQuery ? (params.raw_query_reducer ?? current.rawQueryReducer) : null,
		alertOnNoData: params.alert_on_no_data ?? current.noDataBehavior === "alert",
	}
})

/**
 * Single-threshold params edit a one-tier rule's tier in place. On a two-tier rule they would
 * collapse it, so they are rejected; added destinations join the warning tier, which every incident reaches.
 */
const mergeThresholds = (
	current: AlertRuleDocument,
	params: typeof UpdateAlertRuleParameters.Type,
	comparator: AlertComparator,
) => {
	const fitBound = (tier: AlertThreshold) =>
		isRangeComparator(comparator) ? tier : { ...tier, upper: null }
	const [only, ...rest] = current.thresholds
	if (rest.length === 0) {
		const value = params.threshold ?? only.value
		const upper = params.threshold_upper ?? fitBound(only).upper
		// A stored recovery value the edit invalidates is dropped, not a dead end; one passed here is checked.
		const recoveryValue =
			params.recovery_value !== undefined
				? params.recovery_value
				: recoveryValueFits(comparator, { value, recoveryValue: only.recoveryValue })
					? only.recoveryValue
					: null
		return checkRuleCondition({
			comparator,
			threshold: value,
			thresholdUpper: upper,
			recoveryValue,
		}).pipe(
			Effect.as(
				Arr.of({
					...only,
					upper,
					severity: params.severity ?? only.severity,
					value,
					recoveryValue,
					destinationIds: mergeDestinations(only.destinationIds, params),
				}),
			),
		)
	}
	// A range, eq or neq comparison takes one threshold, so it cannot land on a two-tier rule.
	const singleTierOnly = isRangeComparator(comparator) || comparator === "eq" || comparator === "neq"
	const oneThreshold =
		params.threshold_upper !== undefined
			? "threshold_upper"
			: singleTierOnly && params.comparator !== undefined
				? "comparator"
				: undefined
	if (oneThreshold !== undefined) {
		return Effect.fail(
			new McpInvalidInputError({
				message:
					oneThreshold === "comparator"
						? `"${current.name}" has warning and critical thresholds, and comparator=${comparator} takes one. Remove a tier in the rule editor first.`
						: `"${current.name}" has warning and critical thresholds, and threshold_upper is the upper bound of a range, which takes one. Remove a tier in the rule editor first, then pass a range comparator with it.`,
				parameter: oneThreshold,
			}),
		)
	}
	// Each tier has its own recovery value, and a number cannot say which tier. "none" clears both.
	const clearsRecovery = params.recovery_value === null
	if (params.recovery_value !== undefined && !clearsRecovery) {
		return Effect.fail(
			new McpInvalidInputError({
				message: `"${current.name}" has warning and critical thresholds; recovery_value cannot say which one it sets. Edit the tiers in the rule editor, or pass "none" to clear both.`,
				parameter: "recovery_value",
			}),
		)
	}
	const collapsing = (["severity", "threshold", "destination_ids"] as const).find(
		(key) => params[key] !== undefined,
	)
	if (collapsing !== undefined) {
		return Effect.fail(
			new McpInvalidInputError({
				message: `"${current.name}" has warning and critical thresholds; ${collapsing} would merge them into one.`,
				parameter: collapsing,
			}),
		)
	}
	return Effect.succeed(
		Arr.map(current.thresholds, (tier, index) => ({
			...fitBound(tier),
			recoveryValue: !clearsRecovery && recoveryValueFits(comparator, tier) ? tier.recoveryValue : null,
			destinationIds: mergeDestinations(
				tier.destinationIds,
				index === 0 ? params : { remove_destination_ids: params.remove_destination_ids },
			),
		})),
	)
}

/**
 * Sets or detaches a tier's chain. A named tier changes only that tier; without one, an id sets the
 * critical (or only) tier and "none" detaches every tier.
 */
const withEscalationChain = <T extends { readonly severity: AlertThreshold["severity"] }>(
	ruleName: string,
	tiers: Arr.NonEmptyReadonlyArray<T>,
	chain: EscalationChainId | null | undefined,
	tier: AlertThreshold["severity"] | undefined,
): Effect.Effect<Arr.NonEmptyReadonlyArray<T>, McpInvalidInputError> => {
	if (chain === undefined) {
		return tier === undefined
			? Effect.succeed(tiers)
			: Effect.fail(
					new McpInvalidInputError({
						message:
							'escalation_chain_tier needs escalation_chain_id (an id, or "none" to detach)',
						parameter: "escalation_chain_tier",
					}),
				)
	}
	if (tier !== undefined) {
		if (!Arr.some(tiers, (t) => t.severity === tier)) {
			return Effect.fail(
				new McpInvalidInputError({
					message: `"${ruleName}" has no ${tier} tier`,
					parameter: "escalation_chain_tier",
				}),
			)
		}
		return Effect.succeed(
			Arr.map(tiers, (t) => (t.severity === tier ? { ...t, escalationChainId: chain } : t)),
		)
	}
	if (chain === null) return Effect.succeed(Arr.map(tiers, (t) => ({ ...t, escalationChainId: null })))
	const critical = Arr.findLastIndex(tiers, (t) => t.severity === "critical")
	const target = tiers.length === 1 ? 0 : Option.getOrElse(critical, () => Num.decrement(tiers.length))
	return Effect.succeed(
		Arr.map(tiers, (t, index) => (index === target ? { ...t, escalationChainId: chain } : t)),
	)
}

/** `destination_ids` replaces; add/remove edit the current (or replaced) list in place. */
const mergeDestinations = (
	current: ReadonlyArray<string>,
	params: Pick<
		typeof UpdateAlertRuleParameters.Type,
		"destination_ids" | "add_destination_ids" | "remove_destination_ids"
	>,
): Array<string> => {
	const base = params.destination_ids ?? current
	const removed = new Set(params.remove_destination_ids ?? [])
	return Arr.filter(
		[...new Set([...base, ...(params.add_destination_ids ?? [])])],
		(id) => !removed.has(id),
	)
}

const noTargets = new McpInvalidInputError({
	message: "Pass rule_id, or rule_ids for several rules (list_alert_rules has the IDs).",
	parameter: "rule_id",
})

/** The rules a call targets: `rule_id` and/or `rule_ids`, where `"*"` is every rule. */
const resolveTargets = (
	rules: ReadonlyArray<AlertRuleDocument>,
	params: Pick<typeof UpdateAlertRuleParameters.Type, "rule_id" | "rule_ids">,
): Effect.Effect<ReadonlyArray<AlertRuleDocument>, McpInvalidInputError> => {
	const ids = [...(params.rule_id === undefined ? [] : [params.rule_id]), ...(params.rule_ids ?? [])]
	if (ids.length === 0) return Effect.fail(noTargets)
	if (ids.includes("*")) return rules.length > 0 ? Effect.succeed(rules) : Effect.fail(noTargets)
	const unique = [...new Set(ids)]
	const missing = unique.find((id) => !Arr.some(rules, (r) => r.id === id))
	if (missing !== undefined) return Effect.fail(ruleNotFound(missing))
	return Effect.succeed(Arr.filter(rules, (r) => unique.includes(r.id)))
}

export function registerUpdateAlertRuleTool(server: McpToolRegistrar) {
	server.define({
		name: "update_alert_rule",
		title: "Update Alert Rule",
		description:
			"Update an alert rule. Pass only the fields to change; the rest keep their current value (get_alert_rule shows it). " +
			'rule_ids applies one change to many rules (e.g. add_destination_ids on every rule with rule_ids=["*"]). ' +
			"Ids from list_alert_rules and list_alert_destinations.",
		parameters: UpdateAlertRuleParameters,
		aliases: { service_names: "services" },
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "alerts:manage",
		phrases: ["Updating an alert rule"],
		handler: Effect.fn("McpTool.updateAlertRule")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const alerts = yield* AlertsService
			const rules = yield* AlertRulesService

			const list = yield* rules
				.listRules(tenant.orgId)
				.pipe(Effect.mapError(toMcpHttpError("update_alert_rule")))

			const targets = yield* resolveTargets(list.rules, params)
			if (targets.length > 1 && params.name !== undefined) {
				return yield* new McpInvalidInputError({
					message: "name cannot be set on several rules at once; update them one by one.",
					parameter: "name",
				})
			}

			// Decode every merged request before writing any, so a bad overlay saves nothing.
			const requests = yield* Effect.forEach(targets, (current) =>
				buildUpdatedRequest(current, params).pipe(
					Effect.mapError((error) =>
						targets.length > 1 && !Str.includes(`"${current.name}"`)(error.message)
							? new McpInvalidInputError({
									message: `"${current.name}": ${error.message}`,
									...Option.match(Option.fromUndefinedOr(error.parameter), {
										onNone: () => undefined,
										onSome: (parameter) => ({ parameter }),
									}),
								})
							: error,
					),
					Effect.flatMap((merged) =>
						decodeAlertRuleRequest(merged).pipe(
							Effect.mapError(
								(error) =>
									new McpInvalidInputError({
										message: `Invalid alert rule${targets.length > 1 ? ` "${current.name}"` : ""}: ${String(error)}`,
									}),
							),
						),
					),
					Effect.map((request) => ({ current, request })),
				),
			)

			// The service refuses these too, but only after earlier rules in a bulk change saved.
			yield* Effect.forEach(requests, ({ current, request }) => {
				if (!isDefaultAnomalyRule(current)) return Effect.void
				const scope = {
					services: request.serviceNames,
					environments: request.environments,
					anomalySignals: request.anomalySignals,
				}
				if (request.enabled === false)
					return Effect.fail(defaultAnomalyRuleRefused(current, "disable", scope))
				return request.signalType !== "anomaly" ||
					(scope.services?.length ?? 0) > 0 ||
					(scope.environments?.length ?? 0) > 0 ||
					(scope.anomalySignals?.length ?? 0) > 0
					? Effect.fail(defaultAnomalyRuleRefused(current, "scope", scope))
					: Effect.void
			})

			const saved = yield* Effect.forEach(requests, ({ current, request }) =>
				alerts.updateRule(tenant.orgId, tenant.userId, tenant.permissions, current.id, request).pipe(
					Effect.catchTags(ruleWriteInputErrors),
					Effect.catchTags({
						"@maple/http/errors/AlertRuleNotFoundError": ruleNotFoundFromError,
						"@maple/http/errors/AlertForbiddenError": (error) =>
							Effect.fail(toMcpHttpError("update_alert_rule")(error)),
						"@maple/http/errors/AlertPersistenceError": (error) =>
							Effect.fail(toMcpHttpError("update_alert_rule")(error)),
						"@maple/http/errors/AlertRuleStoredConfigInvalidError": (error) =>
							Effect.fail(toMcpHttpError("update_alert_rule")(error)),
					}),
					Effect.map((rule) => ({ current, rule, request })),
				),
			)

			const head = saved[0]
			if (head === undefined) return yield* noTargets
			const bulk = saved.length > 1
			const configWarnings = Arr.flatMap(saved, ({ current, rule }) =>
				Arr.map(
					[
						...ruleConfigWarnings(rule),
						// Only an edit that did not name a recovery value can lose one by surprise.
						...(params.recovery_value === undefined
							? clearedRecoveryWarnings(
									current.thresholds,
									rule.thresholds,
									"was cleared",
									rule,
								)
							: []),
					],
					(w) => (bulk ? `${rule.name}: ${w}` : w),
				),
			)
			// One rule gets a first-evaluation preview; a bulk change would run one per rule.
			const evaluated = bulk ? undefined : yield* firstEvaluation(head.request, head.rule.enabled)
			const warnings = [...configWarnings, ...(evaluated?.warnings ?? [])]
			return {
				rule: toAlertRuleRow(head.rule),
				...(bulk ? { rules: Arr.map(saved, ({ rule }) => toAlertRuleRow(rule)) } : undefined),
				...(warnings.length > 0 ? { warnings } : undefined),
				...Option.match(Option.fromUndefinedOr(evaluated), {
					onNone: () => undefined,
					onSome: (evaluated) => ({ evaluation: evaluated.evaluation }),
				}),
			}
		}),
		render: (output) =>
			output.rules === undefined
				? renderRuleWrite("Alert Rule Updated", output.rule, output.warnings, output.evaluation)
				: renderBulkRuleWrite(output.rules, output.warnings),
	})
}
