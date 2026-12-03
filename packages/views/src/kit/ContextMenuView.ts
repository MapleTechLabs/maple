// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import {
	contextMenuContentStyles,
	contextMenuItemStyles,
	contextMenuPositionerStyles,
	contextMenuSeparatorStyles,
	contextMenuShortcutStyles,
	contextMenuSubTriggerIconStyles,
	contextMenuSubTriggerStyles,
	contextMenuTriggerStyles,
} from "../ui/context-menu.styles"
import { ChevronRightIcon } from "../ui/control-icons"
import { popupId, portalId } from "../ui/overlay/popup-state.helpers"
import { type ContextMenuKeyEntry, type ContextMenuParts, itemId, subItemId, subPopupId } from "./ContextMenu"
import { IconTree } from "./IconTree"
import { FocusGuard, type Content } from "./MenuView"
import { stateAttributes } from "./presence"
import { styleText } from "./style-text"

// The context menu's trigger area and its popup of items, shortcuts and separators (Effect UI),
// drawn as `../ui/context-menu-view` draws them, from the parts of a `ContextMenu`.

export type ContextMenuItemEntry<M> = Readonly<{
	_tag: "Item"
	label: string
	shortcut?: string | undefined
	variant?: "default" | "destructive" | undefined
	/** Base UI's `disabled`: shown, not highlightable or pickable. */
	isDisabled?: boolean | undefined
	/** The item's children when they are more than its label (an icon, a check). */
	content?: ReadonlyArray<Content<M>> | undefined
}>

/** An entry of the menu: an item (with an optional shortcut), a separator, or a submenu. */
export type ContextMenuEntry<M> =
	| ContextMenuItemEntry<M>
	| Readonly<{ _tag: "Separator" }>
	| Readonly<{
			_tag: "Submenu"
			/** The trigger's children (`<Icon /><span>Label</span>`), before Base UI's chevron. */
			content: ReadonlyArray<Content<M>>
			entries: ReadonlyArray<ContextMenuItemEntry<M>>
			className?: string | undefined
	  }>

type SubmenuEntry<M> = Extract<ContextMenuEntry<M>, { _tag: "Submenu" }>

const Separator = <M>(h: Html.H<M>) =>
	h.div.attrs({
		"aria-orientation": "horizontal",
		class: cn(contextMenuSeparatorStyles),
		"data-orientation": "horizontal",
		"data-slot": "context-menu-separator",
		role: "separator",
	})

const Item = <M>(h: Html.H<M>, entry: ContextMenuItemEntry<M>, id: string, isHighlighted: boolean) =>
	h.div
		.attrs({
			"aria-disabled": entry.isDisabled === true ? "true" : undefined,
			class: cn(contextMenuItemStyles),
			"data-disabled": entry.isDisabled === true ? "" : undefined,
			"data-highlighted": isHighlighted ? "" : undefined,
			"data-slot": "context-menu-item",
			"data-variant": entry.variant ?? "default",
			id,
			role: "menuitem",
			tabindex: isHighlighted ? "0" : "-1",
		})
		.children(
			entry.content ?? [entry.label],
			entry.shortcut !== undefined &&
				h.span
					.attrs({ class: cn(contextMenuShortcutStyles), "data-slot": "context-menu-shortcut" })
					.children(entry.shortcut),
		)

type Ctx<M> = Readonly<{ h: Html.H<M>; menu: ContextMenuParts; id: string }>

const SubmenuPortal = <M>(ctx: Ctx<M>, entry: SubmenuEntry<M>, triggerId: string) => {
	const { h, menu, id } = ctx
	const placement = { "data-align": "start", "data-open": "", "data-side": "right" }
	return menu
		.subPortal(h.div, triggerId)
		.key(`${portalId(id)}-sub`)
		.attr("data-base-ui-portal", "")
		.children(
			h.div
				.attrs({
					class: cn(contextMenuPositionerStyles, !menu.isOpen && "pointer-events-none"),
					...placement,
					role: "presentation",
				})
				.children(
					h.div
						.attrs({
							class: cn(contextMenuContentStyles, entry.className),
							...placement,
							"data-slot": "context-menu-sub-content",
							id: subPopupId(id),
							role: "menu",
							tabindex: "-1",
						})
						.children(
							Arr.map(entry.entries, (sub, index) =>
								menu.subItem(
									Item(h, sub, subItemId(id, index), menu.subHighlighted === index),
									index,
									sub.isDisabled === true,
								),
							),
						),
				),
		)
}

/** `ContextMenuSubTrigger`, and its `ContextMenuSubContent` while open (beside it). */
const SubTrigger = <M>(ctx: Ctx<M>, entry: SubmenuEntry<M>, index: number) => {
	const { h, menu, id } = ctx
	const isOpen = menu.submenu === index
	const triggerId = itemId(id, index)
	return menu
		.subTrigger(h.div, index)
		.attrs({
			"aria-expanded": `${isOpen}`,
			"aria-haspopup": "menu",
			class: cn(contextMenuSubTriggerStyles),
			"data-highlighted": menu.highlighted === index ? "" : undefined,
			"data-popup-open": isOpen ? "" : undefined,
			"data-slot": "context-menu-sub-trigger",
			id: triggerId,
			role: "menuitem",
			tabindex: "-1",
		})
		.children(
			entry.content,
			IconTree(h, ChevronRightIcon, "ChevronRightIcon", {
				className: contextMenuSubTriggerIconStyles,
			}).attr("stroke-width", "2"),
			isOpen && SubmenuPortal(ctx, entry, triggerId),
		)
}

/** Which entries the highlight can land on (items and submenus), with their typeahead text. */
const keyEntries = <M>(entries: ReadonlyArray<ContextMenuEntry<M>>): ReadonlyArray<ContextMenuKeyEntry> =>
	Arr.map(entries, (entry): ContextMenuKeyEntry => {
		switch (entry._tag) {
			case "Separator":
				return { isEnabled: false }
			case "Submenu":
				return { isEnabled: true, isSubmenu: true }
			case "Item":
				return { isEnabled: entry.isDisabled !== true, label: entry.label }
		}
	})

const Portal = <M>(ctx: Ctx<M>, options: ContextMenuViewOptions<M>) => {
	const { h, menu, id } = ctx
	const state = stateAttributes(menu.model.phase)
	const placement = { "data-align": menu.model.align, "data-instant": "click" }
	return menu
		.portal(h.div)
		.key(portalId(id))
		.attrs({ "data-base-ui-portal": "", id: portalId(id) })
		.children(
			h.div.attrs({
				"aria-hidden": "true",
				"data-base-ui-inert": "",
				// Base UI's `inert: !open`: a closing menu lets the pointer reach the page at once.
				inert: menu.isOpen ? undefined : "",
				role: "presentation",
				style: styleText({ position: "fixed", inset: "0px", userSelect: "none" }),
			}),
			h.div
				.attrs({
					class: cn(contextMenuPositionerStyles, !menu.isOpen && "pointer-events-none"),
					...placement,
					...state,
					"data-side": menu.model.side,
					role: "presentation",
				})
				.children(
					FocusGuard(h, "inside"),
					menu
						.popup(h.div, keyEntries(options.entries))
						.attrs({
							class: cn(contextMenuContentStyles, options.className),
							...placement,
							"data-base-ui-focusable": "",
							...state,
							"data-rootownerid": `${id}-root`,
							"data-side": menu.model.side,
							"data-slot": "context-menu-content",
							id: popupId(id),
							role: "menu",
							tabindex: "-1",
						})
						.children(
							Arr.map(options.entries, (entry, index) => {
								switch (entry._tag) {
									case "Separator":
										return Separator(h)
									case "Submenu":
										return SubTrigger(ctx, entry, index)
									case "Item":
										return menu.item(
											Item(h, entry, itemId(id, index), menu.highlighted === index),
											index,
											entry.isDisabled === true,
										)
								}
							}),
						),
					FocusGuard(h, "inside"),
				),
		)
}

export type ContextMenuViewOptions<M> = Readonly<{
	entries: ReadonlyArray<ContextMenuEntry<M>>
	/** Classes for the trigger area. */
	triggerClassName?: string | undefined
	triggerContent: View.Children<M, never>
	/** Classes on the menu popup. */
	className?: string | undefined
}>

/** The trigger area before a menu exists (rows that mount one lazily); chain the events that create it. */
export const ContextMenuIdleTrigger = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined }>,
	children: C,
) =>
	h.div
		.attrs({
			class: cn(contextMenuTriggerStyles, options.className),
			"data-slot": "context-menu-trigger",
		})
		.children(children)

/** The trigger area, with the menu's portal as its last child while open (raised to the top layer). */
export const ContextMenuView = <M>(
	h: Html.H<M>,
	menu: ContextMenuParts,
	options: ContextMenuViewOptions<M>,
) => {
	const ctx: Ctx<M> = { h, menu, id: menu.id }
	return menu
		.trigger(h.div)
		.attrs({
			class: cn(contextMenuTriggerStyles, options.triggerClassName),
			"data-popup-open": menu.isOpen ? "" : undefined,
			"data-pressed": menu.isOpen ? "" : undefined,
			"data-slot": "context-menu-trigger",
		})
		.children(options.triggerContent, menu.isVisible && Portal(ctx, options))
}
