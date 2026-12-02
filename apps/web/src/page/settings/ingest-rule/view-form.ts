import {
	IngestRuleField,
	IngestRuleOp,
	IngestRuleSignal,
	SEVERITY_LEVELS,
	SPAN_KINDS,
	SPAN_STATUSES,
	opsForField,
} from "@maple/domain/ingest-rules"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Autocomplete from "@maple/views/ui/autocomplete"
import { button } from "@maple/views/ui/button"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { iconButton } from "@maple/views/ui/icon-button"
import { input } from "@maple/views/ui/input"
import { label } from "@maple/views/ui/label"
import { nativeOption, nativeSelect } from "@maple/views/ui/native-select"
import { multiSegmentedSelect } from "@maple/views/ui/segmented-select"
import { toggle } from "@maple/views/ui/toggle"
import * as Combobox from "@maple/views/ui/combobox"
import {
	type ConditionDraft,
	FIELD_LABELS,
	fieldsFor,
	isKeyed,
	isListOp,
	isPresenceOp,
	OP_LABELS,
	splitList,
} from "../../../native/pages/settings/ingest-rule/form"
import { Message } from "./message"
import type { Model } from "./model"
import { SIGNAL_LABELS } from "../../../native/pages/settings/ingest-rule/summary"
import { keyBoxId } from "./update"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack, vstackClass } from "@maple/views/ui/stack"
import { Array as Arr, Record as Rec } from "effect"

// The "When ... where ..." half of the sentence: signals and conditions.

export type H = HtmlBuilder<Message>

/** One clause of the sentence: a lead word beside its controls. */
export const clause = (h: H, lead: string, children: ReadonlyArray<Html>): Html =>
	h.section(
		[h.Class("flex flex-col gap-3 border-t pt-5 sm:flex-row sm:gap-4")],
		[
			eyebrow(h, { variant: "mono", className: "w-14 shrink-0 pt-1.5", as: "div" }, [lead]),
			vstack(h, { gap: "3", shrink: true, grow: true }, children),
		],
	)

const isField = (value: string): value is IngestRuleField =>
	Arr.some(IngestRuleField.literals, (field) => field === value)
const isOp = (value: string): value is IngestRuleOp => Arr.some(IngestRuleOp.literals, (op) => op === value)

export const signalsClause = (h: H, model: Model): Html =>
	clause(h, "When", [
		multiSegmentedSelect<IngestRuleSignal, Message>(h, {
			size: "sm",
			ariaLabel: "Signals",
			value: model.draft.signals,
			onToggle: (signal) => Message.ToggledSignal({ signal }),
			// Parse rules read log bodies, so a parse rule stays on logs.
			options: Arr.map(IngestRuleSignal.literals, (signal) => ({
				value: signal,
				label: SIGNAL_LABELS[signal],
				ariaLabel: SIGNAL_LABELS[signal],
				isDisabled: model.draft.actionType === "parse",
			})),
			className: "self-start",
		}),
		typography(h, { size: "xs", tone: "muted", as: "p" }, ["arrive at Maple"]),
	])

/** A labelled native select whose shown choice always follows the model. */
export const select = (
	h: H,
	options: Readonly<{
		id: string
		label: string
		value: string
		entries: ReadonlyArray<{ readonly value: string; readonly label: string }>
		onChange: (value: string) => Message
		size?: "sm"
		className?: string
	}>,
): Html =>
	h.div(
		// A new option set gets a new element, and `Value` keeps the shown choice on the model's.
		[
			h.Key(
				`${options.id}:${Arr.join(
					Arr.map(options.entries, (entry) => entry.value),
					",",
				)}`,
			),
			h.Class(cn(vstackClass({ gap: "1" }), options.className)),
		],
		[
			label(h, { className: "sr-only", attributes: [h.For(options.id)] }, [options.label]),
			nativeSelect(
				h,
				{
					defaultValue: options.value,
					size: options.size ?? "default",
					attributes: [h.Id(options.id), h.Value(options.value), h.OnChange(options.onChange)],
				},
				Arr.map(options.entries, (entry) => nativeOption(entry.value, entry.label)),
			),
		],
	)

const keyInput = (h: H, model: Model, condition: ConditionDraft): Html => {
	const items =
		condition.field === "resource_attribute"
			? model.resourceKeys
			: [
					...new Set([
						...(model.draft.signals.includes("traces") ? model.spanKeys : []),
						...(model.draft.signals.includes("logs") ? model.logKeys : []),
					]),
				]
	return h.submodel({
		slotId: `ingest-rule-key-slot-${condition.id}`,
		model: model.keyBoxes[String(condition.id)] ?? Combobox.init(keyBoxId(condition.id), "autocomplete"),
		view: Autocomplete.view,
		toParentMessage: (message) => Message.GotKeyMessage({ id: condition.id, message }),
		viewInputs: {
			items,
			ariaLabel: `Condition ${condition.id} key`,
			placeholder: "http.route",
			emptyText: "No attributes match. Press Enter to use as typed",
			hasStartAddon: false,
			toView: ({ field, rest }) => h.div([h.Class("min-w-40 flex-1")], [field, ...rest]),
		},
	})
}

const chips = (h: H, condition: ConditionDraft, choices: ReadonlyArray<string>): Html => {
	const chosen = splitList(condition.values)
	return hstack(
		h,
		{
			gap: "1",
			align: "stretch",
			wrap: true,
			attributes: [h.Role("group"), h.AriaLabel(`Condition ${condition.id} values`)],
		},
		Arr.map(choices, (choice) =>
			toggle(
				h,
				{
					size: "sm",
					variant: "outline",
					isPressed: chosen.includes(choice),
					onClick: Message.ToggledConditionValue({ id: condition.id, value: choice }),
				},
				[choice],
			),
		),
	)
}

const operand = (h: H, condition: ConditionDraft): ReadonlyArray<Html> => {
	const id = `ingest-rule-value-${condition.id}`
	if (isPresenceOp(condition.op)) return []
	if (condition.field === "span_kind") return [chips(h, condition, SPAN_KINDS)]
	if (condition.field === "span_status") return [chips(h, condition, SPAN_STATUSES)]
	if (condition.field === "severity")
		return [
			select(h, {
				id,
				label: `Condition ${condition.id} level`,
				value: condition.value,
				entries: Arr.map(Rec.keys(SEVERITY_LEVELS), (level) => ({ value: level, label: level })),
				onChange: (value) => Message.ChangedConditionValue({ id: condition.id, value }),
			}),
		]
	const isList = isListOp(condition.op)
	return [
		input(h, {
			id,
			className: "min-w-40 flex-1",
			attributes: [
				h.AriaLabel(isList ? `Condition ${condition.id} values` : `Condition ${condition.id} value`),
				h.Value(isList ? condition.values : condition.value),
				h.Placeholder(isList ? "a, b, c" : condition.op === "regex" ? "^GET /health" : "value"),
				h.OnInput((value) =>
					isList
						? Message.ChangedConditionValues({ id: condition.id, values: value })
						: Message.ChangedConditionValue({ id: condition.id, value }),
				),
			],
		}),
	]
}

const conditionRow = (h: H, model: Model, condition: ConditionDraft, index: number): Html =>
	hstack(h, { gap: "2", wrap: true, attributes: [h.Key(String(condition.id))] }, [
		h.span([h.Class("text-muted-foreground w-8 shrink-0 text-xs")], [index === 0 ? "" : "and"]),
		select(h, {
			id: `ingest-rule-field-${condition.id}`,
			label: `Condition ${condition.id} field`,
			value: condition.field,
			entries: Arr.map(fieldsFor(model.draft.signals), (field) => ({
				value: field,
				label: FIELD_LABELS[field],
			})),
			onChange: (value) =>
				Message.ChangedConditionField({
					id: condition.id,
					field: isField(value) ? value : "service_name",
				}),
		}),
		...(isKeyed(condition.field) ? [keyInput(h, model, condition)] : []),
		select(h, {
			id: `ingest-rule-op-${condition.id}`,
			label: `Condition ${condition.id} operator`,
			value: condition.op,
			entries: Arr.map(opsForField(condition.field), (op) => ({ value: op, label: OP_LABELS[op] })),
			onChange: (value) =>
				Message.ChangedConditionOp({ id: condition.id, op: isOp(value) ? value : "eq" }),
		}),
		...operand(h, condition),
		iconButton(
			h,
			{
				label: `Remove condition ${condition.id}`,
				attributes: [h.OnClick(Message.RemovedCondition({ id: condition.id }))],
			},
			[icon(h, "XmarkIcon")],
		),
	])

export const conditionsClause = (h: H, model: Model): Html =>
	clause(h, "Where", [
		...(model.draft.conditions.length === 0
			? [
					typography(h, { size: "sm", tone: "muted", as: "p" }, [
						"Every record matches. Add a condition to narrow it.",
					]),
				]
			: Arr.map(model.draft.conditions, (condition, index) =>
					conditionRow(h, model, condition, index),
				)),
		// Indented past the "and" column so the button lines up with the condition fields.
		h.div(
			[h.Class(model.draft.conditions.length === 0 ? "" : "pl-10")],
			[
				button(
					h,
					{ variant: "outline", size: "sm", attributes: [h.OnClick(Message.AddedCondition())] },
					[
						icon(h, "PlusIcon", { attributes: [h.DataAttribute("icon", "inline-start")] }),
						"Add condition",
					],
				),
			],
		),
	])
