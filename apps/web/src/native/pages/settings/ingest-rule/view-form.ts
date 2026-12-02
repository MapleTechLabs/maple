// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The "When ... where ..." half of the sentence: signals and conditions. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import {
	IngestRuleField,
	IngestRuleOp,
	IngestRuleSignal,
	opsForField,
	SEVERITY_LEVELS,
	SPAN_KINDS,
	SPAN_STATUSES,
} from "@maple/domain/ingest-rules"
import { cn } from "@maple/ui/lib/utils"
import { AutocompleteView } from "@maple/views/kit/Autocomplete"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { NativeSelect } from "@maple/views/kit/NativeSelect"
import { MultiSegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Toggle } from "@maple/views/kit/Toggle"
import { Typography } from "@maple/views/kit/Typography"
import { nativeOption } from "@maple/views/ui/native-select.helpers"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, Record as Rec } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	type ConditionDraft,
	type Draft,
	FIELD_LABELS,
	fieldsFor,
	isKeyed,
	isListOp,
	isPresenceOp,
	OP_LABELS,
	splitList,
} from "./form"
import { type Ctx, IngestRuleMessage as Message } from "./model"
import { SIGNAL_LABELS } from "./summary"

export type H = Html.H<Message>

/** What the form's views read: the editor's Model, props and queries, and the draft it shows. */
export type V = Ctx & { readonly draft: Draft }

export const keyBoxId = (conditionId: number) => `ingest-rule-key-${conditionId}`

/** One clause of the sentence: a lead word beside its controls. */
export const clause = (h: H, lead: string, children: ReadonlyArray<View.Content<Message>>) =>
	h.section
		.class("flex flex-col gap-3 border-t pt-5 sm:flex-row sm:gap-4")
		.children(
			Eyebrow(h, { variant: "mono", className: "w-14 shrink-0 pt-1.5", as: "div" }, [lead]),
			VStack(h, { gap: "3", shrink: true, grow: true }).children(children),
		)

const isField = (value: string): value is IngestRuleField =>
	Arr.some(IngestRuleField.literals, (field) => field === value)
const isOp = (value: string): value is IngestRuleOp => Arr.some(IngestRuleOp.literals, (op) => op === value)

export const signalsClause = (h: H, v: V) =>
	clause(h, "When", [
		MultiSegmentedSelect(h, {
			size: "sm",
			ariaLabel: "Signals",
			value: v.draft.signals,
			onToggle: (signal) => Message.ToggledSignal({ signal }),
			// Parse rules read log bodies, so a parse rule stays on logs.
			options: Arr.map(IngestRuleSignal.literals, (signal) => ({
				value: signal,
				label: SIGNAL_LABELS[signal],
				ariaLabel: SIGNAL_LABELS[signal],
				isDisabled: v.draft.actionType === "parse",
			})),
			className: "self-start",
		}),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children("arrive at Maple"),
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
) =>
	h.div
		.class(cn(vstackClass({ gap: "1" }), options.className))
		.key(
			`${options.id}:${Arr.join(
				Arr.map(options.entries, (entry) => entry.value),
				",",
			)}`,
		)
		.children(
			Label(h, { className: "sr-only" }).attr("for", options.id).children(options.label),
			NativeSelect(
				h,
				{ defaultValue: options.value, size: options.size ?? "default" },
				Arr.map(options.entries, (entry) => nativeOption(entry.value, entry.label)),
			)
				.id(options.id)
				.value(options.value)
				.on("change", ({ value }) => options.onChange(value)),
		)

const keysOf = (result: AsyncResult.AsyncResult<ReadonlyArray<string>>): ReadonlyArray<string> =>
	AsyncResult.isSuccess(result) ? result.value : []

/** The condition's key, an autocomplete over the keys seen lately; keyed by field so a new field starts empty. */
const keyInput = (h: H, v: V, condition: ConditionDraft) => {
	const items =
		condition.field === "resource_attribute"
			? keysOf(v.queries.resourceKeys)
			: [
					...new Set([
						...(v.draft.signals.includes("traces") ? keysOf(v.queries.spanKeys) : []),
						...(v.draft.signals.includes("logs") ? keysOf(v.queries.logKeys) : []),
					]),
				]
	return Combobox(h, {
		key: `${keyBoxId(condition.id)}:${condition.field}`,
		props: {
			id: keyBoxId(condition.id),
			mode: "autocomplete",
			items,
			selected: [],
			initialInput: condition.key,
		},
		onEmit: (event) =>
			event._tag === "ChangedInput" || event._tag === "ChangedValue"
				? Message.ChangedConditionKey({ id: condition.id, key: event.value })
				: undefined,
		view: (autocomplete) => {
			const { field, rest } = AutocompleteView(h, autocomplete, {
				items,
				ariaLabel: `Condition ${condition.id} key`,
				placeholder: "http.route",
				emptyText: "No attributes match. Press Enter to use as typed",
				hasStartAddon: false,
			})
			return h.div.class("min-w-40 flex-1").children(field, rest)
		},
	})
}

const chips = (h: H, condition: ConditionDraft, choices: ReadonlyArray<string>) => {
	const chosen = splitList(condition.values)
	return HStack(h, { gap: "1", align: "stretch", wrap: true })
		.attrs({ role: "group", "aria-label": `Condition ${condition.id} values` })
		.children(
			Arr.map(choices, (choice) =>
				Toggle(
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

const operand = (h: H, condition: ConditionDraft): ReadonlyArray<View.Content<Message>> => {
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
		Input(h, { id, className: "min-w-40 flex-1" })
			.attrs({
				"aria-label": isList ? `Condition ${condition.id} values` : `Condition ${condition.id} value`,
				placeholder: isList ? "a, b, c" : condition.op === "regex" ? "^GET /health" : "value",
			})
			.value(isList ? condition.values : condition.value)
			.on("input", ({ value }) =>
				isList
					? Message.ChangedConditionValues({ id: condition.id, values: value })
					: Message.ChangedConditionValue({ id: condition.id, value }),
			),
	]
}

const conditionRow = (h: H, v: V, condition: ConditionDraft, index: number) =>
	HStack(h, { gap: "2", wrap: true })
		.key(String(condition.id))
		.children(
			h.span.class("text-muted-foreground w-8 shrink-0 text-xs").children(index === 0 ? "" : "and"),
			select(h, {
				id: `ingest-rule-field-${condition.id}`,
				label: `Condition ${condition.id} field`,
				value: condition.field,
				entries: Arr.map(fieldsFor(v.draft.signals), (field) => ({
					value: field,
					label: FIELD_LABELS[field],
				})),
				onChange: (value) =>
					Message.ChangedConditionField({
						id: condition.id,
						field: isField(value) ? value : "service_name",
					}),
			}),
			isKeyed(condition.field) ? keyInput(h, v, condition) : null,
			select(h, {
				id: `ingest-rule-op-${condition.id}`,
				label: `Condition ${condition.id} operator`,
				value: condition.op,
				entries: Arr.map(opsForField(condition.field), (op) => ({ value: op, label: OP_LABELS[op] })),
				onChange: (value) =>
					Message.ChangedConditionOp({ id: condition.id, op: isOp(value) ? value : "eq" }),
			}),
			operand(h, condition),
			IconButton(h, { label: `Remove condition ${condition.id}` }, [Icon(h, "XmarkIcon")]).on(
				"click",
				Message.RemovedCondition({ id: condition.id }),
			),
		)

export const conditionsClause = (h: H, v: V) =>
	clause(h, "Where", [
		...(v.draft.conditions.length === 0
			? [
					Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						"Every record matches. Add a condition to narrow it.",
					),
				]
			: Arr.map(v.draft.conditions, (condition, index) => conditionRow(h, v, condition, index))),
		// Indented past the "and" column so the button lines up with the condition fields.
		h.div
			.class(v.draft.conditions.length === 0 ? "" : "pl-10")
			.children(
				Button(h, { variant: "outline", size: "sm" }, [
					Icon(h, "PlusIcon", {}).attr("data-icon", "inline-start"),
					"Add condition",
				]).on("click", Message.AddedCondition()),
			),
	])
