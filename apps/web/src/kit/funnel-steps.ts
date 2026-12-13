import { FunnelPageStep, FunnelSessionDimension, FunnelSessionStep } from "@maple/query-model"
import { defineTaggedUnion } from "@maple/views/data/tagged-union"
import { Number as Num, Array as Arr, Option, Schema } from "effect"

// The funnel step builder: an ordered list of steps, each an event name, a page path or (first
// step only) a session dimension. The dashboard funnel and paths editors and /product-analytics
// mount it; the caller keeps the combobox and select states and applies the `StepEdit`s.

const StepKind = Schema.Literals(["event", "page", "session"])

type StepKind = typeof StepKind.Type

const StepTextField = Schema.Literals(["eventName", "pagePath", "host", "value", "filterClause"])

type StepTextField = typeof StepTextField.Type

/** Which builder a control belongs to: a funnel's steps, or a paths view's single anchor. */
export const StepScope = Schema.Literals(["funnel", "paths"])

export type StepScope = typeof StepScope.Type

/** The wire step plus an event step's filter as typed. */
export const StepDraft = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("event"),
		eventName: Schema.String,
		attributeEquals: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		filterClause: Schema.optionalKey(Schema.String),
	}),
	FunnelPageStep,
	FunnelSessionStep,
])

export type StepDraft = typeof StepDraft.Type

/** A name to pick for a step, with how often it was seen (`null` when unknown). */
export type StepSuggestion = Readonly<{ name: string; count: number | null }>

/** What the builder's controls ask of the step list. */
export const StepEdit = defineTaggedUnion({
	SetKind: { index: Schema.Number, kind: StepKind },
	ChangedText: { index: Schema.Number, field: StepTextField, value: Schema.String },
	SetDimension: { index: Schema.Number, dimension: FunnelSessionDimension },
	Moved: { index: Schema.Number, delta: Schema.Number },
	Removed: { index: Schema.Number },
	Added: {},
})

export type StepEdit = typeof StepEdit.Type

/** A step's kind changed, carrying nothing over. */
const withKind = (step: StepDraft, kind: StepKind): StepDraft => {
	if (step.kind === kind) return step
	switch (kind) {
		case "event":
			return { kind: "event", eventName: "" }
		case "page":
			return { kind: "page", pagePath: "" }
		case "session":
			return { kind: "session", dimension: "referrerHost", value: "" }
	}
}

/** A typed field of a step; an emptied host or filter drops its key. */
const withText = (step: StepDraft, field: StepTextField, value: string): StepDraft => {
	switch (step.kind) {
		case "event": {
			if (field === "eventName") return { ...step, eventName: value }
			if (field !== "filterClause") return step
			const { filterClause: _clause, ...rest } = step
			return value === "" ? rest : { ...rest, filterClause: value }
		}
		case "page": {
			if (field === "pagePath") return { ...step, pagePath: value }
			if (field !== "host") return step
			const { host: _host, ...rest } = step
			return value === "" ? rest : { ...rest, host: value }
		}
		case "session":
			return field === "value" ? { ...step, value } : step
	}
}

/** An item moved within the list; out of range is a no-op. */
const move = <T>(items: ReadonlyArray<T>, from: number, to: number): ReadonlyArray<T> => {
	const item = items[from]
	if (to < 0 || to >= items.length || item === undefined) return items
	const rest = Arr.filter(items, (_, index) => index !== from)
	return [...rest.slice(0, to), item, ...rest.slice(to)]
}

/** A step moved; a session step past step 1 is demoted to an event step. */
const reorderSteps = (steps: ReadonlyArray<StepDraft>, from: number, to: number): ReadonlyArray<StepDraft> =>
	Arr.map(move(steps, from, to), (step, index) =>
		index > 0 && step.kind === "session" ? withKind(step, "event") : step,
	)

const updateAt = <T>(items: ReadonlyArray<T>, index: number, update: (item: T) => T): ReadonlyArray<T> =>
	Arr.map(items, (item, position) => (position === index ? update(item) : item))

/** A `StepEdit` applied to a step list; adding stops at `maxSteps`. */
export const applyStepEdit = (
	steps: ReadonlyArray<StepDraft>,
	edit: StepEdit,
	maxSteps: number,
): ReadonlyArray<StepDraft> => {
	switch (edit._tag) {
		case "SetKind":
			return updateAt(steps, edit.index, (step) => withKind(step, edit.kind))
		case "ChangedText":
			return updateAt(steps, edit.index, (step) => withText(step, edit.field, edit.value))
		case "SetDimension":
			return updateAt(steps, edit.index, (step) =>
				step.kind === "session" ? { ...step, dimension: edit.dimension } : step,
			)
		case "Moved":
			return reorderSteps(steps, edit.index, Num.sum(edit.index, edit.delta))
		case "Removed":
			return Arr.filter(steps, (_, index) => index !== edit.index)
		case "Added":
			return steps.length >= maxSteps ? steps : [...steps, { kind: "event", eventName: "" }]
	}
}

/** A `StepEdit` applied to a paths anchor; an edit that would make it a session step is dropped. */
export const applyAnchorEdit = (anchor: StepDraft, edit: StepEdit): StepDraft => {
	const [next] = applyStepEdit([anchor], edit, 1)
	return next === undefined || next.kind === "session" ? anchor : next
}

// Control ids: `step-<control>-<scope>-<index>`, so one parent can hold several builders. No `:` or
// `.`: the combobox finds its input with the id in a CSS selector.

type StepControl = "kind" | "dimension" | "eventName" | "pagePath" | "host" | "value"

export const stepControlId = (scope: StepScope, index: number, control: StepControl): string =>
	`step-${control}-${scope}-${index}`

export type ScopedStepEdit = Readonly<{ scope: StepScope; edit: StepEdit }>

const decodeKind = Schema.decodeUnknownOption(StepKind)

const decodeScope = Schema.decodeUnknownOption(StepScope)

const decodeDimension = Schema.decodeUnknownOption(FunnelSessionDimension)

/** A control's new value as the edit it makes, and the builder it belongs to; `None` for another id. */
export const stepEditOf = (id: string, value: string): Option.Option<ScopedStepEdit> => {
	const match = /^step-(kind|dimension|eventName|pagePath)-(funnel|paths)-(\d+)$/.exec(id)
	const [, control, rawScope, rawIndex] = match ?? []
	const scope = decodeScope(rawScope)
	if (control === undefined || Option.isNone(scope) || rawIndex === undefined) return Option.none()
	const index = Number(rawIndex)
	const edit: Option.Option<StepEdit> =
		control === "kind"
			? Option.map(decodeKind(value), (kind) => StepEdit.SetKind({ index, kind }))
			: control === "dimension"
				? Option.map(decodeDimension(value), (dimension) =>
						StepEdit.SetDimension({ index, dimension }),
					)
				: Option.some(
						StepEdit.ChangedText({
							index,
							field: control === "pagePath" ? "pagePath" : "eventName",
							value,
						}),
					)
	return Option.map(edit, (stepEdit) => ({ scope: scope.value, edit: stepEdit }))
}
