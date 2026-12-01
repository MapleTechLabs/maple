// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Label } from "@maple/views/kit/Label"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { hstackClass } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"
import { ALL, type FacetOption, facetValue } from "../../page/kit/tools/toolbar"
import { ListToolbar } from "./ListToolbar"

// The tool filter toolbar and its facet selects (Effect UI), as `page/kit/tools/toolbar`.

export { ALL, type FacetOption, facetValue } from "../../page/kit/tools/toolbar"

export type FacetSelectOptions<M> = Readonly<{
	/** The select's element ids' stem. */
	id: string
	label: string
	value: string | undefined
	options: ReadonlyArray<FacetOption>
	/** The URL value picked: `undefined` for All. */
	onPick: (value: string | undefined) => M
	/** A glyph before each option's name, in the list and on the trigger. */
	optionIcon?: ((name: string) => View.Content<M>) | undefined
}>

/** The label small beside the value; a set value is drawn in the primary tint. */
export const FacetSelect = <M>(h: Html.H<M>, options: FacetSelectOptions<M>) => {
	const isSet = options.value !== undefined
	const optionIcon = options.optionIcon
	const withIcon = (name: string, text: string): View.Children<M, never> =>
		optionIcon === undefined || name === ALL
			? [text]
			: [
					HStack(h, { gap: "2", align: "center", as: "span", inline: true }).children(
						optionIcon(name),
						text,
					),
				]
	const entries: ReadonlyArray<SelectEntry> = [
		{ _tag: "Item", item: { value: ALL, label: "All" } },
		...Arr.map(options.options, (option): SelectEntry => ({
			_tag: "Item",
			item: { value: option.name, label: option.name },
		})),
	]
	return Select(h, {
		// Two facets sit side by side: each is keyed by its id.
		key: options.id,
		props: { id: options.id, value: options.value ?? ALL, entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(facetValue(value)) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries,
					ariaLabel: options.label,
					size: "sm",
					isDisabled: options.options.length === 0,
					renderItem: (option) => withIcon(option.value, option.label),
					className: cn(
						"gap-2 font-mono text-xs",
						isSet
							? "border-primary-a4 bg-primary-a2 text-primary [&_svg]:text-primary"
							: "bg-card text-foreground",
					),
					renderValue: () => [
						h.span
							.class(cn("text-2xs", isSet ? "text-primary" : "text-muted-foreground"))
							.children(options.label),
						" ",
						...(options.value === undefined ? ["All"] : withIcon(options.value, options.value)),
					],
				}),
			),
	})
}

export type ToolToolbarOptions<M> = Readonly<{
	/** The name search: what is typed, and its messages. Searches tools unless `placeholder` says. */
	nameSearch?:
		| Readonly<{
				value: string
				inputId: string
				placeholder?: string | undefined
				onInput: (value: string) => M
				onClear: M
		  }>
		| undefined
	selects: ReadonlyArray<View.Content<M>>
	isFailingOnly: boolean
	onToggleFailingOnly: M
	isWaiting: boolean
}>

/**
 * The tool filter toolbar on `ListToolbar`, edge to edge above the page's flush body: the search
 * pinned left and the filters right, or the filters alone on the left.
 */
export const ToolToolbar = <M>(h: Html.H<M>, options: ToolToolbarOptions<M>) => {
	const filters = h.div
		.attrs({
			"aria-busy": options.isWaiting ? "true" : undefined,
			class: cn(hstackClass({ gap: "2", wrap: true }), refreshingClass(options.isWaiting)),
		})
		.children(
			options.selects,
			// The same switch as "With errors" on the sessions list, so it reads as a filter.
			Label(h, { className: "cursor-pointer text-xs sm:text-xs" }).children(
				SwitchControl(h, {
					id: "agent-tools-failing-switch",
					inputId: "agent-tools-failing-input",
					isChecked: options.isFailingOnly,
					ariaLabel: "Failing only",
					className:
						"[--thumb-size:--spacing(3.5)] data-checked:bg-severity-error sm:[--thumb-size:--spacing(3.5)]",
					onToggle: options.onToggleFailingOnly,
				}),
				"Failing only",
			),
		)
	const search = options.nameSearch
	return ListToolbar(h, {
		className: "border-b border-border px-6 py-3",
		leading:
			search === undefined
				? filters
				: SearchInput(h, {
						id: search.inputId,
						size: "sm",
						className: "w-full max-w-sm font-mono",
						placeholder: search.placeholder ?? "Tool name…",
						value: search.value,
						onInput: search.onInput,
						onClear: search.onClear,
					}),
		trailing: search === undefined ? [] : [filters],
	})
}
