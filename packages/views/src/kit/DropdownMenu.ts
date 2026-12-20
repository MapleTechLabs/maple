import type { Component, Mount, View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Option, Number as Num } from "effect"
import type { Align, PopupPosition, Side } from "./anchor"
import {
	dropdownMenuCheckboxItemIndicatorStyles,
	dropdownMenuCheckboxItemStyles,
	dropdownMenuContentStyles,
	dropdownMenuItemFocusHighlightStyles,
	dropdownMenuItemStyles,
	dropdownMenuLabelStyles,
	dropdownMenuPositionerStyles,
	dropdownMenuSeparatorStyles,
	dropdownMenuShortcutStyles,
	dropdownMenuSubTriggerIconStyles,
	dropdownMenuSubTriggerStyles,
} from "./dropdown-menu.styles"
import { Icon } from "./Icon"
import { styleText } from "./style-text"
// The dropdown menu's popup, groups, items and triggers over Base UI's Menu DOM (Effect UI),
// drawn as `../ui/dropdown-menu` draws them. Each returns its root builder for `.on(...)`.

/** `<Menu.Trigger>`'s attributes for `.attrs(...)` on whatever renders the trigger; chain the toggle `.on("click")`. */

/** The positioner's inline style before and after the first measurement (`useAnchorPositioning`). */
const positionerStyle = (maybePosition: Option.Option<PopupPosition>): Record<string, string> =>
	Option.match(maybePosition, {
		onNone: () => ({
			position: "fixed",
			top: "0px",
			left: "0px",
			"--available-width": "100vw",
			"--available-height": "100dvh",
			opacity: "0",
			// Unmeasured and invisible at the origin: it must not catch the resting pointer either, or
			// Chromium's after-layout mouse events highlight whichever item sits under it.
			"pointer-events": "none",
		}),
		onSome: (position) => ({
			position: "absolute",
			top: "0px",
			left: "0px",
			"--available-width": `${position.availableWidth}px`,
			"--available-height": `${position.availableHeight}px`,
			"--anchor-width": `${position.anchorWidth}px`,
			"--anchor-height": `${position.anchorHeight}px`,
			"--transform-origin": position.transformOrigin,
			transform: `translate(${position.x}px, ${position.y}px)`,
		}),
	})

/** The modal backdrop: covers the page except the trigger, so the trigger keeps its hover state. */
const backdropStyle = (maybePosition: Option.Option<PopupPosition>): Record<string, string> => {
	const base = { position: "fixed", inset: "0px", "user-select": "none" }
	return Option.match(maybePosition, {
		onNone: () => base,
		onSome: ({ anchor }) => {
			const [left, top, right, bottom] = [
				anchor.x,
				anchor.y,
				Num.sum(anchor.x, anchor.width),
				Num.sum(anchor.y, anchor.height),
			]
			return {
				...base,
				"clip-path": `polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, 0% 0%, ${left}px ${top}px, ${left}px ${bottom}px, ${right}px ${bottom}px, ${right}px ${top}px, ${left}px ${top}px)`,
			}
		},
	})
}

export const menuTriggerAttributes = (
	options: Readonly<{ id: string; isOpen: boolean }>,
): Readonly<Record<string, string | undefined>> => ({
	"aria-expanded": `${options.isOpen}`,
	"aria-haspopup": "menu",
	id: options.id,
	tabindex: "0",
	"data-popup-open": options.isOpen ? "" : undefined,
	"data-pressed": options.isOpen ? "" : undefined,
})

export type MenuPopupOptions<M> = Readonly<{
	popupId: string
	triggerId: string
	side: Side
	align: Align
	className?: string | undefined
	maybePosition: Option.Option<PopupPosition>
	/** The positioning Mount: measures the trigger and this positioner, reports `PopupPosition`. */
	mount?: Mount.Issued<M | Component.Noop, never, HTMLDivElement, never> | undefined
	onDismiss: M
	/** The popup's keys; a key that maps to a message has its default cancelled. */
	onKeyDown: (key: string) => M | undefined
}>

/**
 * `<DropdownMenuContent>`: Base UI's portal (backdrop + positioner + popup). Before the Mount
 * measures, the positioner sits hidden at the origin like Base UI's.
 */
export const MenuPopup = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: MenuPopupOptions<M>,
	children: C,
) => {
	const position = Option.match(options.maybePosition, {
		onNone: () => ({ side: options.side, align: options.align }),
		onSome: ({ side, align }) => ({ side, align }),
	})
	const positioner = h.div.attrs({
		class: dropdownMenuPositionerStyles,
		"data-align": position.align,
		"data-open": "",
		"data-side": position.side,
		role: "presentation",
		style: styleText(positionerStyle(options.maybePosition)),
	})
	return h.div.attrs({ "data-base-ui-portal": "" }).children(
		h.div
			.attrs({
				"data-base-ui-inert": "",
				role: "presentation",
				style: styleText(backdropStyle(options.maybePosition)),
			})
			.on("click", options.onDismiss),
		(options.mount === undefined ? positioner : positioner.onMount(options.mount)).children(
			h.div
				.attrs({
					"aria-labelledby": options.triggerId,
					class: cn(dropdownMenuContentStyles, options.className),
					"data-align": position.align,
					"data-base-ui-focusable": "",
					"data-open": "",
					"data-side": position.side,
					"data-slot": "dropdown-menu-content",
					id: options.popupId,
					role: "menu",
					tabindex: "-1",
				})
				.on("keydown", ({ key }) => options.onKeyDown(key), { preventDefault: true })
				.children(children),
		),
	)
}

/** `<DropdownMenuGroup>`; with a label, Base UI points `aria-labelledby` at it. */
export const MenuGroup = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	maybeLabelId: string | undefined,
	children: C,
) =>
	h.div
		.attrs({ "aria-labelledby": maybeLabelId, "data-slot": "dropdown-menu-group", role: "group" })
		.children(children)

/** `<DropdownMenuLabel>` (Base UI `Menu.GroupLabel`, hidden from the accessibility tree). */
export const MenuLabel = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{ id: string; className?: string | undefined }>,
	children: C,
) =>
	h.div
		.attrs({
			"aria-hidden": "true",
			class: cn(dropdownMenuLabelStyles, options.className),
			"data-slot": "dropdown-menu-label",
			id: options.id,
		})
		.children(children)

export type MenuItemOptions<M> = Readonly<{
	id: string
	className?: string | undefined
	onSelect?: M | undefined
	/** Base UI moves focus to the hovered item; the parent turns this into a focus Command. */
	onHighlight?: M | undefined
	variant?: "default" | "destructive" | undefined
	/** Base UI's `data-highlighted`, for a Model that tracks the highlight (`Menu`). */
	isHighlighted?: boolean | undefined
	/** Base UI's `disabled`: `aria-disabled` and `data-disabled`, no hover or select. */
	isDisabled?: boolean | undefined
}>

const itemAttributes = <M>(options: MenuItemOptions<M>) => ({
	class: cn(
		dropdownMenuItemStyles,
		options.isHighlighted === undefined && dropdownMenuItemFocusHighlightStyles,
		options.className,
	),
	"data-slot": "dropdown-menu-item",
	"data-highlighted": options.isHighlighted === true ? "" : undefined,
	"data-variant": options.variant ?? "default",
	id: options.id,
	role: "menuitem" as const,
	tabindex: options.isHighlighted === true ? "0" : "-1",
	"aria-disabled": options.isDisabled === true ? ("true" as const) : undefined,
	"data-disabled": options.isDisabled === true ? "" : undefined,
})

/**
 * `<DropdownMenuItem>`: `data-highlighted` marks the highlight. A parent that leaves `isHighlighted`
 * unset moves focus on hover instead, so `focus:` marks it there. A disabled item takes no handlers.
 */
export const MenuItem = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: MenuItemOptions<M>,
	children: C,
) => {
	const item = h.div.attrs(itemAttributes(options)).children(children)
	if (options.isDisabled === true) return item
	const highlighted =
		options.onHighlight === undefined ? item : item.on("pointerenter", options.onHighlight)
	return options.onSelect === undefined ? highlighted : highlighted.on("click", options.onSelect)
}

/** `<DropdownMenuItem render={<a href />}>`: the item as an anchor. */
export const MenuLinkItem = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: MenuItemOptions<M> & Readonly<{ href: string }>,
	children: C,
) => {
	const item = h.a.attrs({ href: options.href, ...itemAttributes(options) }).children(children)
	if (options.isDisabled === true) return item
	const highlighted =
		options.onHighlight === undefined ? item : item.on("pointerenter", options.onHighlight)
	return options.onSelect === undefined ? highlighted : highlighted.on("click", options.onSelect)
}

export const MenuSeparator = <M>(h: Html.H<M>) =>
	h.div.attrs({
		"aria-orientation": "horizontal",
		class: cn(dropdownMenuSeparatorStyles),
		"data-orientation": "horizontal",
		"data-slot": "dropdown-menu-separator",
		role: "separator",
	})

export const MenuShortcut = <M, const C extends View.Children<M>>(h: Html.H<M>, children: C) =>
	h.span
		.attrs({ class: cn(dropdownMenuShortcutStyles), "data-slot": "dropdown-menu-shortcut" })
		.children(children)

/** What a highlightable row needs beyond its content: its id and highlight. Chain the handlers. */
export type MenuRowOptions = Readonly<{ id: string; isHighlighted: boolean }>

const rowAttributes = (options: MenuRowOptions) => ({
	"data-highlighted": options.isHighlighted ? "" : undefined,
	id: options.id,
	tabindex: options.isHighlighted ? "0" : "-1",
})

/** `<CheckIcon strokeWidth={2} />` inside Base UI's item indicator, rendered only while checked. */
const CheckIndicator = <M>(h: Html.H<M>, slot: string, styles: string, isChecked: boolean) =>
	h.span
		.attrs({ class: styles, "data-slot": slot })
		.children(
			isChecked &&
				h.span
					.attrs({ "aria-hidden": "true", "data-checked": "" })
					.children(Icon(h, "CheckIcon").attr("stroke-width", "2")),
		)

/** `<DropdownMenuCheckboxItem>` (and, with `kind: "radio"`, `<DropdownMenuRadioItem>`). */
export const MenuCheckableItem = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: MenuRowOptions & Readonly<{ kind: "checkbox" | "radio"; isChecked: boolean }>,
	children: C,
) => {
	const isCheckbox = options.kind === "checkbox"
	const slot = isCheckbox ? "dropdown-menu-checkbox-item" : "dropdown-menu-radio-item"
	return h.div
		.attrs({
			"aria-checked": `${options.isChecked}`,
			class: cn(dropdownMenuCheckboxItemStyles),
			"data-checked": options.isChecked ? "" : undefined,
			"data-unchecked": options.isChecked ? undefined : "",
			"data-slot": slot,
			role: isCheckbox ? "menuitemcheckbox" : "menuitemradio",
			...rowAttributes(options),
		})
		.children(
			CheckIndicator(
				h,
				`${slot}-indicator`,
				dropdownMenuCheckboxItemIndicatorStyles,
				options.isChecked,
			),
			children,
		)
}

export const MenuRadioGroup = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	maybeLabelId: string | undefined,
	children: C,
) =>
	h.div
		.attrs({ "aria-labelledby": maybeLabelId, "data-slot": "dropdown-menu-radio-group", role: "group" })
		.children(children)

/** `<DropdownMenuSubTrigger>`: a `menuitem` that owns a submenu, with a trailing chevron. */
export const MenuSubTrigger = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: MenuRowOptions & Readonly<{ isSubmenuOpen: boolean }>,
	children: C,
) =>
	h.div
		.attrs({
			"aria-expanded": `${options.isSubmenuOpen}`,
			"aria-haspopup": "menu",
			class: cn(dropdownMenuSubTriggerStyles),
			"data-popup-open": options.isSubmenuOpen ? "" : undefined,
			"data-slot": "dropdown-menu-sub-trigger",
			role: "menuitem",
			...rowAttributes(options),
		})
		.children(
			children,
			Icon(h, "ChevronRightIcon", { className: dropdownMenuSubTriggerIconStyles }).attr(
				"stroke-width",
				"2",
			),
		)
