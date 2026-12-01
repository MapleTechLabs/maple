import {
	type AlertFlowCondition,
	AlertFlowConditionOp,
	AlertFlowFieldRef,
	type AlertFlowNode,
} from "@maple/domain/alert-flows"
import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { fieldErrorText, fieldGroupLabel } from "@maple/views/ui/field"
import { iconButton } from "@maple/views/ui/icon-button"
import { icon } from "@maple/views/ui/icon"
import { input } from "@maple/views/ui/input"
import { label } from "@maple/views/ui/label"
import { type NativeSelectEntry, nativeOption, nativeSelect } from "@maple/views/ui/native-select"
import { hstack, vstack } from "@maple/views/ui/stack"
import { Message, type Model } from "./model"

// The inspector's field pieces: a labelled control, whole-number inputs that refuse bad text,
// selects, and the condition row branches and gates share.

type H = HtmlBuilder<Message>

export const fieldId = (nodeId: string, field: string): string => `flow-node-${nodeId}-${field}`

/** A label over its control, with the field's error under it. */
export const labelled = (
	h: H,
	options: Readonly<{ id: string; text: string; error?: string | undefined }>,
	control: Html,
): Html =>
	vstack(h, { gap: "1.5", className: "min-w-0" }, [
		label(h, { attributes: [h.For(options.id)] }, [options.text]),
		control,
		...(options.error === undefined ? [] : [fieldErrorText(h, {}, options.error)]),
	])

/** A caption over a control that names itself (a segmented select's aria-label), so it labels nothing. */
export const captioned = (h: H, options: Readonly<{ text: string }>, control: Html): Html =>
	vstack(h, { gap: "1.5", className: "min-w-0" }, [
		fieldGroupLabel(h, { attributes: [h.AriaHidden(true)] }, options.text),
		control,
	])

export const textInput = (
	h: H,
	options: Readonly<{
		id: string
		value: string
		placeholder?: string
		onInput: (value: string) => Message
	}>,
): Html =>
	input(h, {
		id: options.id,
		size: "sm",
		attributes: [
			h.Value(options.value),
			h.OnInput(options.onInput),
			...(options.placeholder === undefined ? [] : [h.Placeholder(options.placeholder)]),
		],
	})

export const parseWhole = (raw: string, min: number, max: number): Option.Option<number> => {
	const trimmed = Str.trim(raw)
	const value = Number(trimmed)
	return trimmed !== "" && Number.isInteger(value) && value >= min && value <= max
		? Option.some(value)
		: Option.none()
}

/** A whole-number input: a valid value edits the node, anything else shows why and leaves it. */
export const wholeInput = (
	h: H,
	model: Model,
	options: Readonly<{
		nodeId: string
		field: string
		text: string
		value: number
		min: number
		max: number
		apply: (value: number) => AlertFlowNode
	}>,
): Html => {
	const key = `${options.nodeId}.${options.field}`
	const id = fieldId(options.nodeId, options.field)
	return labelled(
		h,
		{ id, text: options.text, error: model.fieldErrors[key] },
		input(h, {
			id,
			size: "sm",
			type: "number",
			attributes: [
				h.Value(String(options.value)),
				h.Min(String(options.min)),
				h.Max(String(options.max)),
				h.OnInput((raw) =>
					Option.match(parseWhole(raw, options.min, options.max), {
						onNone: () =>
							Message.EnteredInvalidField({
								key,
								message: `Enter a whole number from ${options.min} to ${options.max}`,
							}),
						onSome: (value) => Message.EditedNode({ node: options.apply(value) }),
					}),
				),
			],
		}),
	)
}

export const selectInput = (
	h: H,
	options: Readonly<{
		id: string
		value: string
		isDisabled?: boolean
		onChange: (value: string) => Message
	}>,
	entries: ReadonlyArray<NativeSelectEntry>,
): Html =>
	nativeSelect(
		h,
		{
			size: "sm",
			value: options.value,
			isDisabled: options.isDisabled ?? false,
			attributes: [h.Id(options.id), h.OnChange(options.onChange)],
		},
		entries,
	)

export const removeButton = (h: H, text: string, onRemove: Message): Html =>
	iconButton(
		h,
		{ label: text, size: "icon-xs", variant: "ghost-muted", attributes: [h.OnClick(onRemove)] },
		[icon(h, "XmarkIcon")],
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
export const conditionRow = (
	h: H,
	model: Model,
	options: Readonly<{
		nodeId: string
		key: string
		condition: AlertFlowCondition
		onChange: (condition: AlertFlowCondition) => AlertFlowNode
		onRemove?: Message
	}>,
): Html => {
	const { condition } = options
	const errorKey = `${options.nodeId}.${options.key}.field`
	return vstack(h, { gap: "1" }, [
		hstack(h, { gap: "1.5", align: "start" }, [
			h.div(
				[h.Class("min-w-0 grow")],
				[
					textInput(h, {
						id: fieldId(options.nodeId, `${options.key}-field`),
						value: condition.field,
						placeholder: "diagnosis.classification",
						onInput: (raw) =>
							isFieldRef(Str.trim(raw))
								? Message.EditedNode({
										node: options.onChange({ ...condition, field: Str.trim(raw) }),
									})
								: Message.EnteredInvalidField({
										key: errorKey,
										message:
											"Use trigger.value, signal.<node>.value, group.<label>, diagnosis.<field> or gather.<node>.count",
									}),
					}),
				],
			),
			...(options.onRemove === undefined
				? []
				: [removeButton(h, "Remove condition", options.onRemove)]),
		]),
		hstack(h, { gap: "1.5" }, [
			selectInput(
				h,
				{
					id: fieldId(options.nodeId, `${options.key}-op`),
					value: condition.op,
					onChange: (raw) =>
						Option.match(decodeOp(raw), {
							onNone: () => Message.EditedNode({ node: options.onChange(condition) }),
							onSome: (op) =>
								Message.EditedNode({
									node: options.onChange({
										...condition,
										op,
										value: conditionValue(op, valueText(condition.value)),
									}),
								}),
						}),
				},
				Arr.map(Rec.toEntries(OP_LABELS), ([value, text]) => nativeOption(value, text)),
			),
			h.div(
				[h.Class("min-w-0 grow")],
				[
					textInput(h, {
						id: fieldId(options.nodeId, `${options.key}-value`),
						value: valueText(condition.value),
						placeholder: condition.op === "in" ? "a, b" : "value",
						onInput: (raw) =>
							Message.EditedNode({
								node: options.onChange({
									...condition,
									value: conditionValue(condition.op, raw),
								}),
							}),
					}),
				],
			),
		]),
		...(model.fieldErrors[errorKey] === undefined
			? []
			: [fieldErrorText(h, {}, model.fieldErrors[errorKey] ?? "")]),
	])
}
