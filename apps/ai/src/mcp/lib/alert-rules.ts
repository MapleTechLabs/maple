/** Pieces the alert MCP tools share: parameter vocabularies, rule rows, and error mapping. */
import { dashboardPage } from "./dashboard-page"
import { Number as Num, Effect, Option, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import type { AlertRuleFirstEvaluation, AlertRuleRow } from "@maple/mcp-outputs"
import {
	AlertCheckStatus,
	AlertComparator,
	AlertDestinationType,
	AlertIncidentStatus,
	AlertRuleId,
	AlertSeverity,
	AlertSignalType,
	AnomalySignalType,
	isRangeComparator,
	MAX_ALERT_BREACH_WINDOW,
	type AlertIncidentDocument,
	type AlertRuleDocument,
	type AlertRuleDestinationNotFoundError,
	type AlertRuleNotFoundError,
	type AlertValidationError,
} from "@maple/domain/http"
import { QueryEngineAlertReducer } from "@maple/domain"
import { rawAlertSampleCountWarning } from "@maple/domain/raw-sql"
import { alertRuleIntervalMinutes } from "@maple/query-engine/datetime"
import { McpInvalidInputError } from "../tools/types"
import { doc, type ToolDoc } from "./tool-doc"
import { anomalySignalName, isDefaultAnomalyScope } from "@maple/backend-alerting/anomaly/anomaly-rule"
import { recoveryValueFits } from "@maple/backend-alerting/alert-thresholds"

export const ALERT_SEVERITIES = AlertSeverity.literals
/** `uptime` rules are made and edited through uptime monitors, so the rule tools never offer it. */
export const ALERT_SIGNAL_TYPES = AlertSignalType.pick([
	"error_rate",
	"p95_latency",
	"p99_latency",
	"apdex",
	"throughput",
	"builder_query",
	"raw_query",
	"anomaly",
]).literals
export const ANOMALY_SIGNAL_TYPES = AnomalySignalType.literals
/** Shared wording for the `anomaly_signals` parameter of the rule tools. */
export const ANOMALY_SIGNALS_DESCRIPTION =
	"signal_type=anomaly only: detector signals the rule pages on (empty or omitted: every signal). An anomaly rule takes no comparator, threshold or window: it opens when the anomaly detector opens an anomaly in its scope (services, environments, anomaly_signals) at or above its severity, and resolves when that anomaly does."
/** `between` and `not_between` take `threshold_upper` as the range's upper bound. */
export const ALERT_COMPARATORS = AlertComparator.literals
export const COMPARATOR_DESCRIPTION =
	"gt, gte, lt, lte, eq and neq compare the value with threshold. between breaches inside [threshold, threshold_upper], not_between outside it; both need threshold_upper."
export const THRESHOLD_UPPER_DESCRIPTION =
	"Upper bound of the range, for comparator=between or not_between only. At least threshold."
export const RECOVERY_VALUE_DESCRIPTION =
	"Value the signal must cross back before an open incident resolves, so one hovering at the threshold does not flap. On the healthy side of threshold: lower for gt/gte, higher for lt/lte. Not supported with eq, neq, between or not_between."
export const BREACHES_OUT_OF_DESCRIPTION = `Fire when consecutive_breaches of the last breaches_out_of checks breached (N of M), instead of that many in a row. At least consecutive_breaches, at most ${MAX_ALERT_BREACH_WINDOW}.`
export const TAGS_DESCRIPTION =
	"Free-form tags for grouping and filtering rules, e.g. team:payments. At most 20, 32 characters each; saved lower-cased."

const invalidCondition = (message: string, parameter: string, example?: string) =>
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

/**
 * One tier's threshold fields checked against each other before the server sees them, so a
 * failure names the tool parameter instead of the domain field.
 */
/** A recovery value needs a side to be healthy on: a range, `eq` and `neq` have none. */
const takesRecoveryValue = (comparator: AlertComparator): boolean =>
	!isRangeComparator(comparator) && comparator !== "eq" && comparator !== "neq"

export const checkRuleCondition = (input: {
	readonly comparator: AlertComparator
	readonly threshold: number
	readonly thresholdUpper: number | null
	readonly recoveryValue: number | null
}): Effect.Effect<void, McpInvalidInputError> => {
	const { comparator, threshold, thresholdUpper, recoveryValue } = input
	const range = isRangeComparator(comparator)
	if (range && thresholdUpper === null) {
		return invalidCondition(
			`comparator=${comparator} needs threshold_upper: the rule breaches when the value is ${comparator === "between" ? "inside" : "outside"} [threshold, threshold_upper].`,
			"threshold_upper",
			`comparator="${comparator}" threshold=200 threshold_upper=500`,
		)
	}
	if (range && thresholdUpper !== null && thresholdUpper < threshold) {
		return invalidCondition(
			`threshold_upper (${thresholdUpper}) must be at least threshold (${threshold}).`,
			"threshold_upper",
		)
	}
	if (!range && thresholdUpper !== null) {
		return invalidCondition(
			`threshold_upper only applies to comparator=between or not_between; comparator is ${comparator}.`,
			"threshold_upper",
		)
	}
	if (recoveryValue === null) return Effect.void
	if (!takesRecoveryValue(comparator)) {
		return invalidCondition(
			`recovery_value is not supported with comparator=${comparator}; it needs gt, gte, lt or lte.`,
			"recovery_value",
		)
	}
	return recoveryValueFits(comparator, { value: threshold, recoveryValue })
		? Effect.void
		: invalidCondition(
				`recovery_value (${recoveryValue}) must be on the healthy side of threshold (${threshold}): ${comparator === "gt" || comparator === "gte" ? "lower" : "higher"} than it for comparator=${comparator}.`,
				"recovery_value",
			)
}

/**
 * An anomaly rule's condition is pinned by the detector. The server drops these fields from
 * one without a word, so the tools refuse them instead of saving something else.
 */
export const checkAnomalyCondition = (params: {
	readonly threshold_upper?: number | undefined
	readonly recovery_value?: number | null | undefined
	readonly breaches_out_of?: number | null | undefined
}): Effect.Effect<void, McpInvalidInputError> =>
	Option.match(
		Arr.findFirst(
			["threshold_upper", "recovery_value", "breaches_out_of"] as const,
			(key) => params[key] !== undefined,
		),
		{
			onNone: () => Effect.void,
			onSome: (key) =>
				invalidCondition(
					`${key} does not apply to signal_type=anomaly: the anomaly detector decides when the rule opens and resolves.`,
					key,
				),
		},
	)

/**
 * A stored recovery value an edit no longer fits is left out; say so, as the hysteresis is gone.
 * Tiers pair up by position: an edit keeps their count and order.
 */
export const clearedRecoveryWarnings = (
	before: ReadonlyArray<{ readonly recoveryValue: number | null }>,
	after: ReadonlyArray<{ readonly severity: string; readonly recoveryValue: number | null }>,
	outcome: string,
	rule: { readonly comparator: AlertComparator; readonly signalType: string },
): ReadonlyArray<string> => {
	// Only advice the rule tools accept: an anomaly rule and some comparators take no recovery
	// value, and one recovery_value cannot name a tier.
	const remedy =
		rule.signalType === "anomaly"
			? "An anomaly rule takes no recovery value: the detector decides when it resolves."
			: !takesRecoveryValue(rule.comparator)
				? `comparator=${rule.comparator} takes no recovery value.`
				: before.length > 1
					? "Set it per tier in the rule editor."
					: "Pass recovery_value to set one."
	return Arr.flatMap(before, (tier, index) =>
		Option.match(Arr.get(after, index), {
			onNone: (): ReadonlyArray<string> => [],
			onSome: (kept) =>
				tier.recoveryValue !== null && kept.recoveryValue === null
					? [
							`The ${kept.severity} recovery value (${tier.recoveryValue}) no longer fits the new condition and ${outcome}. ${remedy}`,
						]
					: [],
		}),
	)
}

/** N of M: the window must hold at least the breaches it asks for, and stay within the cap. */
export const checkBreachWindow = (input: {
	readonly breachesRequired: number
	readonly breachesOutOf: number | null
	/** An update keeps a stored window unless told to clear it; a create has none to keep. */
	readonly stored?: boolean
}): Effect.Effect<void, McpInvalidInputError> => {
	const { breachesRequired, breachesOutOf } = input
	const inARow = input.stored === true ? 'pass breaches_out_of="none"' : "leave breaches_out_of out"
	if (breachesOutOf === null) return Effect.void
	// No window can hold that many breaches: the count has to come down first.
	if (breachesRequired > MAX_ALERT_BREACH_WINDOW) {
		return invalidCondition(
			`consecutive_breaches (${breachesRequired}) is more than breaches_out_of can hold (at most ${MAX_ALERT_BREACH_WINDOW}): lower consecutive_breaches, or ${inARow} to count breaches in a row.`,
			"consecutive_breaches",
		)
	}
	if (breachesOutOf < breachesRequired) {
		return invalidCondition(
			`breaches_out_of (${breachesOutOf}) must be at least consecutive_breaches (${breachesRequired}): the rule fires when ${breachesRequired} of the last breaches_out_of checks breached.`,
			"breaches_out_of",
			`consecutive_breaches=${breachesRequired} breaches_out_of=${Num.ReducerMin.combine(Num.sum(breachesRequired, 2), MAX_ALERT_BREACH_WINDOW)}`,
		)
	}
	return breachesOutOf > MAX_ALERT_BREACH_WINDOW
		? invalidCondition(`breaches_out_of must be at most ${MAX_ALERT_BREACH_WINDOW}.`, "breaches_out_of")
		: Effect.void
}

/** "3 of the last 5 checks", or undefined for a rule that counts breaches in a row. */
export const formatBreachWindow = (rule: {
	readonly consecutiveBreachesRequired?: number | undefined
	readonly breachesOutOf?: number | null | undefined
}): string | undefined =>
	rule.breachesOutOf == null || rule.consecutiveBreachesRequired === undefined
		? undefined
		: `${rule.consecutiveBreachesRequired} of the last ${rule.breachesOutOf} checks`
export const ALERT_REDUCERS = QueryEngineAlertReducer.literals
export const ALERT_INCIDENT_STATUSES = AlertIncidentStatus.literals
export const ALERT_CHECK_STATUSES = AlertCheckStatus.literals
export const ALERT_DESTINATION_TYPES = AlertDestinationType.literals

export const comparatorLabel = (comparator: string): string => {
	switch (comparator) {
		case "gt":
			return ">"
		case "gte":
			return ">="
		case "lt":
			return "<"
		case "lte":
			return "<="
		case "eq":
			return "="
		case "neq":
			return "!="
		default:
			return comparator
	}
}

export const formatCondition = (rule: {
	readonly comparator: string
	readonly threshold: number
	readonly thresholdUpper?: number | null | undefined
}): string =>
	rule.thresholdUpper != null && (rule.comparator === "between" || rule.comparator === "not_between")
		? `${rule.comparator} ${rule.threshold} and ${rule.thresholdUpper}`
		: `${comparatorLabel(rule.comparator)} ${rule.threshold}`

const isAnomalySignal = Schema.is(AnomalySignalType)

/** "a", "a and b", "a, b and c". */
const joinWithAnd = (items: ReadonlyArray<string>): string =>
	items.length <= 2
		? Arr.join(items, " and ")
		: `${Arr.join(items.slice(0, -1), ", ")} and ${items[Num.decrement(items.length)]}`

/**
 * What an anomaly rule pages on, in one phrase: "checkout, production, error rate and p95 latency",
 * or "every anomaly" for the unscoped default. Undefined on other rules.
 */
export const formatAnomalyScope = (rule: {
	readonly signalType: string
	readonly serviceNames: ReadonlyArray<string>
	readonly environments: ReadonlyArray<string>
	readonly anomalySignals?: ReadonlyArray<string> | undefined
}): string | undefined => {
	if (rule.signalType !== "anomaly") return undefined
	const signals = Arr.map(rule.anomalySignals ?? [], (signal) =>
		isAnomalySignal(signal) ? anomalySignalName(signal) : signal,
	)
	const parts = Arr.filter(
		[joinWithAnd(rule.serviceNames), joinWithAnd(rule.environments), joinWithAnd(signals)],
		(part) => part.length > 0,
	)
	return parts.length === 0 ? "every anomaly" : Arr.join(parts, ", ")
}

/** The condition rows of a rule's text: comparison and window, or an anomaly rule's scope and cadence. */
export const ruleConditionFields = (
	rule: RuleCadence & {
		readonly signalType: string
		readonly comparator: string
		readonly threshold: number
		readonly thresholdUpper?: number | null | undefined
		readonly serviceNames: ReadonlyArray<string>
		readonly environments: ReadonlyArray<string>
		readonly anomalySignals?: ReadonlyArray<string> | undefined
	},
): ReadonlyArray<readonly [string, string | undefined]> =>
	rule.signalType === "anomaly"
		? [
				["Scope", formatAnomalyScope(rule)],
				["Checked", formatCheckInterval(rule)],
			]
		: [
				["Condition", formatCondition(rule)],
				["Window", `${rule.windowMinutes}m, checked ${formatCheckInterval(rule)}`],
			]

export const toAlertRuleRow = (rule: AlertRuleDocument): typeof AlertRuleRow.Type => ({
	id: rule.id,
	name: rule.name,
	enabled: rule.enabled,
	severity: rule.severity,
	serviceNames: [...rule.serviceNames],
	environments: [...rule.environments],
	...Option.match(Option.fromUndefinedOr(rule.anomalySignals), {
		onNone: () => undefined,
		onSome: (anomalySignals) => ({ anomalySignals: [...anomalySignals] }),
	}),
	signalType: rule.signalType,
	comparator: rule.comparator,
	threshold: rule.threshold,
	...(rule.thresholdUpper === null ? undefined : { thresholdUpper: rule.thresholdUpper }),
	// One number cannot speak for two tiers: theirs are on get_alert_rule's `thresholds`.
	...(rule.thresholds.length > 1 || rule.thresholds[0].recoveryValue === null
		? undefined
		: { recoveryValue: rule.thresholds[0].recoveryValue }),
	...(rule.breachesOutOf === null
		? undefined
		: {
				consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
				breachesOutOf: rule.breachesOutOf,
			}),
	...(rule.tags.length === 0 ? undefined : { tags: [...rule.tags] }),
	windowMinutes: rule.windowMinutes,
	evaluationIntervalMinutes: rule.evaluationIntervalMinutes,
	slowedIntervalMinutes: rule.slowedIntervalMinutes,
	destinationIds: [...rule.destinationIds],
	...escalationChainsOf(rule),
	createdAt: rule.createdAt,
	updatedAt: rule.updatedAt,
	isDefault: isDefaultAnomalyRule(rule),
})

/** Only Maple creates an unscoped anomaly rule, so one is always the org's default. */
export const isDefaultAnomalyRule = (rule: AlertRuleDocument): boolean =>
	rule.signalType === "anomaly" &&
	isDefaultAnomalyScope({
		serviceNames: rule.serviceNames,
		environments: rule.environments,
		anomalySignals: rule.anomalySignals ?? [],
	})

/** The chains a rule's tiers start, keyed by severity; absent when no tier names one. */
const escalationChainsOf = (rule: Pick<AlertRuleDocument, "thresholds">) => {
	const chains = Arr.flatMap(rule.thresholds, (tier) =>
		tier.escalationChainId == null ? [] : [{ severity: tier.severity, chainId: tier.escalationChainId }],
	)
	return chains.length === 0 ? undefined : { escalationChains: chains }
}

/** e.g. `critical: Checkout on-call (3f2a…)`, or the bare id when the name was not looked up. */
export const formatEscalationChains = (
	chains: (typeof AlertRuleRow.Type)["escalationChains"],
): string | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(chains), (chains) =>
			Arr.join(
				Arr.map(chains, (c) =>
					c.name == null
						? `${c.severity}: ${c.chainId}`
						: `${c.severity}: ${c.name} (${c.chainId})`,
				),
				"; ",
			),
		),
	)

interface RuleCadence {
	readonly windowMinutes: number
	readonly evaluationIntervalMinutes: number | null
	readonly slowedIntervalMinutes: number | null
}

/** How often the rule is checked, and whether that was picked, derived or slowed down. */
export const formatCheckInterval = (rule: RuleCadence): string => {
	const base = alertRuleIntervalMinutes({ ...rule, slowedIntervalMinutes: null })
	const effective = alertRuleIntervalMinutes(rule)
	if (effective !== base) return `every ${effective}m (slowed down from ${base}m)`
	return rule.evaluationIntervalMinutes === null
		? `every ${effective}m (derived from the window)`
		: `every ${effective}m`
}

/** Why a slowed rule runs less often than configured, and how to undo it. */
export const slowedNotice = (rule: RuleCadence): ReadonlyArray<string> =>
	rule.slowedIntervalMinutes === null
		? []
		: [
				`The scheduler slowed this rule down to every ${alertRuleIntervalMinutes(rule)}m after its query hit its time or memory limit 3 checks in a row. Editing the rule resets that; make the query cheaper first (preview_alert_rule times it).`,
			]

/** How a rule covers a service: named in its scope, unscoped (every service), or a raw query mentioning it. */
export type RuleServiceMatch = "scoped" | "all_services" | "raw_query_mention"

export const ruleServiceMatch = (
	rule: Pick<
		AlertRuleDocument,
		"serviceNames" | "excludeServiceNames" | "signalType" | "rawQuerySql" | "name"
	>,
	service: string,
): RuleServiceMatch | undefined => {
	if (rule.serviceNames.includes(service)) return "scoped"
	if (rule.excludeServiceNames.includes(service)) return undefined
	if (rule.signalType === "raw_query") {
		const needle = Str.toLowerCase(service)
		const haystack = Str.toLowerCase(`${rule.rawQuerySql ?? ""}\n${rule.name}`)
		return Str.includes(needle)(haystack) ? "raw_query_mention" : undefined
	}
	return rule.serviceNames.length === 0 ? "all_services" : undefined
}

const decodeAlertRuleId = Schema.decodeUnknownOption(AlertRuleId)

/** The scope an agent tried to give the default rule, carried over to the rule it should create. */
/** Forwarded from a rule request: undefined, like empty, is unscoped. */
export interface DefaultRuleScope {
	readonly services?: ReadonlyArray<string> | undefined
	readonly environments?: ReadonlyArray<string> | undefined
	readonly anomalySignals?: ReadonlyArray<string> | undefined
}

const nonEmpty = (values: ReadonlyArray<string> | undefined) =>
	values === undefined || values.length === 0 ? undefined : values

/**
 * Refusing a change to the default anomaly rule, with what to do instead: a scoped anomaly
 * rule for a narrower page, or no destinations to silence it.
 */
export const defaultAnomalyRuleRefused = (
	rule: Pick<AlertRuleDocument, "id">,
	attempted: "delete" | "disable" | "scope",
	scope: DefaultRuleScope = {},
) => {
	const scoped = {
		services: nonEmpty(scope.services),
		environments: nonEmpty(scope.environments),
		anomaly_signals: nonEmpty(scope.anomalySignals),
	}
	// An unscoped anomaly rule is refused too, so suggest the call only when a scope is known.
	const hasScope = Arr.some(Rec.values(scoped), (values) => values !== undefined)
	return new McpInvalidInputError({
		message:
			`${
				`Rule ${rule.id} is the org's default anomaly rule (isDefault in list_alert_rules), which Maple keeps enabled, unscoped and of the anomaly type, so it cannot be ${attempted === "delete" ? "deleted" : attempted === "disable" ? "disabled" : hasScope ? "scoped" : "changed to another signal type"}. ` +
				"To page on some services, environments or signals only, create a scoped anomaly rule with create_alert_rule"
			}${hasScope ? ". " : ", giving at least one of services, environments or anomaly_signals. "}` +
			"To stop the default rule notifying anyone, update it with remove_destination_ids listing the destinations it routes to (this keeps both tiers; scoped anomaly rules still page).",
		parameter:
			attempted === "delete"
				? "rule_id"
				: attempted === "disable"
					? "enabled"
					: // The scope field the caller set; with none, the refused change was the signal type.
						Arr.findFirst(Rec.toEntries(scoped), ([, values]) => values !== undefined).pipe(
							Option.map(([key]) => key),
							Option.getOrElse(() => "signal_type"),
						),
		next: hasScope
			? [
					doc.next(
						"create_alert_rule",
						{ signal_type: "anomaly", ...scoped },
						"a scoped anomaly rule; add a name and destination_ids",
					),
				]
			: [],
	})
}

export const ruleNotFound = (ruleId: string) =>
	new McpInvalidInputError({
		message: `Alert rule not found: ${ruleId}. Use list_alert_rules to find available rule IDs.`,
		parameter: "rule_id",
	})

/** A caller-supplied rule id, as the branded id. One that does not parse cannot exist either. */
export const parseRuleId = (ruleId: string) =>
	Effect.fromOption(decodeAlertRuleId(ruleId), () => ruleNotFound(ruleId))

/**
 * An invalid rule as the model reads it: the message and each detail once. A
 * message that already folds in every detail is dropped as a repeat; any other
 * message names the failure the details only qualify, so it stays.
 */
export const invalidRuleInput = (error: AlertValidationError) => {
	const repeatsDetails =
		error.details.length > 0 && Arr.every(error.details, (detail) => Str.includes(detail)(error.message))
	return new McpInvalidInputError({
		message: Arr.join(
			[
				repeatsDetails ? "Invalid alert rule:" : `Invalid alert rule: ${error.message}`,
				...Arr.map(error.details, (detail) => `- ${detail}`),
			],
			"\n",
		),
	})
}

/** The write failures that are the caller's to fix, as input errors naming the parameter. */
export const ruleWriteInputErrors = {
	"@maple/http/errors/AlertValidationError": (error: AlertValidationError) =>
		Effect.fail(invalidRuleInput(error)),
	"@maple/http/errors/AlertRuleDestinationNotFoundError": (error: AlertRuleDestinationNotFoundError) =>
		Effect.fail(
			new McpInvalidInputError({
				message: `Alert destination not found: ${error.destinationId}. Use list_alert_destinations to find destination IDs.`,
				parameter: "destination_ids",
			}),
		),
}

/** A rule that vanished between the read and the write: the caller's id no longer exists. */
export const ruleNotFoundFromError = (error: AlertRuleNotFoundError) =>
	Effect.fail(ruleNotFound(error.ruleId))

/** Saved-but-suspicious configuration worth telling the caller about. */
export const ruleConfigWarnings = (rule: {
	readonly signalType: string
	readonly rawQuerySql: string | null
	readonly minimumSampleCount: number
}): ReadonlyArray<string> => {
	if (rule.signalType !== "raw_query" || rule.rawQuerySql === null) return []
	const warning = rawAlertSampleCountWarning(rule.rawQuerySql, rule.minimumSampleCount)
	return warning === null ? [] : [warning]
}

const evaluationBlocks = (
	evaluation: typeof AlertRuleFirstEvaluation.Type | undefined,
	intervalMinutes: number,
) => {
	if (evaluation === undefined) return []
	const when =
		evaluation.nextEvaluationAt === null
			? "The rule is disabled, so the scheduler will not evaluate it."
			: `First scheduled evaluation by ${Str.slice(0, 19)(evaluation.nextEvaluationAt)}Z (every ${intervalMinutes}m after), no need to poll list_alert_checks before then.`
	const now =
		evaluation.previewSkipped !== undefined
			? evaluation.previewSkipped
			: evaluation.previewError !== undefined
				? `A preview of the latest window failed: ${evaluation.previewError}. Run preview_alert_rule to see what it observes.`
				: evaluation.current.length === 0
					? "A preview of the latest window returned no series."
					: undefined
	return [
		doc.text(now === undefined ? when : `${when}\n${now}`),
		...(evaluation.current.length === 0
			? []
			: [
					doc.table(
						["Group", "Latest window", "Verdict", "Value", "Samples"],
						Arr.map(evaluation.current.slice(0, 10), (c) => [
							c.groupKey,
							Str.slice(0, 19)(c.window),
							c.status === "skipped" ? `skipped (${c.skipReason ?? "?"})` : c.status,
							c.value === null ? "-" : String(c.value),
							String(c.sampleCount),
						]),
					),
				]),
	]
}

/** The text a bulk update returns: which rules changed. */
export const renderBulkRuleWrite = (
	rules: ReadonlyArray<typeof AlertRuleRow.Type>,
	warnings: ReadonlyArray<string> = [],
): ToolDoc => ({
	title: `Updated ${rules.length} Alert Rules`,
	...(warnings.length > 0 ? { notices: warnings } : undefined),
	blocks: [
		doc.table(
			["ID", "Name", "Enabled", "Destinations"],
			Arr.map(rules, (r) => [r.id, r.name, r.enabled ? "Yes" : "No", String(r.destinationIds.length)]),
		),
	],
	next: Arr.map(rules.slice(0, 1), (r) =>
		doc.next("get_alert_rule", { rule_id: r.id }, "check one of the updated rules"),
	),
})

/** The text a create or update returns: the rule as saved. */
export const renderRuleWrite = (
	title: string,
	rule: typeof AlertRuleRow.Type,
	warnings: ReadonlyArray<string> = [],
	evaluation?: typeof AlertRuleFirstEvaluation.Type,
): ToolDoc => {
	const notices = [...warnings, ...slowedNotice(rule)]
	return {
		title,
		page: dashboardPage(["alerts", "rules", rule.id]),
		...(notices.length > 0 ? { notices } : undefined),
		blocks: [
			...evaluationBlocks(evaluation, alertRuleIntervalMinutes(rule)),
			doc.fields([
				["ID", rule.id],
				["Name", rule.name],
				[
					"Service Names",
					rule.serviceNames.length > 0 && rule.signalType !== "anomaly"
						? Arr.join(rule.serviceNames, ", ")
						: undefined,
				],
				["Severity", rule.severity],
				["Signal", rule.signalType],
				// An anomaly rule's comparison and window are pinned; its scope is what it means.
				...ruleConditionFields(rule),
				["Recovers past", rule.recoveryValue ?? undefined],
				["Fires after", formatBreachWindow(rule)],
				[
					"Tags",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(rule.tags), (tags) => Arr.join(tags, ", ")),
					),
				],
				["Enabled", rule.enabled ? "Yes" : "No"],
				["Destinations", rule.destinationIds.length],
				["Escalation", formatEscalationChains(rule.escalationChains)],
				[
					"Environments",
					rule.environments.length > 0 && rule.signalType !== "anomaly"
						? Arr.join(rule.environments, ", ")
						: undefined,
				],
			]),
		],
		next: [
			doc.next("get_alert_rule", { rule_id: rule.id }, "full configuration"),
			doc.next(
				"preview_alert_rule",
				{ rule_id: rule.id },
				"replay it over the last day to see what it would have done",
			),
			doc.next(
				"list_alert_checks",
				{ rule_id: rule.id },
				"its evaluations once the scheduler picks it up",
			),
		],
	}
}

/** Who acknowledged an open incident, for the model; null when nobody has. */
export const ackLabel = (
	incident: Pick<AlertIncidentDocument, "acknowledgedAt" | "acknowledgedByName" | "acknowledgedVia">,
): string | null =>
	incident.acknowledgedAt === null
		? null
		: (incident.acknowledgedByName ?? `someone via ${incident.acknowledgedVia ?? "Maple"}`)
