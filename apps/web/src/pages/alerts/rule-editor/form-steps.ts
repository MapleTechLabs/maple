import type {
	AlertDestinationId,
	AlertSeverity,
	AlertSignalType,
	AnomalySignalType,
	EscalationChainId,
} from "@maple/domain/http"
import { ANOMALY_SIGNALS } from "@maple/web-data/alerts/anomaly-rule"
import { isScopeUnwritable, switchSignalKind } from "@maple/web-data/alerts/rule-modes"
import { ALERT_TEMPLATES } from "../model/shared/templates"
import { suggestCriticalThreshold } from "./derive"
import { asFormState, fromFormState, type RuleForm } from "./form"
import type { SignalKind, TextField, Tier } from "./form"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"

export const setText = (form: RuleForm, field: TextField, value: string): RuleForm => ({
	...form,
	[field]: value,
})

export const setEscalationField = (
	form: RuleForm,
	field: "threshold" | "recoveryValue",
	value: string,
): RuleForm =>
	form.escalation === null ? form : { ...form, escalation: { ...form.escalation, [field]: value } }

/** How breaches are counted, a select inside the "Fire after" sentence. */
export const BREACH_MODE_SELECT_ID = "rule-breach-mode"

/** Breaches counted in a row (no window), or out of the last N checks, starting two past the count. */
export const setBreachMode = (form: RuleForm, mode: string): RuleForm => {
	if (mode !== "window") return { ...form, breachesOutOf: "" }
	if (Str.trim(form.breachesOutOf).length > 0) return form
	const required = Number(Str.trim(form.consecutiveBreachesRequired))
	return {
		...form,
		breachesOutOf: Number.isInteger(required) && required > 0 ? String(Num.sum(required, 2)) : "5",
	}
}

/** The mode switch as a select, below `sm` where the four segments do not fit. */
export const KIND_SELECT_ID = "rule-kind"

/** A tier's escalation chain select, and its "None" value. */
export const chainSelectIdOf = (tier: Tier): string => `rule-chain-${tier}`
export const NO_CHAIN = "none"

export const setTierChain = (form: RuleForm, tier: Tier, chainId: EscalationChainId | null): RuleForm =>
	tier === "warning"
		? { ...form, escalationChainId: chainId }
		: form.escalation === null
			? form
			: { ...form, escalation: { ...form.escalation, escalationChainId: chainId } }

/** The switch carries filters and the threshold's meaning, and may leave a notice. */
export const switchKind = (form: RuleForm, kind: SignalKind): { form: RuleForm; notice: string | null } => {
	const moved = switchSignalKind(asFormState(form), kind)
	return { form: fromFormState(moved.form), notice: moved.notice }
}

export const setBuiltinSignal = (form: RuleForm, signalType: AlertSignalType): RuleForm => ({
	...form,
	signalType,
})

export const setSeverity = (form: RuleForm, severity: AlertSeverity): RuleForm => ({ ...form, severity })

export const addCriticalTier = (form: RuleForm): RuleForm => ({
	...form,
	severity: "warning",
	escalation: {
		threshold: suggestCriticalThreshold(form),
		recoveryValue: "",
		destinationIds: [],
		escalationChainId: null,
	},
})

/** An anomaly rule's signal toggled in or out of its scope, kept in the editor's order. */
export const toggleAnomalySignal = (form: RuleForm, signal: AnomalySignalType): RuleForm => ({
	...form,
	anomalySignals: form.anomalySignals.includes(signal)
		? Arr.filter(form.anomalySignals, (existing) => existing !== signal)
		: Arr.filter(
				ANOMALY_SIGNALS,
				(candidate) => candidate === signal || form.anomalySignals.includes(candidate),
			),
})

/** Services: each named service is already its own group, and exclude only narrows "all services". */
export const setServices = (form: RuleForm, serviceNames: ReadonlyArray<string>): RuleForm => ({
	...form,
	serviceNames: [...serviceNames],
	groupBy: serviceNames.length > 0 ? [] : form.groupBy,
	excludeServiceNames: serviceNames.length > 0 ? [] : form.excludeServiceNames,
})

/** A chip picker's selection written to its field, by picker id. */
export const setChips = (form: RuleForm, id: string, values: ReadonlyArray<string>): RuleForm => {
	switch (id) {
		case "rule-services":
			return setServices(form, values)
		case "rule-environments":
			return { ...form, environments: [...values] }
		case "rule-group-by":
			return { ...form, groupBy: [...values] }
		case "rule-exclude":
			return { ...form, excludeServiceNames: [...values] }
		default:
			return form
	}
}

export const updateTierIds = (
	form: RuleForm,
	tier: Tier,
	update: (ids: ReadonlyArray<AlertDestinationId>) => ReadonlyArray<AlertDestinationId>,
): RuleForm =>
	tier === "warning"
		? { ...form, destinationIds: [...update(form.destinationIds)] }
		: form.escalation === null
			? form
			: {
					...form,
					escalation: {
						...form.escalation,
						destinationIds: [...update(form.escalation.destinationIds)],
					},
				}

/**
 * A destination picked for a tier joins it. On an anomaly rule it also leaves the other tier:
 * critical anomaly pages already reach the warning destinations, so being on both only doubles
 * the page. A threshold rule keeps it on both, since each of its tiers needs its own destinations.
 */
export const assignToTier = (form: RuleForm, tier: Tier, id: AlertDestinationId): RuleForm =>
	updateTierIds(
		form.signalType === "anomaly"
			? updateTierIds(form, tier === "warning" ? "critical" : "warning", removeId(id))
			: form,
		tier,
		addId(id),
	)

export const addId = (id: AlertDestinationId) => (ids: ReadonlyArray<AlertDestinationId>) => [
	...new Set([...ids, id]),
]
export const removeId = (id: AlertDestinationId) => (ids: ReadonlyArray<AlertDestinationId>) =>
	Arr.filter(ids, (existing) => existing !== id)

/**
 * Templates fill the query builder. Apdex has no builder aggregation and some scopes cannot be
 * written as a filter: those stay Built-in.
 */
export const pickTemplate = (form: RuleForm, templateId: string): RuleForm => {
	const template = Arr.findFirst(ALERT_TEMPLATES, (candidate) => candidate.id === templateId)
	if (Option.isNone(template)) return form
	const applied = fromFormState(template.value.apply(form))
	return applied.signalType === "apdex" || isScopeUnwritable(applied)
		? applied
		: switchKind(applied, "builder_query").form
}

const MAX_TAGS = 20
const MAX_TAG_LENGTH = 32

/** Text as a canonical tag, unless empty, already there, or over the limit. */
const addTag = (form: RuleForm, raw: string): RuleForm => {
	const tag = Str.slice(0, MAX_TAG_LENGTH)(Str.toLowerCase(Str.trim(raw)))
	if (tag.length === 0 || form.tags.includes(tag) || form.tags.length >= MAX_TAGS) return form
	return { ...form, tags: [...form.tags, tag] }
}

/** The form's tags that are still selected, then the added ones. */
export const setTags = (form: RuleForm, selected: ReadonlyArray<string>): RuleForm =>
	Arr.reduce(
		Arr.filter(selected, (tag) => !form.tags.includes(tag)),
		{ ...form, tags: Arr.filter(form.tags, (tag) => selected.includes(tag)) },
		addTag,
	)

/** A variable token after the body, space-separated. */
export const appendVariable = (form: RuleForm, key: string): RuleForm => {
	const token = `{{ ${key} }}`
	return {
		...form,
		notificationBody: form.notificationBody.length > 0 ? `${form.notificationBody} ${token}` : token,
	}
}
