import { cn } from "@maple/ui/lib/utils"
import * as A from "./autocomplete.styles"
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
import { Array, Effect, Queue, Stream, String as Str } from "effect"
import { Mount } from "foldkit"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { autocompleteField } from "./autocomplete"
import { kbd } from "./display"
import { kbdGroupStyles } from "./kbd.styles"
import { trackCommandMotion } from "./command-motion"
import { filterItems, itemId, listId, Message, type Model } from "./combobox"
import { hiddenInput } from "./combobox-view"
import { applyScrollOverflow, scrollArea, trackScrollbar } from "./scroll-area"

/**
 * `@maple/ui/command`: the command palette's body, an inline Autocomplete (always open, first
 * match highlighted) on the Combobox Model, inside a `command-dialog` Dialog. Rendered from the
 * parent's frame with `toMessage`, because its parts sit directly in the dialog popup.
 */
export type CommandItem = Readonly<{
	title: string
	shortcut?: string
	/** The item's value (default: its title), what a pick reports. */
	value?: string
	/** The item is an `<a>` to this href. */
	href?: string
	/** A glyph before the title (an icon, a service dot). */
	leading?: Html
	/** Replaces the one-line title (a title over a description). */
	body?: ReadonlyArray<Html>
	/** After the title, e.g. a badge pushed to the end. */
	trailing?: Html
}>
/** No `label`: the items sit straight in the list (`CommandItem`s outside any `CommandGroup`). */
export type CommandGroup = Readonly<{
	label?: string
	/** Before the label text, e.g. the group's icon. */
	labelLeading?: Html
	labelClassName?: string
	items: ReadonlyArray<CommandItem>
}>

const valueOf = (item: CommandItem): string => item.value ?? item.title

/** The groups' values in list order: what the input filters and the highlight indexes. */
const commandTitles = (groups: ReadonlyArray<CommandGroup>): ReadonlyArray<string> =>
	Array.flatMap(groups, (group) => Array.map(group.items, valueOf))

/** `CommandInput`: the large borderless autocomplete input, focused when the dialog opens. */
export const commandInput = <M>(
	h: HtmlBuilder<M>,
	model: Model,
	options: Readonly<{
		placeholder: string
		/** The input's accessible name ("Search commands and pages"); the placeholder without it. */
		ariaLabel?: string | undefined
		groups: ReadonlyArray<CommandGroup>
		hasDismissButton?: boolean | undefined
		/** `filter={null}`: the groups are already what the query matched. */
		isUnfiltered?: boolean | undefined
	}>,
	toMessage: (message: Message) => M,
): Html =>
	h.div(
		[h.Class(commandInputWrapperStyles)],
		[
			autocompleteField(
				h,
				model,
				{
					items: commandTitles(options.groups),
					ariaLabel: options.ariaLabel ?? Str.replace(/…$/, "")(options.placeholder),
					placeholder: options.placeholder,
					size: "lg",
					className: commandInputStyles,
					isInline: true,
					isListEmpty: true,
					hasDismissButton: options.hasDismissButton,
					isUnfiltered: options.isUnfiltered,
				},
				toMessage,
			),
		],
	)

export const commandItem = <M>(
	h: HtmlBuilder<M>,
	model: Model,
	item: CommandItem,
	index: number,
	toMessage: (message: Message) => M,
	options: ListOptions<M>,
): Html => {
	// Keyed like cmdk's items, so a re-ranked row keeps its node (a pending click stays on it).
	const attributes = [
		h.Key(valueOf(item)),
		h.Class(cn(A.autocompleteItemStyles, commandItemStyles, options.itemClassName)),
		...(model.highlighted === index ? [h.DataAttribute("highlighted", "")] : []),
		h.DataAttribute("slot", "command-item"),
		...(item.href === undefined ? [] : [h.Href(item.href)]),
		h.Id(itemId(model.id, index)),
		h.Role("option"),
		h.OnMouseMove(toMessage(Message.HighlightedItem({ index }))),
		h.OnClick(
			options.onClickItem === undefined
				? toMessage(Message.ClickedItem({ value: valueOf(item) }))
				: options.onClickItem(valueOf(item)),
		),
	]
	const children = [
		...(item.leading === undefined ? [] : [item.leading]),
		...(item.body ?? [h.span([h.Class("truncate text-sm")], [item.title])]),
		...(item.trailing === undefined ? [] : [item.trailing]),
		...(item.shortcut === undefined
			? []
			: [
					// "G O" is a sequence: one key per stroke.
					h.span(
						[
							h.Class(cn(kbdGroupStyles, commandShortcutStyles)),
							h.DataAttribute("slot", "command-shortcut"),
						],
						Array.map(Str.split(item.shortcut, " "), (key) => kbd(h, undefined, [key])),
					),
				]),
	]
	return item.href === undefined ? h.div(attributes, children) : h.a(attributes, children)
}

export type ListOptions<M> = Readonly<{
	/** `filter={null}`: the groups are already what the query matched. */
	isUnfiltered?: boolean
	/** Replaces the pick an item click reports (a link item navigates on its own). */
	onClickItem?: (value: string) => M
	/** Classes on every item. */
	itemClassName?: string
	/** Classes on the list. */
	listClassName?: string
	/** Shown in the list when no group has items. */
	empty?: Html | undefined
	/** On the ScrollArea viewport, e.g. a Mount that measures its overflow. */
	viewportAttributes?: ReadonlyArray<Attribute<M>>
	/** The scrollbar, sized and shown by that Mount (`trackScrollbar`). */
	hasMeasuredScrollbar?: boolean
}>

const MeasureMessage = /* @__PURE__ */ defineMessageUnion({ CompletedMeasureCommandList: {} })

/**
 * On the list's ScrollArea viewport (`viewportAttributes`): its overflow (fades, gutter,
 * scrollbar) kept current on scroll and resize, and option presses keep focus in the input.
 * Map its one message with `Mount.mapMessage`.
 */
export const MeasureCommandList = /* @__PURE__ */ Mount.defineStream("MeasureCommandList", {
	messages: [MeasureMessage.CompletedMeasureCommandList],
	execute: ({ element }) =>
		Stream.callback<typeof MeasureMessage.CompletedMeasureCommandList.Type>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					if (!(element instanceof HTMLElement)) return undefined
					// While the list eases to a new height its overflow is in flux; measure once it lands.
					let resizing = false
					const measure = () => {
						if (!resizing) applyScrollOverflow(element)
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
						resizing = value
						measure()
					})
					Queue.offerUnsafe(queue, MeasureMessage.CompletedMeasureCommandList())
					return { observer, measure, keepFocus, untrack, untrackMotion }
				}),
				(handles) =>
					Effect.sync(() => {
						if (handles === undefined) return
						handles.observer.disconnect()
						element.removeEventListener("scroll", handles.measure)
						element.removeEventListener("mousedown", handles.keepFocus)
						handles.untrack()
						handles.untrackMotion()
					}),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
})

/** `CommandList` in its ScrollArea: the groups whose items match the input, numbered in order. */
export const commandList = <M>(
	h: HtmlBuilder<M>,
	model: Model,
	groups: ReadonlyArray<CommandGroup>,
	toMessage: (message: Message) => M,
	options: ListOptions<M> = {},
): Html => {
	const matches = new Set(
		options.isUnfiltered === true
			? commandTitles(groups)
			: filterItems(commandTitles(groups), model.inputValue),
	)
	const visible = Array.filter(
		Array.map(groups, (group) => ({
			...group,
			items: Array.filter(group.items, (item) => matches.has(valueOf(item))),
		})),
		(group) => group.items.length > 0,
	)
	const rendered = Array.mapAccum(visible, 0, (start, group, groupIndex): [number, ReadonlyArray<Html>] => {
		const labelId = `${model.id}-group-${groupIndex}`
		const items = Array.map(group.items, (item, offset) =>
			commandItem(h, model, item, start + offset, toMessage, options),
		)
		if (group.label === undefined) return [start + group.items.length, items]
		return [
			start + group.items.length,
			[
				h.div(
					[
						h.Key(group.label),
						h.AriaLabelledBy(labelId),
						h.Class(cn(A.autocompleteGroupStyles)),
						h.DataAttribute("slot", "command-group"),
						h.Role("group"),
					],
					[
						h.div(
							[
								h.AriaHidden(true),
								h.Class(cn(A.autocompleteGroupLabelStyles, group.labelClassName)),
								h.DataAttribute("slot", "command-group-label"),
								h.Id(labelId),
							],
							group.labelLeading === undefined
								? [group.label]
								: [group.labelLeading, group.label],
						),
						...items,
					],
				),
			],
		]
	})[1].flat()
	const body = rendered.length === 0 && options.empty !== undefined ? [options.empty] : rendered
	const scroll = {
		idPrefix: `${model.id}-scroll`,
		scrollFade: true,
		scrollbarGutter: true,
		viewportAttributes: options.viewportAttributes,
		hasMeasuredScrollbar: options.hasMeasuredScrollbar === true,
	}
	return scrollArea(h, scroll, [
		h.div(
			[
				...(model.highlighted === null
					? []
					: [h.AriaActiveDescendant(itemId(model.id, model.highlighted))]),
				h.Class(cn(A.autocompleteListStyles, commandListStyles, options.listClassName)),
				h.DataAttribute("empty", ""),
				h.DataAttribute("slot", "command-list"),
				h.Id(listId(model.id)),
				h.Role("listbox"),
				h.Tabindex(-1),
			],
			body,
		),
	])
}

/** `CommandGroup` and its label, around option rows the caller draws (`commandOption`). */
export const commandGroup = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ labelId: string; label: string }>,
	children: ReadonlyArray<Html>,
): Html =>
	h.div(
		[
			h.AriaLabelledBy(options.labelId),
			h.Class(cn(A.autocompleteGroupStyles)),
			h.DataAttribute("slot", "command-group"),
			h.Role("group"),
		],
		[
			h.div(
				[
					h.AriaHidden(true),
					h.Class(cn(A.autocompleteGroupLabelStyles)),
					h.DataAttribute("slot", "command-group-label"),
					h.Id(options.labelId),
				],
				[options.label],
			),
			...children,
		],
	)

/** `CommandFooter`. Positioned so the popup's tinted `::before` layer paints under its hints, not over them. */
export const commandFooter = <M>(
	h: HtmlBuilder<M>,
	children: ReadonlyArray<Html>,
	className?: string,
): Html =>
	h.div(
		[h.Class(cn("relative", commandFooterStyles, className)), h.DataAttribute("slot", "command-footer")],
		children,
	)

/** `CommandHint`: a footer hint, its keys as keycaps then what they do (`↑ ↓` navigate). */
const commandHint = <M>(h: HtmlBuilder<M>, keys: ReadonlyArray<string>, label: string): Html =>
	h.span(
		[h.Class(commandHintStyles), h.DataAttribute("slot", "command-hint")],
		[
			h.span(
				[h.Class(kbdGroupStyles)],
				Array.map(keys, (key) => kbd(h, undefined, [key])),
			),
			label,
		],
	)

/** The palette footer's hints: navigate and open on the left, close on the right. */
export const commandHints = <M>(h: HtmlBuilder<M>): ReadonlyArray<Html> => [
	h.span(
		[h.Class(commandHintGroupStyles)],
		[commandHint(h, ["↑", "↓"], "navigate"), commandHint(h, ["↵"], "open")],
	),
	commandHint(h, ["Esc"], "close"),
]

/** The autocomplete's hidden input, last in the popup. */
export const commandHiddenInput = hiddenInput

type Part<M> = Readonly<{ className?: string; attributes?: ReadonlyArray<Attribute<M>> }>

/** A bare `role="option"` command row for a hand-rolled list (a quick-pick popover); the caller
 *  owns its ids, highlight and events. */
export const commandOption = <M>(h: HtmlBuilder<M>, options: Part<M>, children: ReadonlyArray<Html>): Html =>
	h.div(
		[
			h.Class(cn(A.autocompleteItemStyles, cn(commandItemStyles, options.className))),
			h.DataAttribute("slot", "command-item"),
			h.Role("option"),
			...(options.attributes ?? []),
		],
		children,
	)

/** A bare `role="listbox"` command list for a hand-rolled list. */
export const commandListbox = <M>(h: HtmlBuilder<M>, options: Part<M>, children: ReadonlyArray<Html>): Html =>
	h.div(
		[
			h.Class(cn(A.autocompleteListStyles, cn(commandListStyles, options.className))),
			h.DataAttribute("slot", "command-list"),
			h.Role("listbox"),
			h.Tabindex(-1),
			...(options.attributes ?? []),
		],
		children,
	)

/** `CommandEmpty`: a live status line, filled only while nothing matches. */
export const commandEmpty = <M>(
	h: HtmlBuilder<M>,
	options: Part<M>,
	children: ReadonlyArray<Html | string>,
): Html =>
	h.div(
		[
			h.AriaAtomic(true),
			h.AriaLive("polite"),
			h.Class(cn(A.autocompleteEmptyStyles, cn(commandEmptyStyles, options.className))),
			h.DataAttribute("slot", "command-empty"),
			h.Role("status"),
			...(options.attributes ?? []),
		],
		children,
	)
