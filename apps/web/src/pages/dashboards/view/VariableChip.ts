/**
 * One custom or query variable in the toolbar: a chip showing its value that opens a searchable
 * list. A query variable reads its own options and reports them, so the page plans tiles with them.
 */
import { DashboardVariableSchema } from "@maple/widgets/dashboard"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ALL_VALUE } from "@maple/query-client"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { Button } from "@maple/views/kit/Button"
import { Combobox, ComboboxEvents } from "@maple/views/kit/Combobox"
import { ComboboxChipsInput, ComboboxHiddenInput, ComboboxListPopup } from "@maple/views/kit/ComboboxView"
import { Separator } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { isPopupMounted, isPopupOpen } from "@maple/views/kit/presence"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { WidgetFailure } from "../model/kit/widget-data"
import { ReadVariableOptions } from "../../../queries/dashboard-view"

const Window = Schema.Struct({ startTime: Schema.String, endTime: Schema.String })

export const OptionsStateSchema = Schema.Struct({
	options: Schema.Array(Schema.String),
	loading: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
})

export const VariableChipProps = Schema.Struct({
	variable: DashboardVariableSchema,
	/** The options request a query variable reads (`optionsSourceOf`); `null` for inline lists. */
	request: Schema.NullOr(Schema.Struct({ key: Schema.String, window: Window })),
	/** The value in effect: `null` while none can be resolved yet. */
	value: Schema.NullOr(Schema.Struct({ value: Schema.String, isAll: Schema.Boolean })),
	options: OptionsStateSchema,
})
export type VariableChipProps = typeof VariableChipProps.Type

export const VariableChipMessage = UiSchema.TaggedEnum({
	ReadOptions: { result: Schema.Result(Schema.Array(Schema.String), WidgetFailure) },
	PickedValue: { value: Schema.String },
})

export const VariableChipEvents = UiSchema.TaggedEnum({
	/** A query variable's options for its current request answered. */
	ReadOptions: { result: Schema.Result(Schema.Array(Schema.String), WidgetFailure) },
	PickedValue: { value: Schema.String },
})
export type VariableChipEvents = typeof VariableChipEvents.Type

const VariableChipDef = Html.component({
	name: "DashboardVariableChip",
	props: VariableChipProps,
	model: Schema.Struct({}),
	message: VariableChipMessage,
	events: VariableChipEvents,
	queries: {
		options: {
			query: ReadVariableOptions,
			args: ({ props }: { readonly props: VariableChipProps }) =>
				props.request === null
					? undefined
					: { key: props.request.key, variable: props.variable, window: props.request.window },
			onChange: (result) =>
				AsyncResult.matchWithError(result, {
					onInitial: () => undefined,
					onSuccess: ({ value }) =>
						VariableChipMessage.ReadOptions({ result: Result.succeed(value) }),
					onError: (failure) => VariableChipMessage.ReadOptions({ result: Result.fail(failure) }),
					onDefect: () => undefined,
				}),
		},
	},
})

export const variableComboIdOf = (name: string): string => `dashboard-variable-${name}`

const chipLabel = (variable: VariableChipProps["variable"]): string => variable.label ?? variable.name

const displayValue = (props: VariableChipProps): string =>
	props.value === null
		? props.options.loading
			? "…"
			: props.options.error === null
				? EMPTY_VALUE
				: "Unavailable"
		: props.value.isAll
			? "All"
			: props.value.value === ""
				? EMPTY_VALUE
				: props.value.value

/** The list's items: All first, and a pinned value kept selectable when it is not listed yet. */
const itemsOf = (props: VariableChipProps) => {
	const value = props.value?.isAll === true ? ALL_VALUE : (props.value?.value ?? "")
	const all = props.variable.includeAll === true ? [ALL_VALUE] : []
	const pinned =
		value !== "" && value !== ALL_VALUE && !props.options.options.includes(value) ? [value] : []
	return [...all, ...pinned, ...props.options.options]
}

export const VariableChip = VariableChipDef.make({
	init: ($) => $.set({}),
	update: {
		ReadOptions: ($, args) => $.emit(VariableChipEvents.ReadOptions(args)),
		PickedValue: ($, { value }) => $.emit(VariableChipEvents.PickedValue({ value })),
	},
	view: (h) => {
		const props = h.props
		const id = variableComboIdOf(props.variable.name)
		const label = chipLabel(props.variable)
		const items = itemsOf(props)
		const selected = props.value === null ? [] : [props.value.isAll ? ALL_VALUE : props.value.value]
		return Combobox(h, {
			key: id,
			props: { id, mode: "single", items, selected },
			onEmit: (event) =>
				ComboboxEvents.match(event, {
					ChangedValue: ({ value }) =>
						value === "" ? undefined : VariableChipMessage.PickedValue({ value }),
					ChangedSelection: () => undefined,
					ChangedInput: () => undefined,
				}),
			view: (combobox) => {
				const triggerId = `${id}-trigger`
				const isOpen = isPopupOpen(combobox.phase)
				const isFiltered = props.value !== null && !props.value.isAll && props.value.value !== ""
				return h.span.class("contents").children(
					HStack(h, { align: "stretch", inline: true, as: "span" })
						.attr("data-variable-anchor", id)
						.children(
							combobox
								.pickerTrigger(
									Button(
										h,
										{
											variant: "outline",
											size: "sm",
											mono: true,
											isAccented: isFiltered,
											className: "max-w-64 gap-1.5",
											isDisabled: props.value === null && props.options.loading,
											slot: "combobox-trigger",
										},
										[
											Typography(h, { tone: "muted", className: "shrink-0" }).children(
												label,
											),
											Separator(h, "vertical", "h-3.5 shrink-0"),
											Typography(h, {
												truncate: true,
												tone:
													props.value === null
														? props.options.error === null
															? "muted"
															: "error"
														: props.value.isAll
															? "soft"
															: "foreground",
											}).children(displayValue(props)),
											Icon(h, "ChevronDownIcon", {
												size: 12,
												className: "shrink-0 text-muted-foreground",
											}),
										],
									),
								)
								.attrs({
									"aria-label": `${label} variable`,
									tabindex: "0",
									title: props.options.error ?? undefined,
									"data-pressed": isOpen ? "" : undefined,
								}),
						),
					ComboboxHiddenInput(h, combobox),
					isPopupMounted(combobox.phase) &&
						ComboboxListPopup(h, combobox, {
							slot: "combobox",
							items,
							emptyText: props.options.loading
								? "Loading values…"
								: ((items.length === 0 ? props.options.error : null) ?? "No values match"),
							anchorSelector: `[data-variable-anchor="${id}"]`,
							className: "min-w-52",
							listClassName: "max-h-72 overflow-y-auto p-1 scroll-py-1",
							itemClassName: (value) =>
								value === ALL_VALUE ? "text-xs" : typographyClass({ size: "xs", mono: true }),
							renderItem: (value) =>
								value === ALL_VALUE
									? [
											"All",
											h.span
												.class("ml-auto pl-4 text-3xs text-muted-foreground")
												.children("no filter"),
										]
									: [value],
							trigger: {
								returnFocusId: triggerId,
								sideOffset: 6,
								header: h.div.class("border-b border-border px-1.5 py-1.5").children(
									combobox.input(
										ComboboxChipsInput(h, { size: "sm", className: "w-full font-mono" }),
										{
											slot: "combobox-chips-input",
											placeholder: `Search ${label}…`,
										},
									),
									// The value in use is listed even when the read failed, so the list is not empty then.
									h.div.attrs({ role: "status" }).children(
										props.options.error !== null &&
											items.length > 0 &&
											Typography(h, {
												size: "xs",
												tone: "error",
												as: "p",
												className: "px-1.5 pt-1.5",
											}).children(props.options.error),
									),
								),
							},
						}),
				)
			},
		})
	},
})
