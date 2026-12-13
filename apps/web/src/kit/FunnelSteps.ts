// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatNumber } from "@maple/domain/format"
import { FUNNEL_SESSION_DIMENSION_LABEL } from "@maple/query-model"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxView } from "@maple/views/kit/ComboboxView"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { Panel } from "@maple/views/kit/Panel"
import { Select, type SelectOption, SelectView } from "@maple/views/kit/Select"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { FUNNEL_SESSION_DIMENSIONS } from "../pages/dashboards/model/kit/funnel-definition"
import {
	type StepDraft,
	StepEdit,
	type StepScope,
	type StepSuggestion,
	stepControlId,
	stepEditOf,
} from "./funnel-steps"
import { WhereEditor } from "./WhereEditor"
import { WhereFieldWithoutLookups } from "./WhereField"

// The funnel step builder (Effect UI), as `page/kit/funnel-steps`: an ordered list of steps, each an
// event name, a page path or (first step only) a session dimension. The owner holds the steps and
// applies the `StepEdit`s; each select and combobox keeps its own open state.

export {
	applyAnchorEdit,
	applyStepEdit,
	StepDraft,
	StepEdit,
	StepScope,
	type StepSuggestion,
} from "./funnel-steps"

const KIND_LABEL = { event: "Event", page: "Page", session: "Session" } as const

const SESSION_PLACEHOLDER = {
	referrerHost: "e.g. news.ycombinator.com",
	utmSource: "e.g. twitter",
	utmMedium: "e.g. cpc",
	utmCampaign: "e.g. launch-week",
	country: "e.g. DE",
	host: "e.g. app.example.com",
} as const

export type StepBuilderOptions<M> = Readonly<{
	/** Names this builder's controls apart from another one on the page. */
	scope: StepScope
	steps: ReadonlyArray<StepDraft>
	eventNames: ReadonlyArray<StepSuggestion>
	pagePaths: ReadonlyArray<StepSuggestion>
	maxSteps: number
	/**
	 * Changes when the owner replaces the steps from outside (a new definition), so each name input
	 * starts again from its step's value instead of what it last held.
	 */
	resetKey: string
	/** `isTyping`: a keystroke in a name input, which the owner may hold back until typing pauses. */
	onEdit: (edit: StepEdit, isTyping: boolean) => M
	/** Drawn under an event step's row: the property filter. */
	eventStepExtra?: ((step: StepDraft & { kind: "event" }, index: number) => View.Content<M>) | undefined
}>

const StepSelect = <M>(
	h: Html.H<M>,
	options: StepBuilderOptions<M>,
	id: string,
	value: string,
	items: ReadonlyArray<SelectOption>,
	inputs: Readonly<{ className: string; ariaLabel: string }>,
) => {
	const entries = Arr.map(items, (item) => ({ _tag: "Item" as const, item }))
	return Select(h, {
		key: id,
		props: { id, value, entries },
		onEmit: {
			ChangedValue: ({ value: picked }) =>
				Option.getOrUndefined(
					Option.map(stepEditOf(id, picked), ({ edit }) => options.onEdit(edit, false)),
				),
		},
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries,
					size: "sm",
					className: inputs.className,
					ariaLabel: inputs.ariaLabel,
				}),
			),
	})
}

/** Free text, with the window's names to pick from. */
const SuggestingInput = <M>(
	h: Html.H<M>,
	options: StepBuilderOptions<M>,
	id: string,
	value: string,
	suggestions: ReadonlyArray<StepSuggestion>,
	inputs: Readonly<{ placeholder: string; ariaLabel: string; empty: string; isMono: boolean }>,
) => {
	const names = Arr.map(suggestions, (suggestion) => suggestion.name)
	const counts = new Map(Arr.map(suggestions, (suggestion) => [suggestion.name, suggestion.count]))
	const edit = (typed: string, isTyping: boolean) =>
		Option.getOrUndefined(
			Option.map(stepEditOf(id, typed), (scoped) => options.onEdit(scoped.edit, isTyping)),
		)
	return Combobox(h, {
		key: `${id}-${options.resetKey}`,
		// Selected is what the input shows: closing puts it back, typed or picked.
		props: { id, mode: "single", items: names, selected: value === "" ? [] : [value] },
		onEmit: (event) =>
			event._tag === "ChangedInput"
				? edit(event.value, true)
				: event._tag === "ChangedValue"
					? edit(event.value, false)
					: undefined,
		view: (combobox) => {
			const { field, rest } = ComboboxView(h, combobox, {
				items: names,
				placeholder: inputs.placeholder,
				ariaLabel: inputs.ariaLabel,
				emptyText: inputs.empty,
				size: "sm",
				showTrigger: names.length > 0,
				className: cn("min-w-0 flex-1", inputs.isMono && typographyClass({ size: "xs", mono: true })),
				renderItem: (name) => {
					const count = counts.get(name)
					return [
						HStack(h, { gap: "2", shrink: true, as: "span" }).children(
							Typography(h, {
								truncate: true,
								size: inputs.isMono ? "xs" : undefined,
								mono: inputs.isMono,
								className: "min-w-0 flex-1",
							}).children(name),
							count !== null &&
								count !== undefined &&
								Typography(h, {
									size: "3xs",
									tone: "muted",
									numeric: true,
									className: "shrink-0",
								}).children(formatNumber(count)),
						),
					]
				},
			})
			return h.div.class("contents").children(field, rest)
		},
	})
}

const TextField = <M>(
	h: Html.H<M>,
	id: string,
	value: string,
	inputs: Readonly<{ placeholder: string; ariaLabel: string; className: string }>,
	onInput: (value: string) => M,
) =>
	Input(h, { id, size: "sm", className: inputs.className })
		.attrs({ placeholder: inputs.placeholder, "aria-label": inputs.ariaLabel })
		.value(value)
		.on("input", ({ value: typed }) => onInput(typed))

/** The step's value inputs: an event name, a page path and host, or a session dimension and value. */
const ValueInputs = <M>(h: Html.H<M>, options: StepBuilderOptions<M>, step: StepDraft, index: number) => {
	const { scope } = options
	const label = `Step ${Num.increment(index)}`
	const text = (field: "host" | "value") => (value: string) =>
		options.onEdit(StepEdit.ChangedText({ index, field, value }), false)
	switch (step.kind) {
		case "event":
			return [
				SuggestingInput(
					h,
					options,
					stepControlId(scope, index, "eventName"),
					step.eventName,
					options.eventNames,
					{
						placeholder: "Event name, e.g. signup_completed",
						ariaLabel: `${label} event name`,
						empty: "No events recorded in this window. Type a name.",
						isMono: false,
					},
				),
			]
		case "page":
			return [
				SuggestingInput(
					h,
					options,
					stepControlId(scope, index, "pagePath"),
					step.pagePath,
					options.pagePaths,
					{
						placeholder: "Page path, e.g. /pricing",
						ariaLabel: `${label} page path`,
						empty: "No page paths in this window. Type a path.",
						isMono: true,
					},
				),
				TextField(
					h,
					stepControlId(scope, index, "host"),
					step.host ?? "",
					{
						placeholder: "host (optional)",
						ariaLabel: `${label} page host`,
						className: "w-40 min-w-0 shrink-0 font-mono text-xs",
					},
					text("host"),
				),
			]
		case "session":
			return [
				StepSelect(
					h,
					options,
					stepControlId(scope, index, "dimension"),
					step.dimension,
					Arr.map(FUNNEL_SESSION_DIMENSIONS, (dimension) => ({
						value: dimension,
						label: FUNNEL_SESSION_DIMENSION_LABEL[dimension],
					})),
					{ className: "w-32 min-w-0 shrink-0", ariaLabel: "Session dimension" },
				),
				TextField(
					h,
					stepControlId(scope, index, "value"),
					step.value,
					{
						placeholder: SESSION_PLACEHOLDER[step.dimension],
						ariaLabel: `${label} session value`,
						className: "min-w-0 flex-1 font-mono text-xs",
					},
					text("value"),
				),
			]
	}
}

const RowActions = <M>(h: Html.H<M>, options: StepBuilderOptions<M>, index: number, total: number) =>
	HStack(h, { className: "shrink-0" }).children(
		IconButton(h, { label: "Move step up", size: "icon-xs", isDisabled: index === 0 }, [
			Icon(h, "ArrowUpIcon"),
		]).on("click", options.onEdit(StepEdit.Moved({ index, delta: -1 }), false)),
		IconButton(
			h,
			{ label: "Move step down", size: "icon-xs", isDisabled: index === Num.decrement(total) },
			[Icon(h, "ArrowDownIcon")],
		).on("click", options.onEdit(StepEdit.Moved({ index, delta: 1 }), false)),
		IconButton(h, { label: "Remove step", size: "icon-xs" }, [Icon(h, "XmarkIcon")]).on(
			"click",
			options.onEdit(StepEdit.Removed({ index }), false),
		),
	)

const StepRow = <M>(h: Html.H<M>, options: StepBuilderOptions<M>, step: StepDraft, index: number) => {
	const isSingle = options.maxSteps <= 1
	const total = isSingle ? 1 : options.steps.length
	const kinds =
		index === 0 && !isSingle ? (["event", "page", "session"] as const) : (["event", "page"] as const)
	return Panel(h, { className: "gap-1 overflow-visible px-1.5 py-1" }).children(
		HStack(h, { gap: "1.5" }).children(
			!isSingle &&
				h.span
					.attrs({
						class: "grid shrink-0 place-items-center rounded-sm bg-muted text-3xs tabular-nums text-muted-foreground size-5",
						"aria-label": `Step ${Num.increment(index)}`,
					})
					.children(String(Num.increment(index))),
			StepSelect(
				h,
				options,
				stepControlId(options.scope, index, "kind"),
				step.kind,
				Arr.map(kinds, (kind) => ({ value: kind, label: KIND_LABEL[kind] })),
				{ className: "w-24 min-w-0 shrink-0", ariaLabel: "Step type" },
			),
			HStack(h, { gap: "1.5", align: "center", shrink: true, grow: true }).children(
				ValueInputs(h, options, step, index),
			),
			!isSingle && RowActions(h, options, index, total),
		),
		options.eventStepExtra !== undefined && step.kind === "event" && options.eventStepExtra(step, index),
	)
}

export type StepFilterLineOptions<M> = Readonly<{
	id: string
	index: number
	value: string
	/** Why the clause does not parse, shown under it. */
	error: string | undefined
	onInput: (value: string) => M
	onEnter: M
	/** Completes `=` and the conjunctions as the clause is typed (the keys are the customer's own). */
	completes?: boolean
}>

const FILTER_INPUT = {
	placeholder: 'plan = "pro" AND source = "cli"',
	rows: 1,
	className: "min-w-0 flex-1",
	textareaClassName: "min-h-[28px] text-base sm:text-xs",
	// One line: the control's own minimum is two rows.
	controlClassName: "min-h-0 resize-none max-sm:min-h-0",
} as const

const filterInput = <M>(h: Html.H<M>, options: StepFilterLineOptions<M>) => {
	const ariaLabel = `Step ${Num.increment(options.index)} attribute filter`
	const isInvalid = options.error !== undefined
	return options.completes === true
		? WhereFieldWithoutLookups(h, {
				key: options.id,
				props: {
					...FILTER_INPUT,
					id: options.id,
					value: options.value,
					ariaLabel,
					isInvalid,
					dataSource: "traces",
					scope: "product_event_attributes",
					values: {},
					lookups: { attr: null, resource: null },
				},
				onEmit: (event) =>
					event._tag === "RequestedExpression"
						? options.onInput(event.expression)
						: options.onEnter,
			})
		: WhereEditor(h, {
				...FILTER_INPUT,
				id: options.id,
				value: options.value,
				ariaLabel,
				isInvalid,
				onInput: options.onInput,
				onEnter: options.onEnter,
			})
}

/** An event step's property filter under its row (`plan = "pro"`), for `eventStepExtra`. */
export const StepFilterLine = <M>(h: Html.H<M>, options: StepFilterLineOptions<M>) =>
	VStack(h, { gap: "0.5", className: "pl-6" }).children(
		HStack(h, { gap: "1.5" }).children(
			Eyebrow(h, { className: "shrink-0" }, ["Where"]),
			filterInput(h, options),
		),
		options.error !== undefined &&
			Typography(h, { size: "2xs", tone: "error", as: "p" }).children(options.error),
	)

/** One row per step, then Add step (a single anchor has neither numbers nor Add). */
export const StepBuilder = <M>(h: Html.H<M>, options: StepBuilderOptions<M>) => {
	const isSingle = options.maxSteps <= 1
	const isFull = options.steps.length >= options.maxSteps
	return VStack(h, { gap: "1.5" }).children(
		Arr.map(options.steps, (step, index) => StepRow(h, options, step, index)),
		!isSingle &&
			Button(h, { variant: "outline", size: "sm", isDisabled: isFull, className: "w-fit" }, [
				Icon(h, "PlusIcon"),
				"Add step",
				isFull && Typography(h, { tone: "muted" }).children(`(max ${options.maxSteps})`),
			]).on("click", options.onEdit(StepEdit.Added(), false)),
	)
}
