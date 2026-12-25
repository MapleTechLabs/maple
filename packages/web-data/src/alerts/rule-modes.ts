import type { AlertSignalType } from "@maple/domain/http"
import { normalizeKey, parseWhereClause, quoteWhereValue, splitCsv } from "@maple/domain/where-clause"
import {
	buildTimeseriesQuerySpec,
	createQueryDraft,
	type QueryBuilderQueryDraft,
} from "@maple/query-client/query-builder"

import {
	anomalyRuleForm,
	defaultRuleForm,
	domainThresholdToForm,
	formThresholdToDomain,
	type RuleFormState,
} from "./form-utils"
import { Array as Arr, Equal, String as Str } from "effect"

/**
 * The ways to write a rule. Built-in covers the five canned trace signals; Anomaly pages on what
 * the anomaly detector finds and has no query.
 */
export type SignalKind = "builtin" | "builder_query" | "raw_query" | "anomaly"

export const signalTypeToKind = (signalType: AlertSignalType): SignalKind =>
	signalType === "builder_query" || signalType === "raw_query" || signalType === "anomaly"
		? signalType
		: "builtin"

/**
 * The query-builder aggregation each built-in signal evaluates. Mirrors the
 * evaluator's own table (`compileRulePlan`), so a switch lands on the same
 * numbers. Apdex is left out: the builder's apdex has no threshold, so a switch would lose the rule's.
 */
function builtinAggregation(signalType: AlertSignalType): string | null {
	switch (signalType) {
		case "error_rate":
			return "error_rate"
		case "p95_latency":
			return "p95_duration"
		case "p99_latency":
			return "p99_duration"
		case "throughput":
			return "count"
		default:
			return null
	}
}

function aggregationBuiltin(aggregation: string): AlertSignalType | null {
	switch (aggregation) {
		case "error_rate":
			return "error_rate"
		case "p95_duration":
			return "p95_latency"
		case "p99_duration":
			return "p99_latency"
		case "count":
			return "throughput"
		default:
			return null
	}
}

type RuleScope = Pick<RuleFormState, "serviceNames" | "environments" | "excludeServiceNames">

/** Names as a built-in rule saves them: trimmed, empty ones dropped. */
const savedNames = (names: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.filter(
		Arr.map(names, (name) => Str.trim(name)),
		Str.isNonEmpty,
	)

/** The filters a built-in rule's scope becomes in a query, each with the text that gets quoted. */
const scopeFilters = (scope: RuleScope): ReadonlyArray<{ readonly field: string; readonly value: string }> =>
	Arr.filter(
		[
			{ field: "service.name =", value: Arr.join(savedNames(scope.serviceNames), ",") },
			{
				field: "deployment.environment =",
				value: Arr.join(Arr.dedupe(savedNames(scope.environments)), ","),
			},
			...Arr.map(savedNames(scope.excludeServiceNames), (value) => ({
				field: "service.name !=",
				value,
			})),
		],
		({ value }) => value !== "",
	)

/** Whether the query the alert compiler builds from this rule filters on exactly the rule's scope. */
const queryKeepsScope = (form: RuleFormState): boolean => {
	const { query, warnings } = buildTimeseriesQuerySpec(builtinToQueryDraft(form))
	if (query?.kind !== "timeseries" || query.source !== "traces" || warnings.length > 0) return false
	const { serviceName, environments = [], excludedServiceNames = [] } = query.filters ?? {}
	return (
		Equal.equals(Arr.fromNullishOr(serviceName), savedNames(form.serviceNames)) &&
		Equal.equals(environments, Arr.dedupe(savedNames(form.environments))) &&
		Equal.equals(excludedServiceNames, savedNames(form.excludeServiceNames))
	)
}

/**
 * A built-in throughput floor counts an empty window as zero and fires (`compileRulePlan`). A query
 * skips that window, so it would miss traffic that stopped.
 */
const firesOnEmptyWindow = (
	form: Pick<RuleFormState, "signalType" | "comparator" | "alertOnNoData">,
): boolean =>
	form.signalType === "throughput" &&
	(form.comparator === "lt" || form.comparator === "lte") &&
	!form.alertOnNoData

/** Whether a built-in rule would watch something else, or less, once it is a query. */
export const losesMeaningAsQuery = (form: RuleFormState): boolean =>
	builtinAggregation(form.signalType) === null || firesOnEmptyWindow(form) || !queryKeepsScope(form)

/** What a built-in rule filters on, as the editable query-builder draft. */
export function builtinToQueryDraft(form: RuleFormState): QueryBuilderQueryDraft {
	const base = form.queryBuilderDraft
	const clauses = [
		"root_only = true",
		...Arr.map(scopeFilters(form), ({ field, value }) => `${field} ${quoteWhereValue(value)}`),
	]
	// A built-in rule over several services is evaluated once per service.
	const groupBy =
		savedNames(form.serviceNames).length > 1 && !form.groupBy.includes("service.name")
			? ["service.name", ...form.groupBy]
			: form.groupBy
	const fresh = createQueryDraft(0)
	return {
		...fresh,
		id: base.id,
		name: base.name,
		dataSource: "traces",
		aggregation: builtinAggregation(form.signalType) ?? base.aggregation,
		whereClause: Arr.join(clauses, " AND "),
		addOns: { ...fresh.addOns, groupBy: groupBy.length > 0 },
		groupBy: groupBy.length > 0 ? [...groupBy] : [],
	}
}

export interface BuiltinFromDraft {
	readonly fields: Pick<
		RuleFormState,
		"signalType" | "serviceNames" | "excludeServiceNames" | "environments" | "groupBy"
	>
	/** Parts of the query the built-in form cannot express, dropped by the switch. */
	readonly dropped: readonly string[]
}

/** The built-in form's reading of a query-builder draft, plus what it had to drop. */
export function queryDraftToBuiltin(form: RuleFormState): BuiltinFromDraft {
	const draft = form.queryBuilderDraft
	const dropped: string[] = []
	if (draft.dataSource !== "traces") dropped.push(`${draft.dataSource} data source`)
	const mapped = draft.dataSource === "traces" ? aggregationBuiltin(draft.aggregation) : null
	if (mapped === null) dropped.push(`${draft.aggregation} aggregation`)

	const serviceNames: string[] = []
	const excludeServiceNames: string[] = []
	const environments: string[] = []
	const parsed = parseWhereClause(draft.whereClause)
	for (const warning of parsed.warnings) dropped.push(warning.clause)
	for (const clause of parsed.clauses) {
		const key = normalizeKey(clause.key)
		if (key === "root_only" && clause.operator === "=" && clause.value === "true") continue
		if (key === "service.name" && clause.operator === "=") serviceNames.push(...splitCsv(clause.value))
		else if (key === "service.name" && clause.operator === "!=") excludeServiceNames.push(clause.value)
		else if (key === "deployment.environment" && clause.operator === "=")
			environments.push(...splitCsv(clause.value))
		else dropped.push(`${clause.key} ${clause.operator} ${clause.value}`)
	}

	const groupTokens = draft.addOns.groupBy
		? Arr.filter(draft.groupBy, (t) => t !== "none" && t.length > 0)
		: []
	// Several services already split per service; the token is implied, not a choice.
	const groupBy =
		serviceNames.length > 1 ? Arr.filter(groupTokens, (t) => t !== "service.name") : groupTokens
	// Built-in splits per named service and cannot add another split on top, so say what goes.
	const lostSplit = serviceNames.length > 0 ? Arr.filter(groupBy, (t) => t !== "service.name") : []
	if (lostSplit.length > 0) dropped.push(`split by ${Arr.join(lostSplit, ", ")}`)

	return {
		fields: {
			signalType: mapped ?? (form.signalType === "builder_query" ? "error_rate" : form.signalType),
			serviceNames,
			excludeServiceNames: serviceNames.length > 0 ? [] : excludeServiceNames,
			environments,
			groupBy: serviceNames.length > 0 ? [] : groupBy,
		},
		dropped,
	}
}

export interface KindSwitch {
	readonly form: RuleFormState
	/** Said once, next to the switch, when the move lost or could not carry something. */
	readonly notice: string | null
}

/**
 * Move the rule to another query mode, carrying its filters and keeping the
 * threshold's meaning: the value is converted through the stored unit, so 5%
 * on Built-in stays 5% in the builder and becomes 0.05 in SQL.
 */
export function switchSignalKind(form: RuleFormState, next: SignalKind): KindSwitch {
	const current = signalTypeToKind(form.signalType)
	if (next === current) return { form, notice: null }
	if (next === "anomaly") return { form: anomalyRuleForm(form), notice: null }
	if (current === "anomaly") {
		const left = leaveAnomaly(form)
		return next === "builtin" ? { form: left, notice: null } : moveToKind(left, next)
	}
	const moved = moveToKind(form, next)
	return { form: carryThreshold(form, moved.form), notice: moved.notice }
}

/** An anomaly rule's pinned tiers and timing mean nothing to a query: it starts from error rate. */
function leaveAnomaly(form: RuleFormState): RuleFormState {
	const fresh = defaultRuleForm()
	return {
		...form,
		signalType: "error_rate",
		anomalySignals: [],
		severity: fresh.severity,
		comparator: fresh.comparator,
		threshold: fresh.threshold,
		thresholdUpper: fresh.thresholdUpper,
		recoveryValue: fresh.recoveryValue,
		escalation: null,
		windowMinutes: fresh.windowMinutes,
		evaluationIntervalMinutes: fresh.evaluationIntervalMinutes,
		minimumSampleCount: fresh.minimumSampleCount,
		consecutiveBreachesRequired: fresh.consecutiveBreachesRequired,
		consecutiveHealthyRequired: fresh.consecutiveHealthyRequired,
		renotifyIntervalMinutes: fresh.renotifyIntervalMinutes,
		// Both tiers' destinations stay where people expect them: on the one remaining tier.
		destinationIds: Arr.dedupe([...form.destinationIds, ...(form.escalation?.destinationIds ?? [])]),
	}
}

function moveToKind(form: RuleFormState, next: SignalKind): KindSwitch {
	const current = signalTypeToKind(form.signalType)
	if (next === "raw_query") return { form: { ...form, signalType: "raw_query" }, notice: null }
	if (next === "builder_query") {
		if (current !== "builtin") return { form: { ...form, signalType: "builder_query" }, notice: null }
		return {
			form: { ...form, signalType: "builder_query", queryBuilderDraft: builtinToQueryDraft(form) },
			notice:
				form.signalType === "apdex"
					? "Apdex has no query builder aggregation. Filters carried over; pick an aggregation."
					: null,
		}
	}
	if (current === "builder_query") {
		const fromQuery = queryDraftToBuiltin(form)
		return {
			form: { ...form, ...fromQuery.fields },
			notice:
				fromQuery.dropped.length > 0
					? `Built-in can't express ${Arr.join(fromQuery.dropped, ", ")}. Dropped on switch.`
					: null,
		}
	}
	return {
		form: {
			...form,
			signalType: "error_rate",
			serviceNames: [],
			excludeServiceNames: [],
			environments: [],
		},
		notice: "SQL doesn't carry over to Built-in. Started from error rate on every service.",
	}
}

/** Re-express both thresholds in the moved form's unit, through the stored value. */
function carryThreshold(from: RuleFormState, to: RuleFormState): RuleFormState {
	const convert = (value: string) => {
		if (Str.trim(value).length === 0 || !Number.isFinite(Number(value))) return value
		return domainThresholdToForm(to, formThresholdToDomain(from, value))
	}
	return { ...to, threshold: convert(from.threshold), thresholdUpper: convert(from.thresholdUpper) }
}
