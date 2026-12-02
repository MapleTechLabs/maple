// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The manager's pure steps, as the Foldkit `variables-manager/update`: drafts, the open form, moves. */
import { toQueryBuilderMetricType } from "@maple/query-model"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Option, String as Str } from "effect"
import {
	draftError,
	newVariable,
	sourceKeyOf,
	sourceValueOf,
	VARIABLE_TYPES,
	withSourceValue,
	withType,
} from "../../../../../page/dashboards/kit/variables-manager/derive"
import type { FormField, SelectKey, Variable, VariablesManagerModel } from "./def"

type Model = VariablesManagerModel

/** The form's controls, read from the draft being edited (or blank when none is open). */
export const formFor = (model: Model, drafts: ReadonlyArray<Variable>, index: number | null): Model => {
	const draft = index === null ? undefined : drafts[index]
	const source = draft?.type === "query" ? draft.source : undefined
	return {
		...model,
		drafts,
		editingIndex: index,
		fields: {
			name: Field.init(draft?.name ?? ""),
			label: Field.init(draft?.label ?? ""),
			defaultValue: Field.init(draft?.defaultValue ?? ""),
			options: Field.init(
				draft?.type === "custom"
					? Arr.join(
							Arr.map(draft.options, (option) => option.value),
							", ",
						)
					: "",
			),
			attributeKey: Field.init(source === undefined ? "" : sourceKeyOf(source)),
			metricNames: Field.init(
				source?.kind === "metric"
					? Arr.join(source.metricNames, ", ")
					: source?.kind === "promql"
						? (source.match ?? "")
						: "",
			),
		},
		selects: {
			typeSelect: draft?.type ?? "query",
			sourceSelect: draft?.type === "query" ? sourceValueOf(draft) : "facet:service",
			metricTypeSelect: source?.kind === "metric" ? source.metricType : "gauge",
		},
	}
}

const EMPTY: Model = {
	drafts: [],
	editingIndex: null,
	startedEmpty: false,
	fields: {
		name: Field.init(),
		label: Field.init(),
		defaultValue: Field.init(),
		options: Field.init(),
		attributeKey: Field.init(),
		metricNames: Field.init(),
	},
	selects: { typeSelect: "query", sourceSelect: "facet:service", metricTypeSelect: "gauge" },
}

/** A session from the saved variables; none saved starts one blank draft with its form open. */
export const opened = (variables: ReadonlyArray<Variable>): Model => {
	const startedEmpty = variables.length === 0
	return formFor(
		{ ...EMPTY, startedEmpty },
		startedEmpty ? [newVariable()] : variables,
		startedEmpty ? 0 : null,
	)
}

const withDraft = (model: Model, update: (draft: Variable) => Variable): ReadonlyArray<Variable> =>
	Arr.map(model.drafts, (draft, index) => (index === model.editingIndex ? update(draft) : draft))

const withLabel = (draft: Variable, value: string): Variable => {
	const { label: _label, ...rest } = draft
	return value === "" ? rest : { ...rest, label: value }
}

const withDefault = (draft: Variable, value: string): Variable => {
	const { defaultValue: _defaultValue, ...rest } = draft
	return value === "" ? rest : { ...rest, defaultValue: value }
}

const splitList = (value: string) =>
	Arr.filter(
		Arr.map(Str.split(",")(value), (part) => Str.trim(part)),
		(part) => part.length > 0,
	)

/** A typed value lands in the draft. */
const applyField = (draft: Variable, field: FormField, value: string): Variable => {
	switch (field) {
		case "name":
			return { ...draft, name: value }
		case "label":
			return withLabel(draft, value)
		case "defaultValue":
			return withDefault(draft, value)
		case "options":
			return draft.type !== "custom"
				? draft
				: { ...draft, options: Arr.map(splitList(value), (option) => ({ value: option })) }
		case "attributeKey":
			if (draft.type !== "query" || draft.source.kind === "facet") return draft
			return draft.source.kind === "promql"
				? { ...draft, source: { ...draft.source, label: Str.trim(value) } }
				: { ...draft, source: { ...draft.source, attributeKey: value } }
		case "metricNames":
			if (draft.type === "query" && draft.source.kind === "promql") {
				const { match: _, ...rest } = draft.source
				const match = Str.trim(value)
				return { ...draft, source: match === "" ? rest : { ...rest, match } }
			}
			return draft.type !== "query" || draft.source.kind !== "metric"
				? draft
				: {
						...draft,
						source: {
							...draft.source,
							metricNames: Arr.map(Str.split(",")(value), (name) => Str.trim(name)),
						},
					}
	}
}

export const changedField = (model: Model, field: FormField, value: string): Model => ({
	...model,
	fields: { ...model.fields, [field]: Field.changedValue(model.fields[field], value) },
	drafts: withDraft(model, (draft) => applyField(draft, field, value)),
})

export const touchedField = (model: Model, field: FormField, isFocused: boolean): Model => ({
	...model,
	fields: {
		...model.fields,
		[field]: isFocused
			? Field.focusedControl(model.fields[field])
			: Field.blurredControl(model.fields[field]),
	},
})

const applyType = (draft: Variable, value: string): Variable =>
	Option.match(
		Arr.findFirst(VARIABLE_TYPES, (candidate) => candidate === value),
		{ onNone: () => draft, onSome: (type) => withType(draft, type) },
	)

const applySource = (draft: Variable, value: string): Variable =>
	draft.type === "query" ? withSourceValue(draft, value) : draft

const applyMetricType = (draft: Variable, value: string): Variable => {
	const metricType = toQueryBuilderMetricType(value)
	return draft.type === "query" &&
		draft.source.kind === "metric" &&
		metricType !== undefined &&
		metricType !== null
		? { ...draft, source: { ...draft.source, metricType } }
		: draft
}

const APPLY = {
	typeSelect: applyType,
	sourceSelect: applySource,
	metricTypeSelect: applyMetricType,
} satisfies Record<SelectKey, (draft: Variable, value: string) => Variable>

/** A pick retypes the draft and re-reads the form from it, keeping the typed name, label and default. */
export const pickedSelect = (model: Model, key: SelectKey, value: string): Model => {
	const drafts = withDraft(model, (draft) => APPLY[key](draft, value))
	const refreshed = formFor(model, drafts, model.editingIndex)
	return {
		...refreshed,
		fields: {
			...refreshed.fields,
			name: model.fields.name,
			label: model.fields.label,
			defaultValue: model.fields.defaultValue,
		},
		selects: { ...refreshed.selects, [key]: value },
	}
}

export const toggledIncludeAll = (model: Model): Model => ({
	...model,
	drafts: withDraft(model, (draft) => {
		const { includeAll, ...rest } = draft
		return includeAll === true ? rest : { ...rest, includeAll: true }
	}),
})

/** The expanded form follows its draft. */
export const moved = (model: Model, index: number, delta: -1 | 1): Model => {
	const target = index + delta
	const draft = model.drafts[index]
	if (draft === undefined || target < 0 || target >= model.drafts.length) return model
	const without = Arr.remove(model.drafts, index)
	const current = model.editingIndex
	return {
		...model,
		drafts: Arr.insertAt(without, target, draft).pipe(Option.getOrElse(() => model.drafts)),
		editingIndex: current === index ? target : current === target ? index : current,
	}
}

export const removed = (model: Model, index: number): Model => {
	const current = model.editingIndex
	return {
		...model,
		drafts: Arr.remove(model.drafts, index),
		editingIndex: current === null || current === index ? null : current > index ? current - 1 : current,
	}
}

export const added = (model: Model): Model =>
	formFor(model, [...model.drafts, newVariable()], model.drafts.length)

export const hasErrors = (model: Model): boolean =>
	Arr.some(model.drafts, (draft, index) => draftError(draft, index, model.drafts) !== null)
