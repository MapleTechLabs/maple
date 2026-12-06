// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The inspector's field pieces: a labelled control, whole-number inputs that refuse bad text, selects, conditions. */
import {
	type AlertFlowCondition,
	AlertFlowConditionOp,
	AlertFlowFieldRef,
	type AlertFlowNode,
} from "@maple/domain/alert-flows"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { FieldErrorText, FieldGroupLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import type { SelectEntry } from "@maple/views/kit/Select"
import { SelectControl, selectControlId, selectOption } from "@maple/views/kit/SelectControl"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import { fieldId } from "../../../../model/alerts/flows/editor-derive"
import { FlowEditorMessage as Msg } from "./messages"
import type { FieldOutcome, FlowEditorModel } from "./model"

export type H = Html.H<Msg>

export { fieldId }

/** What the fields read off the Model: the errors and the text typed so far. */
export type FieldModel = Pick<FlowEditorModel, "fieldErrors" | "fieldText" | "brokenLogos">

/** A label over its control, with the field's error under it. `isSelect`: the control is a `SelectInput`. */
export const Labelled = (
	h: H,
	options: Readonly<{
		id: string
		text: string
		error?: string | undefined
		isSelect?: boolean | undefined
	}>,
	control: View.Content<Msg>,
) =>
	VStack(h, { gap: "1.5", className: "min-w-0" }).children(
		Label(h)
			.attr("for", options.isSelect === true ? selectControlId(options.id) : options.id)
			.children(options.text),
		control,
		options.error !== undefined && FieldErrorText(h).children(options.error),
	)

/** A caption over a control that names itself (a segmented select's aria-label), so it labels nothing. */
export const Captioned = (h: H, options: Readonly<{ text: string }>, control: View.Content<Msg>) =>
	VStack(h, { gap: "1.5", className: "min-w-0" }).children(
		FieldGroupLabel(h).attr("aria-hidden", "true").children(options.text),
		control,
	)

/** What an input's message does to the graph, kept with the text that sent it. */
const outcomeOf = (message: Msg): FieldOutcome | null => {
	switch (message._tag) {
		case "EditedNode":
			return { _tag: "Edit", node: message.node }
		case "EnteredInvalidField":
			return { _tag: "Invalid", key: message.key, message: message.message }
		case "RenamedBranchPath":
			return { _tag: "Rename", from: message.from, to: message.to, node: message.node }
		default:
			return null
	}
}

/** Sends what was typed as typed, so `0.` or `a,` survives until the value is whole. */
export const typed = (id: string, text: string, message: Msg): Msg =>
	Option.match(Option.fromNullishOr(outcomeOf(message)), {
		onNone: () => message,
		onSome: (outcome) => Msg.TypedField({ id, text, outcome }),
	})

export const TextInput = (
	h: H,
	model: FieldModel,
	options: Readonly<{
		id: string
		value: string
		placeholder?: string | undefined
		/** For a box with no label of its own (a condition's field and value). */
		ariaLabel?: string | undefined
		onInput: (value: string) => Msg
	}>,
) =>
	Input(h, { id: options.id, size: "sm" })
		.attrs({ placeholder: options.placeholder, "aria-label": options.ariaLabel })
		.value(model.fieldText[options.id] ?? options.value)
		.on("input", ({ value }) => typed(options.id, value, options.onInput(value)))

export const parseWhole = (raw: string, min: number, max: number): Option.Option<number> => {
	const trimmed = Str.trim(raw)
	const value = Number(trimmed)
	return trimmed !== "" && Number.isInteger(value) && value >= min && value <= max
		? Option.some(value)
		: Option.none()
}

/** A whole-number input: a valid value edits the node, anything else shows why and leaves it. */
export const WholeInput = (
	h: H,
	model: FieldModel,
	options: Readonly<{
		nodeId: string
		field: string
		text: string
		value: number
		min: number
		max: number
		apply: (value: number) => AlertFlowNode
	}>,
) => {
	const key = `${options.nodeId}.${options.field}`
	const id = fieldId(options.nodeId, options.field)
	return Labelled(
		h,
		{ id, text: options.text, error: model.fieldErrors[key] },
		Input(h, { id, size: "sm", type: "number" })
			.attrs({ min: String(options.min), max: String(options.max) })
			.value(model.fieldText[id] ?? String(options.value))
			.on("input", ({ value }) =>
				typed(
					id,
					value,
					Option.match(parseWhole(value, options.min, options.max), {
						onNone: () =>
							Msg.EnteredInvalidField({
								key,
								message: `Enter a whole number from ${options.min} to ${options.max}`,
							}),
						onSome: (whole) => Msg.EditedNode({ node: options.apply(whole) }),
					}),
				),
			),
	)
}

export const SelectInput = (
	h: H,
	options: Readonly<{
		id: string
		value: string
		isDisabled?: boolean | undefined
		ariaLabel?: string | undefined
		/** Shown while the value matches no entry (nothing picked yet). */
		placeholder?: string | undefined
		/** A mark before each option's label (a destination's logo). */
		optionIcon?: ((value: string) => View.Content<Msg> | undefined) | undefined
		onChange: (value: string) => Msg
	}>,
	entries: ReadonlyArray<SelectEntry>,
) =>
	SelectControl(h, {
		id: options.id,
		value: options.value,
		entries,
		size: "sm",
		className: "w-full",
		isDisabled: options.isDisabled ?? false,
		ariaLabel: options.ariaLabel,
		placeholder: options.placeholder,
		optionIcon: options.optionIcon,
		onChange: options.onChange,
	})

export const RemoveButton = (h: H, text: string, onRemove: Msg) =>
	IconButton(h, { label: text, size: "icon-xs", variant: "ghost-muted" }, [Icon(h, "XmarkIcon")]).on(
		"click",
		onRemove,
	)

// ---- Conditions --------------------------------------------------------------------------------

const OP_LABELS = {
	eq: "is",
	neq: "is not",
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
	in: "is one of",
	contains: "contains",
} as const satisfies Record<AlertFlowCondition["op"], string>

const isFieldRef = Schema.is(AlertFlowFieldRef)
const decodeOp = Schema.decodeUnknownOption(AlertFlowConditionOp)

/** What the value box holds: a list for `in`, a number when it reads as one. */
export const conditionValue = (op: AlertFlowCondition["op"], raw: string): AlertFlowCondition["value"] => {
	if (op === "in") return Arr.filter(Arr.map(Str.split(raw, ","), Str.trim), Str.isNonEmpty)
	const trimmed = Str.trim(raw)
	const asNumber = Number(trimmed)
	return trimmed !== "" &&
		Number.isFinite(asNumber) &&
		(op === "gt" || op === "gte" || op === "lt" || op === "lte")
		? asNumber
		: trimmed
}

const valueText = (value: AlertFlowCondition["value"]): string =>
	typeof value === "object" ? Arr.join(value, ", ") : String(value)

/** Field, operator and value of one condition; `onChange` rebuilds the node around the new one. */
export const ConditionRow = (
	h: H,
	model: FieldModel,
	options: Readonly<{
		nodeId: string
		key: string
		condition: AlertFlowCondition
		onChange: (condition: AlertFlowCondition) => AlertFlowNode
		onRemove?: Msg | undefined
	}>,
) => {
	const { condition } = options
	const errorKey = `${options.nodeId}.${options.key}.field`
	const error = model.fieldErrors[errorKey]
	return VStack(h, { gap: "1" }).children(
		HStack(h, { gap: "1.5", align: "start" }).children(
			h.div.class("min-w-0 grow").children(
				TextInput(h, model, {
					id: fieldId(options.nodeId, `${options.key}-field`),
					value: condition.field,
					ariaLabel: "Field",
					placeholder: "diagnosis.classification",
					onInput: (raw) =>
						isFieldRef(Str.trim(raw))
							? Msg.EditedNode({
									node: options.onChange({ ...condition, field: Str.trim(raw) }),
								})
							: Msg.EnteredInvalidField({
									key: errorKey,
									message:
										"Use trigger.value, signal.<node>.value, group.<label>, diagnosis.<field> or gather.<node>.count",
								}),
				}),
			),
			options.onRemove !== undefined && RemoveButton(h, "Remove condition", options.onRemove),
		),
		HStack(h, { gap: "1.5" }).children(
			SelectInput(
				h,
				{
					id: fieldId(options.nodeId, `${options.key}-op`),
					value: condition.op,
					ariaLabel: "Operator",
					onChange: (raw) =>
						Option.match(decodeOp(raw), {
							onNone: () => Msg.EditedNode({ node: options.onChange(condition) }),
							onSome: (op) =>
								Msg.EditedNode({
									node: options.onChange({
										...condition,
										op,
										value: conditionValue(op, valueText(condition.value)),
									}),
								}),
						}),
				},
				Arr.map(Rec.toEntries(OP_LABELS), ([value, text]) => selectOption(value, text)),
			),
			h.div.class("min-w-0 grow").children(
				TextInput(h, model, {
					id: fieldId(options.nodeId, `${options.key}-value`),
					value: valueText(condition.value),
					ariaLabel: "Value",
					placeholder: condition.op === "in" ? "a, b" : "value",
					onInput: (raw) =>
						Msg.EditedNode({
							node: options.onChange({
								...condition,
								value: conditionValue(condition.op, raw),
							}),
						}),
				}),
			),
		),
		error !== undefined && FieldErrorText(h).children(error),
	)
}
