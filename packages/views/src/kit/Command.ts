// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Effect, Stream, String as Str } from "effect"
import * as A from "../ui/autocomplete.styles"
import { itemId } from "../ui/combobox"
import { trackCommandMotion } from "../ui/command-motion"
import {
	commandEmptyStyles,
	commandFooterStyles,
	commandHintGroupStyles,
	commandHintStyles,
	commandItemStyles,
	commandListStyles,
	commandShortcutStyles,
} from "../ui/command.styles"
import { kbdGroupStyles } from "../ui/kbd.styles"
import { applyScrollOverflow, trackScrollbar } from "../ui/scroll-area"
import { Kbd } from "./Display"
import type { Content } from "./MenuView"

// `@maple/ui/command`'s parts (Effect UI), drawn as `../ui/command` draws them: the palette's rows,
// groups, footer hints and bare listbox parts. The motion (`../ui/command-motion`) is plain DOM and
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
