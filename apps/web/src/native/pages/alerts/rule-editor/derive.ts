import { routingFlowOf } from "../../../model/alerts/flows/routed-by"
import { encodeJson } from "@maple/views/data/request-key"
import { breachSideFor } from "@maple/alerting-core/tiers"
import { Array as Arr, Option, String as Str } from "effect"
import type { AlertComparator, AlertDestinationDocument, AlertQueryTiming } from "@maple/domain/http"
import {
	buildRuleCreateParamsV2,
	comparatorSupportsTiers,
	deriveRuleQueryIssues,
	deriveTierIssues,
	isFilledNumber,
	isRangeComparator,
	signalLabels,
	thresholdUnitLabel,
} from "@maple/web-data/alerts/form-utils"
import { anomalyScopeSummary, isDefaultAnomalyRule } from "@maple/web-data/alerts/anomaly-rule"
import { destinationProvider } from "../../../model/alerts/shared/providers"
import type { RuleForm } from "./form"
import { intervalWindowIssue, queryTimingIssue } from "./interval"
import { nonZeroOr } from "@maple/ui/lib/number"

/** Editing the org's default anomaly rule: its scope, kind and enabled state are the server's. */
export const isProtectedDefault = (
	model: Readonly<{ editingRuleId: string | null; savedForm: RuleForm | null }>,
): boolean =>
	model.editingRuleId !== null && model.savedForm !== null && isDefaultAnomalyRule(model.savedForm)

export const COMPARATOR_WORDS = new Map<AlertComparator, string>([
	["gt", "is above"],
	["gte", "is at or above"],
	["lt", "is below"],
	["lte", "is at or below"],
	["eq", "equals"],
	["neq", "is not"],
	["between", "is between"],
	["not_between", "is outside"],
])
export const comparatorWords = (comparator: AlertComparator): string => COMPARATOR_WORDS.get(comparator) ?? ""

/** What the threshold is compared against, in words: the aggregation for a query, the signal otherwise. */
export const conditionSubject = (form: RuleForm): string => {
	if (form.signalType === "anomaly") return "anomalies"
	if (form.signalType === "raw_query") return "the SQL value"
	if (form.signalType === "builder_query") {
		const aggregation = Str.trim(Str.replaceAll("_", " ")(form.queryBuilderDraft.aggregation))
		return aggregation.length > 0 ? aggregation : "the query value"
	}
	return Str.toLowerCase(signalLabels[form.signalType])
}

/** A threshold with its unit: "5%", "800 ms", "?" while empty. */
export const thresholdValue = (form: RuleForm, raw: string): string => {
	const unit = thresholdUnitLabel(form) ?? ""
	return `${Str.trim(raw) || "?"}${unit === "%" ? "%" : unit ? ` ${unit}` : ""}`
}

/** How many checks fire the rule: "in 3 checks in a row (5 min each)", "over 5 min". */
export const checksPhrase = (form: RuleForm): string => {
	const checks = Str.trim(form.consecutiveBreachesRequired) || "?"
	const outOf = Str.trim(form.breachesOutOf)
	const windowText = `${Str.trim(form.windowMinutes) || "?"} min`
	return outOf.length > 0
		? `in ${checks} of the last ${outOf} checks (${windowText} each)`
		: checks === "1"
			? `over ${windowText}`
			: `in ${checks} checks in a row (${windowText} each)`
}

/** The rule in one plain sentence, shown in the action bar. */
export const describeRuleCondition = (form: RuleForm, isDefault = false): string => {
	if (form.signalType === "anomaly")
		return isDefault
			? "Pages on every anomaly no narrower rule handles"
			: isDefaultAnomalyRule(form)
				? "Anomalies in a service, environment or signal"
				: `Pages on anomalies in ${anomalyScopeSummary(form)}`
	const value = (raw: string) => thresholdValue(form, raw)
	const threshold = isRangeComparator(form.comparator)
		? `${value(form.threshold)} and ${value(form.thresholdUpper)}`
		: value(form.threshold)
	const escalation = comparatorSupportsTiers(form.comparator) ? form.escalation : null
	const when = checksPhrase(form)
	const severity = escalation === null && form.severity === "critical" ? "Critical" : "Warning"
	const critical =
		escalation === null
			? ""
			: `, critical ${Str.replace(/^is /, "")(comparatorWords(form.comparator))} ${value(escalation.threshold)},`
	return `${severity} when ${conditionSubject(form)} ${comparatorWords(form.comparator)} ${threshold}${critical} ${when}`
}

/** What crossing back looks like for a comparator, as the recovery field's label. */
export const recoveryLabel = (comparator: AlertComparator): string =>
	breachSideFor(comparator) === "above" ? "Recovers below" : "Recovers above"

/** A starting critical value one step worse than the warning one, so the new row is never blank. */
export const suggestCriticalThreshold = (form: RuleForm): string => {
	const warning = Number(form.threshold)
	if (Str.trim(form.threshold).length === 0 || !Number.isFinite(warning)) return ""
	const step = nonZeroOr(Math.abs(warning), 1)
	const worse = breachSideFor(form.comparator) === "above" ? warning + step : warning - step
	return String(Number(worse.toPrecision(12)))
}

/** What the action bar lists as missing. */
export const validationIssues = (form: RuleForm, isDefault = false): ReadonlyArray<string> => {
	if (form.signalType === "anomaly") return anomalyIssues(form, isDefault)
	const issues: Array<string> = []
	if (Str.trim(form.name).length === 0) issues.push("Rule name")
	if (!isFilledNumber(form.threshold)) issues.push("Threshold")
	if (isRangeComparator(form.comparator) && !isFilledNumber(form.thresholdUpper))
		issues.push("Upper threshold")
	const timing: ReadonlyArray<readonly [string, string]> = [
		["Window", form.windowMinutes],
		["Checks to fire", form.consecutiveBreachesRequired],
		["Checks to resolve", form.consecutiveHealthyRequired],
		["Remind interval", form.renotifyIntervalMinutes],
	]
	Arr.forEach(timing, ([label, value]) => {
		const parsed = Number(value)
		if (!Number.isFinite(parsed) || parsed <= 0) issues.push(label)
	})
	const minSamples = Number(form.minimumSampleCount)
	if (!Number.isFinite(minSamples) || minSamples < 0) issues.push("Min samples")
	if (form.signalType === "raw_query") {
		const sql = Str.trim(form.rawQuerySql)
		if (sql.length === 0) issues.push("SQL query")
		else if (!Str.includes("$__orgFilter")(form.rawQuerySql)) issues.push("$__orgFilter in SQL")
	}
	const intervalIssue = intervalWindowIssue(form)
	if (intervalIssue !== null) issues.push(intervalIssue)
	issues.push(...deriveRuleQueryIssues(form), ...deriveTierIssues(form))
	if (form.destinationIds.length === 0 && form.escalationChainId === null) issues.push("Who gets notified")
	return issues
}

/** Whether an anomaly rule pages nobody: no destination and no escalation chain on either tier. */
export const isAnomalyUnrouted = (form: RuleForm): boolean =>
	form.destinationIds.length === 0 &&
	form.escalationChainId === null &&
	(form.escalation?.destinationIds.length ?? 0) === 0 &&
	(form.escalation?.escalationChainId ?? null) === null

/**
 * An anomaly rule has no query or timing to get wrong: a name, a scope and someone to page. Only
 * Maple creates the unscoped default rule, which may stay unrouted (anomaly paging is opt-in); the
 * server refuses any other unscoped enabled anomaly rule with no destination or escalation chain.
 */
const anomalyIssues = (form: RuleForm, isDefault: boolean): ReadonlyArray<string> => [
	...(Str.trim(form.name).length === 0 ? ["Rule name"] : []),
	...(!isDefault && isDefaultAnomalyRule(form) ? ["Scope"] : []),
	...(!isDefault && isAnomalyUnrouted(form) ? ["Who gets notified"] : []),
]

/** Issues about who the rule notifies: a flow-routed rule hides those fields, the flow decides. */
const NOTIFY_ROUTING_ISSUES: ReadonlyArray<string> = ["Who gets notified", "Critical destinations"]

/** What blocks saving: the form's own issues and a query too slow for its interval. */
export const saveIssues = (
	form: RuleForm,
	timing: AlertQueryTiming | null,
	isDefault = false,
	/** An enabled live alert flow routes the rule: its notifications are the flow's, not the rule's. */
	isFlowRouted = false,
): ReadonlyArray<string> => {
	const timingIssue = queryTimingIssue(form, timing)
	const formIssues = validationIssues(form, isDefault)
	const issues = isFlowRouted
		? Arr.filter(formIssues, (issue) => !Arr.contains(NOTIFY_ROUTING_ISSUES, issue))
		: formIssues
	return timingIssue === null ? issues : [...issues, timingIssue]
}

/** The rule as evaluated; a dry-run verdict is only shown while it matches. */
export const previewIdentityKey = (form: RuleForm): string => {
	const {
		name: _name,
		notes: _notes,
		tags: _tags,
		destination_ids: _destinationIds,
		notification_template: _notificationTemplate,
		enabled: _enabled,
		thresholds,
		...evaluated
	} = buildRuleCreateParamsV2(form)
	const tiers =
		thresholds === undefined
			? undefined
			: Arr.map(thresholds, ({ destination_ids: _ids, ...tier }) => tier)
	return encodeJson({ ...evaluated, tiers })
}

/** Signal and scope, offered while the name is empty. */
export const suggestedName = (form: RuleForm): string | null => {
	if (Str.trim(form.name).length > 0) return null
	if (form.signalType === "anomaly") return `Anomalies · ${anomalyScopeSummary(form)}`
	const subject = conditionSubject(form)
	const base = Str.toUpperCase(Str.slice(0, 1)(subject)) + Str.slice(1)(subject)
	const queryGroupBy =
		form.signalType === "builder_query" && form.queryBuilderDraft.addOns.groupBy
			? form.queryBuilderDraft.groupBy
			: []
	const queryOwnsScope = form.signalType === "builder_query" || form.signalType === "raw_query"
	const scope = queryOwnsScope
		? queryGroupBy.length > 0
			? `per ${Arr.join(queryGroupBy, " · ")}`
			: null
		: form.serviceNames.length === 1
			? (form.serviceNames[0] ?? null)
			: form.serviceNames.length > 1
				? `${form.serviceNames.length} services`
				: form.groupBy.length > 0
					? `per ${Arr.join(form.groupBy, " · ")}`
					: null
	const env = !queryOwnsScope && form.environments.length > 0 ? Arr.join(form.environments, " · ") : null
	const suffix = Arr.join(
		Arr.filter([scope, env], (part) => part !== null),
		" · ",
	)
	return suffix.length > 0 ? `${base} · ${suffix}` : base
}

/** The hero's "per …" next to the subject. */
export const groupBySummary = (form: RuleForm): string | null => {
	const groupBy =
		form.signalType === "builder_query" && form.queryBuilderDraft.addOns.groupBy
			? form.queryBuilderDraft.groupBy
			: form.groupBy
	const visible = Arr.filter(groupBy, (value) => value !== "none")
	return visible.length === 0 ? null : Arr.join(visible, ", ")
}

/** Where a destination delivers, ahead of its name. */
export const destinationTarget = (
	destination: AlertDestinationDocument,
): { primary: string; secondary: string } => {
	const provider = destinationProvider(destination.type, destination.chatConnector ?? undefined).label
	const primary =
		destination.type === "chat"
			? (destination.channelLabel ?? destination.name)
			: destination.type === "webhook"
				? Str.replace(/^POST /, "")(destination.summary)
				: destination.type === "email" || destination.type === "telegram"
					? destination.summary
					: destination.type === "linear"
						? Str.replace(/^Linear · /, "")(destination.summary)
						: destination.name
	const where = destination.type === "chat" ? destination.summary : null
	const secondary = Arr.join(
		Arr.filter(
			[provider, where, Str.includes(destination.name)(primary) ? null : destination.name],
			(part): part is string => part !== null && part.length > 0,
		),
		" · ",
	)
	return { primary, secondary }
}

/** Whether an enabled alert flow reads this rule. */
export const isFlowRouted = (model: {
	readonly routingFlows: Parameters<typeof routingFlowOf>[0]
	readonly editingRuleId: string | null
}): boolean => Option.isSome(routingFlowOf(model.routingFlows, model.editingRuleId))
