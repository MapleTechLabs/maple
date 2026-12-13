// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Effect, Stream, String as Str } from "effect"
import * as A from "./autocomplete.styles"
import { filterItems, itemId, listId } from "./combobox.helpers"
import { trackCommandMotion } from "./command-motion"
import {
	commandEmptyStyles,
	commandFooterStyles,
	commandHintGroupStyles,
	commandHintStyles,
	commandInputStyles,
	commandInputWrapperStyles,
	commandItemStyles,
	commandListStyles,
	commandShortcutStyles,
} from "./command.styles"
import { kbdGroupStyles } from "./kbd.styles"
import { applyScrollOverflow, trackScrollbar } from "./scroll-area.helpers"
import { AutocompleteField } from "./Autocomplete"
import type { ComboboxViewParts } from "./Combobox"
import { ComboboxHiddenInput } from "./ComboboxView"
import { Kbd } from "./Display"
import type { Content } from "./MenuView"
import { ScrollArea } from "./ScrollArea"

// `@maple/ui/command`'s parts (Effect UI), drawn as `../ui/command` draws them: the palette's input,
// list, rows, groups, footer hints, hidden input and bare listbox parts. The motion (`../ui/command-motion`) is plain DOM and
// runs as is from `MeasureCommandList`.

/** A row of the palette: what `CommandList` numbers and the input filters. */
export type CommandItemData<M> = Readonly<{
	title: string
	shortcut?: string | undefined
	/** The item's value (default: its title), what a pick reports. */
	value?: string | undefined
	/** A glyph before the title (an icon, a service dot). */
	leading?: Content<M> | undefined
	/** Replaces the one-line title (a title over a description). */
	body?: ReadonlyArray<Content<M>> | undefined
	/** After the title, e.g. a badge pushed to the end. */
	trailing?: Content<M> | undefined
}>

export const commandValueOf = <M>(item: CommandItemData<M>): string => item.value ?? item.title

export type CommandItemOptions<M> = Readonly<{
	/** The palette's combobox id: the row's id is its option id at `index`. */
	listboxId: string
	index: number
	isHighlighted: boolean
	item: CommandItemData<M>
	/** Classes on every item. */
	className?: string | undefined
}>

const itemAttributes = <M>(options: CommandItemOptions<M>) => ({
	class: cn(A.autocompleteItemStyles, commandItemStyles, options.className),
	"data-highlighted": options.isHighlighted ? "" : undefined,
	"data-slot": "command-item",
	id: itemId(options.listboxId, options.index),
	role: "option" as const,
})

const itemChildren = <M>(h: Html.H<M>, item: CommandItemData<M>): ReadonlyArray<Content<M>> => [
	item.leading,
	...(item.body ?? [h.span.class("truncate text-sm").children(item.title)]),
	item.trailing,
	item.shortcut !== undefined &&
		// "G O" is a sequence: one key per stroke.
		h.span
			.attrs({ class: cn(kbdGroupStyles, commandShortcutStyles), "data-slot": "command-shortcut" })
			.children(Arr.map(Str.split(item.shortcut, " "), (key) => Kbd(h).children(key))),
]

/**
 * A command row. Keyed like cmdk's items, so a re-ranked row keeps its node (a pending click stays
 * on it). Chain `.on("pointermove", highlight)` and `.on("click", pick)`.
 */
export const CommandItem = <M>(h: Html.H<M>, options: CommandItemOptions<M>) =>
	h.div
		.key(commandValueOf(options.item))
		.attrs(itemAttributes(options))
		.children(itemChildren(h, options.item))

/** A command row that is an `<a>` to `href`. */
export const CommandLinkItem = <M>(
	h: Html.H<M>,
	options: CommandItemOptions<M> & Readonly<{ href: string }>,
) =>
	h.a
		.key(commandValueOf(options.item))
		.attrs({ ...itemAttributes(options), href: options.href })
		.children(itemChildren(h, options.item))

/** A palette row; with `href` it is an `<a>` to it. */
export type CommandEntry<M> = CommandItemData<M> & Readonly<{ href?: string | undefined }>

/** No `label`: the items sit straight in the list (`CommandItem`s outside any `CommandGroup`). */
export type CommandGroupData<M> = Readonly<{
	label?: string | undefined
	/** Before the label text, e.g. the group's icon. */
	labelLeading?: Content<M> | undefined
	labelClassName?: string | undefined
	items: ReadonlyArray<CommandEntry<M>>
}>

/** The groups' values in list order: the palette Combobox's `items`, which the input filters. */
export const commandValues = <M>(groups: ReadonlyArray<CommandGroupData<M>>): ReadonlyArray<string> =>
	Arr.flatMap(groups, (group) => Arr.map(group.items, commandValueOf))

export type CommandInputOptions = Readonly<{
	placeholder: string
	/** The input's accessible name ("Search commands and pages"); the placeholder without it. */
	ariaLabel?: string | undefined
	hasDismissButton?: boolean | undefined
}>

/**
 * `CommandInput`: the large borderless autocomplete input, focused when the dialog opens. `palette`
 * is an "autocomplete" `Combobox` over `commandValues(groups)`, opened inline (`initialOpen`).
 */
export const CommandInput = <M>(h: Html.H<M>, palette: ComboboxViewParts, options: CommandInputOptions) =>
	h.div.class(commandInputWrapperStyles).children(
		AutocompleteField(h, palette, {
			ariaLabel: options.ariaLabel ?? Str.replace(/…$/, "")(options.placeholder),
			placeholder: options.placeholder,
			size: "lg",
			className: commandInputStyles,
			isInline: true,
			isListEmpty: true,
			hasDismissButton: options.hasDismissButton,
		}),
	)

export type CommandListOptions<M> = Readonly<{
	/** `filter={null}`: the groups are already what the query matched. */
	isUnfiltered?: boolean | undefined
	/** Replaces the pick an item click reports (a link item navigates on its own). */
	onClickItem?: ((value: string) => M) | undefined
	/** Classes on every item. */
	itemClassName?: string | undefined
	/** Classes on the list. */
	listClassName?: string | undefined
	/** Shown in the list when no group has items. */
	empty?: Content<M> | undefined
	/** The scrollbar, sized and shown by `MeasureCommandList` on the returned viewport. */
	hasMeasuredScrollbar?: boolean | undefined
}>

/**
 * `CommandList` in its ScrollArea: the groups whose items match the input, numbered in order. It
 * returns the ScrollArea's viewport, so a caller chains `.onMount(MeasureCommandList())`.
 */
export const CommandList = <M>(
	h: Html.H<M>,
	palette: ComboboxViewParts,
	groups: ReadonlyArray<CommandGroupData<M>>,
	options: CommandListOptions<M> = {},
) => {
	const values = commandValues(groups)
	const matches = new Set(options.isUnfiltered === true ? values : filterItems(values, palette.inputValue))
	const visible = Arr.filter(
		Arr.map(groups, (group) => ({
			...group,
			items: Arr.filter(group.items, (item) => matches.has(commandValueOf(item))),
		})),
		(group) => group.items.length > 0,
	)
	const row = (item: CommandEntry<M>, index: number) => {
		const value = commandValueOf(item)
		const rowOptions = {
			listboxId: palette.id,
			index,
			isHighlighted: palette.highlighted === index,
			item,
			className: options.itemClassName,
		}
		const { onClickItem } = options
		if (item.href !== undefined) {
			const link = palette.option(
				CommandLinkItem(h, { ...rowOptions, href: item.href }),
				value,
				index,
				onClickItem === undefined,
			)
			return onClickItem === undefined ? link : link.on("click", onClickItem(value))
		}
		const plain = palette.option(CommandItem(h, rowOptions), value, index, onClickItem === undefined)
		return onClickItem === undefined ? plain : plain.on("click", onClickItem(value))
	}
	const rendered = Arr.flatten(
		Arr.mapAccum(visible, 0, (start, group, groupIndex): [number, ReadonlyArray<Content<M>>] => {
			const items = Arr.map(group.items, (item, offset) => row(item, Num.sum(start, offset)))
			const next = Num.sum(start, group.items.length)
			if (group.label === undefined) return [next, items]
			const labelId = `${palette.id}-group-${groupIndex}`
			return [
				next,
				[
					h.div
						.key(group.label)
						.attrs({
							"aria-labelledby": labelId,
							class: cn(A.autocompleteGroupStyles),
							"data-slot": "command-group",
							role: "group",
						})
						.children(
							h.div
								.attrs({
									"aria-hidden": "true",
									class: cn(A.autocompleteGroupLabelStyles, group.labelClassName),
									"data-slot": "command-group-label",
									id: labelId,
								})
								.children(group.labelLeading, group.label),
							items,
						),
				],
			]
		})[1],
	)
	const body = rendered.length === 0 && options.empty !== undefined ? [options.empty] : rendered
	return ScrollArea(h, {
		idPrefix: `${palette.id}-scroll`,
		scrollFade: true,
		scrollbarGutter: true,
		hasMeasuredScrollbar: options.hasMeasuredScrollbar === true,
	}).children(
		h.div
			.attrs({
				"aria-activedescendant":
					palette.highlighted === null ? undefined : itemId(palette.id, palette.highlighted),
				class: cn(A.autocompleteListStyles, commandListStyles, options.listClassName),
				"data-empty": "",
				"data-slot": "command-list",
				id: listId(palette.id),
				role: "listbox",
				tabindex: "-1",
			})
			.children(body),
	)
}

/** The autocomplete's hidden input, last in the popup. */
export const CommandHiddenInput = ComboboxHiddenInput

/** `CommandGroup` and its label, around option rows the caller draws. */
export const CommandGroup = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ labelId: string; label: string }>,
	children: C,
) =>
	h.div
		.attrs({
			"aria-labelledby": options.labelId,
			class: cn(A.autocompleteGroupStyles),
			"data-slot": "command-group",
			role: "group",
		})
		.children(
			h.div
				.attrs({
					"aria-hidden": "true",
					class: cn(A.autocompleteGroupLabelStyles),
					"data-slot": "command-group-label",
					id: options.labelId,
				})
				.children(options.label),
			children,
		)

/** `CommandFooter`. Positioned so the popup's tinted `::before` layer paints under its hints, not over them. */
export const CommandFooter = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined }>,
	children: C,
) =>
	h.div
		.attrs({
			class: cn("relative", commandFooterStyles, options.className),
			"data-slot": "command-footer",
		})
		.children(children)

/** `CommandHint`: a footer hint, its keys as keycaps then what they do (`↑ ↓` navigate). */
const CommandHint = <M>(h: Html.H<M>, keys: ReadonlyArray<string>, label: string) =>
	h.span
		.attrs({ class: commandHintStyles, "data-slot": "command-hint" })
		.children(h.span.class(kbdGroupStyles).children(Arr.map(keys, (key) => Kbd(h).children(key))), label)

/** The palette footer's hints: navigate and open on the left, close on the right. */
export const CommandHints = <M>(h: Html.H<M>): ReadonlyArray<Content<M>> => [
	h.span
		.class(commandHintGroupStyles)
		.children(CommandHint(h, ["↑", "↓"], "navigate"), CommandHint(h, ["↵"], "open")),
	CommandHint(h, ["Esc"], "close"),
]

type Part = Readonly<{ className?: string | undefined }>

/** A bare `role="option"` command row for a hand-rolled list; the caller owns its ids, highlight and events. */
export const CommandOption = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Part,
	children: C,
) =>
	h.div
		.attrs({
			class: cn(A.autocompleteItemStyles, cn(commandItemStyles, options.className)),
			"data-slot": "command-item",
			role: "option",
		})
		.children(children)

/** A bare `role="listbox"` command list for a hand-rolled list. */
export const CommandListbox = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Part,
	children: C,
) =>
	h.div
		.attrs({
			class: cn(A.autocompleteListStyles, cn(commandListStyles, options.className)),
			"data-slot": "command-list",
			role: "listbox",
			tabindex: "-1",
		})
		.children(children)

/** `CommandEmpty`: a live status line, filled only while nothing matches. */
export const CommandEmpty = <M, const C extends View.Children<M>>(h: Html.H<M>, options: Part, children: C) =>
	h.div
		.attrs({
			"aria-atomic": "true",
			"aria-live": "polite",
			class: cn(A.autocompleteEmptyStyles, cn(commandEmptyStyles, options.className)),
			"data-slot": "command-empty",
			role: "status",
		})
		.children(children)

/**
 * On the list's ScrollArea viewport: its overflow (fades, gutter, scrollbar) kept current on scroll
 * and resize, the highlight pill and height motion running, and option presses keeping focus in
 * the input. It reports nothing.
 */
export const MeasureCommandList = Mount.makeStream("MeasureCommandList", {}, (element: HTMLElement) =>
	Stream.unwrap(
		Effect.map(
			Effect.acquireRelease(
				Effect.sync(() => {
					// While the list eases to a new height its overflow is in flux; measure once it lands.
					const resizing = { value: false }
					const measure = () => {
						if (!resizing.value) applyScrollOverflow(element)
					}
					// Base UI keeps focus in the input while an option is pressed.
					const keepFocus = (event: Event) => {
						if (
							event.target instanceof Element &&
							event.target.closest('[role="option"]') !== null
						)
							event.preventDefault()
					}
					element.addEventListener("mousedown", keepFocus)
					const observer = new ResizeObserver(measure)
					observer.observe(element)
					if (element.firstElementChild !== null) observer.observe(element.firstElementChild)
					element.addEventListener("scroll", measure, { passive: true })
					measure()
					const untrack = trackScrollbar(element)
					const untrackMotion = trackCommandMotion(element, (value) => {
						resizing.value = value
						measure()
					})
					return { observer, measure, keepFocus, untrack, untrackMotion }
				}),
				(handles) =>
					Effect.sync(() => {
						handles.observer.disconnect()
						element.removeEventListener("scroll", handles.measure)
						element.removeEventListener("mousedown", handles.keepFocus)
						handles.untrack()
						handles.untrackMotion()
					}),
			),
			() => Stream.never,
		),
	),
)
