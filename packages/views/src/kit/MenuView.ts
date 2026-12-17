// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import {
	dropdownMenuContentStyles,
	dropdownMenuPositionerStyles,
	dropdownMenuSubContentStyles,
} from "./dropdown-menu.styles"
import type { ItemRef } from "./menu.helpers"
import { itemTooltipId, itemTooltipTriggerId } from "./menu.helpers"
import { popupId, portalId, triggerId } from "./overlay/popup-state.helpers"
import type { Side } from "./overlay/position"
import { SR_ONLY_STYLE } from "./overlay/transition.helpers"
import {
	MenuCheckableItem,
	MenuGroup,
	MenuItem,
	MenuLabel,
	MenuRadioGroup,
	MenuSeparator,
	MenuShortcut,
	MenuSubTrigger,
} from "./DropdownMenu"
import { Icon, type IconName } from "./Icon"
import { itemId, type MenuItemRef, type MenuParts, subItemId, subPopupId, subPortalId } from "./Menu"
import { stateAttributes } from "./presence"
import { styleText } from "./style-text"
import { Tooltip, TooltipPortal } from "./Tooltip"
import { Typography } from "./Typography"

// A dropdown menu's entries and its popup (Effect UI), drawn as `../ui/menu-view` draws them,
// from the parts of a `Menu`: items, checkable items, groups, labels and submenus.

/** One child: an element, text, or nothing (`false`, `null`). */
export type Content<M> = View.Children<M, never>[number]

export type MenuItemEntry<M> = Readonly<{
	_tag: "Item"
	value: string
	label: string
	shortcut?: string | undefined
	variant?: "default" | "destructive" | undefined
	/** A leading icon (`<DropdownMenuItem><PencilIcon />Edit</DropdownMenuItem>`). */
	icon?: IconName | undefined
	/** Base UI's `disabled`: shown, reachable by arrows, never selected. */
	isDisabled?: boolean | undefined
	className?: string | undefined
	/** The item's own children (an avatar, a badge), in place of `icon`, `label` and `shortcut`. */
	content?: ReadonlyArray<Content<M>> | undefined
	/** A trailing muted note that says whose or what the item is (a shared view's owner). */
	meta?: string | undefined
	/** `warning` draws `meta` in the warning tone, for a pick that works but needs a second look. */
	metaTone?: "muted" | "warning" | undefined
	/** The pick in effect, marked with a trailing check; picking it closes the menu. */
	isCurrent?: boolean | undefined
	/**
	 * Why the item is off, on a wrapper `div` around it (`<TooltipTrigger render={<div />}>`) and
	 * as the item's description. The `Tooltip` opens on hover, on the left unless `side` says.
	 */
	tooltip?: Readonly<{ content: ReadonlyArray<Content<M>>; side?: Side | undefined }> | undefined
}>

/** `<DropdownMenuSub>`: its trigger row, then the items of its popup. */
export type MenuSubmenuEntry<M> = Readonly<{
	_tag: "Submenu"
	value: string
	label: string
	entries: ReadonlyArray<MenuItemEntry<M>>
	/** The trigger's own children, in place of `label` (the chevron is always appended). */
	content?: ReadonlyArray<Content<M>> | undefined
	icon?: IconName | undefined
	/** A separator drawn after this item's index. */
	separatorAfter?: number | undefined
	/** Classes on the submenu popup. */
	className?: string | undefined
	/** A `div` with this class around the items (a scroller). */
	itemsClassName?: string | undefined
	/** Rows that are not items (loading, an empty notice), shown when there are no entries. */
	placeholder?: ReadonlyArray<Content<M>> | undefined
	/** Rows drawn above the items, outside their scroller (a search field). */
	header?: ReadonlyArray<Content<M>> | undefined
}>

export type MenuRadioEntry<M> = Readonly<{
	value: string
	label: string
	isChecked: boolean
	hint?: string | undefined
	/** The item's own children, in place of `label` and `hint`. */
	content?: ReadonlyArray<Content<M>> | undefined
}>

/** The menu's content, as data: the update addresses highlightable entries by document order. */
export type MenuEntry<M> =
	| MenuItemEntry<M>
	| Readonly<{
			_tag: "Group"
			label?: string | undefined
			/** The label's own children (an avatar and a name), in place of `label`. */
			labelContent?: ReadonlyArray<Content<M>> | undefined
			entries: ReadonlyArray<MenuEntry<M>>
	  }>
	| MenuSubmenuEntry<M>
	| Readonly<{ _tag: "Checkbox"; value: string; label: string; isChecked: boolean }>
	| Readonly<{
			_tag: "RadioGroup"
			items: ReadonlyArray<MenuRadioEntry<M>>
			/** A `DropdownMenuLabel` inside the group, which then names it (`aria-labelledby`). */
			label?: string | undefined
			/** Each item's text in its own `<span>`. */
			isItemLabelWrapped?: boolean | undefined
	  }>
	| Readonly<{ _tag: "Separator" }>
	/** A `DropdownMenuLabel` that is not a group's name (a note after the items). */
	| Readonly<{ _tag: "Label"; label: string; className?: string | undefined }>
	/** A plain element inside the popup that is not an item. */
	| Readonly<{ _tag: "Content"; content: Content<M> }>

const itemRefOf = <M>(entry: MenuItemEntry<M>): MenuItemRef =>
	entry.isDisabled === true
		? { kind: "Item", value: entry.value, isDisabled: true, label: entry.label }
		: { kind: "Item", value: entry.value, label: entry.label }

/** The highlightable entries in document order, with their typeahead text. */
export const menuItemRefs = <M>(entries: ReadonlyArray<MenuEntry<M>>): ReadonlyArray<MenuItemRef> =>
	Arr.flatMap(entries, (entry): ReadonlyArray<MenuItemRef> => {
		switch (entry._tag) {
			case "Item":
				return [itemRefOf(entry)]
			case "Submenu":
				return [{ kind: "Submenu", value: entry.value, label: entry.label }]
			case "Checkbox":
				return [{ kind: "Checkbox", value: entry.value, label: entry.label }]
			case "RadioGroup":
				return Arr.map(entry.items, (item) => ({
					kind: "Radio",
					value: item.value,
					label: item.label,
				}))
			case "Group":
				return menuItemRefs(entry.entries)
			case "Separator":
			case "Label":
			case "Content":
				return []
		}
	})

/** The ref the update gets, without the typeahead text (`ItemRef`). */
const refOf = (ref: MenuItemRef): ItemRef =>
	ref.isDisabled === true
		? { kind: ref.kind, value: ref.value, isDisabled: true }
		: { kind: ref.kind, value: ref.value }

const countOf = <M>(entry: MenuEntry<M>): number => menuItemRefs([entry]).length

const shortcutOf = <M>(h: Html.H<M>, entry: MenuItemEntry<M>): ReadonlyArray<Content<M>> =>
	entry.shortcut === undefined ? [] : [MenuShortcut(h, [entry.shortcut])]

/** A label that gives way to what trails it: a long name truncates, the note and the check stay. */
const trailedLabel = <M>(h: Html.H<M>, entry: MenuItemEntry<M>): ReadonlyArray<Content<M>> =>
	entry.meta === undefined && entry.isCurrent !== true
		? [entry.label]
		: [
				Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(entry.label),
				entry.meta !== undefined &&
					Typography(h, {
						tone: entry.metaTone ?? "muted",
						truncate: true,
						className: "max-w-32",
					}).children(entry.meta),
				// Decorative: the item already says it is the pick in effect with `aria-current`.
				entry.isCurrent === true &&
					h.span
						.attrs({ "aria-hidden": "true", class: "shrink-0" })
						.children(Icon(h, "CheckIcon").attr("stroke-width", "2")),
			]

const itemContent = <M>(h: Html.H<M>, entry: MenuItemEntry<M>): ReadonlyArray<Content<M>> =>
	entry.content ?? [
		entry.icon !== undefined && Icon(h, entry.icon),
		...trailedLabel(h, entry),
		...shortcutOf(h, entry),
	]

const reasonIdOf = (tooltipTriggerId: string): string => `${tooltipTriggerId}-reason`

/**
 * The item inside the trigger of its own `Tooltip`, which opens on hover beside the item. All of a
 * menu's item tooltips share Foldkit's one tooltip id; only the hovered one is ever open.
 */
const withItemTooltip = <M>(
	h: Html.H<M>,
	id: string,
	index: number,
	tooltip: NonNullable<MenuItemEntry<M>["tooltip"]>,
	item: Content<M>,
) => {
	const triggerElementId = itemTooltipTriggerId(id, index)
	return Tooltip(h, {
		key: triggerElementId,
		props: { id: itemTooltipId(id), side: tooltip.side ?? "left" },
		view: (itemTooltip) =>
			itemTooltip.trigger(h.div, triggerElementId).children(
				item,
				// The reason as the item's description, for keyboard and screen readers the hover misses.
				h.span
					.attrs({ id: reasonIdOf(triggerElementId), class: "sr-only" })
					.children(tooltip.content),
				TooltipPortal(h, itemTooltip)?.children(tooltip.content),
			),
	})
}

type Ctx<M> = Readonly<{ h: Html.H<M>; menu: MenuParts; id: string }>

const renderEntries = <M>(
	ctx: Ctx<M>,
	entries: ReadonlyArray<MenuEntry<M>>,
	start: number,
): ReadonlyArray<Content<M>> => {
	const offsets = Arr.scan(entries, start, (index, entry) => Num.sum(index, countOf(entry)))
	return Arr.map(entries, (entry, position) => renderEntry(ctx, entry, offsets[position] ?? start))
}

const renderEntry = <M>(ctx: Ctx<M>, entry: MenuEntry<M>, index: number): Content<M> => {
	const { h, menu, id } = ctx
	const isHighlighted = menu.highlighted === index
	switch (entry._tag) {
		case "Item": {
			const item = menu.item(
				MenuItem(
					h,
					{
						id: itemId(id, index),
						isHighlighted,
						variant: entry.variant,
						isDisabled: entry.isDisabled,
						className: entry.className,
					},
					itemContent(h, entry),
				).attrs({
					"aria-current": entry.isCurrent === true ? "true" : undefined,
					"aria-describedby":
						entry.tooltip === undefined ? undefined : reasonIdOf(itemTooltipTriggerId(id, index)),
				}),
				index,
				refOf(itemRefOf(entry)),
			)
			return entry.tooltip === undefined ? item : withItemTooltip(h, id, index, entry.tooltip, item)
		}
		case "Group": {
			const labelId = `${id}-group-${index}`
			const labelChildren =
				entry.labelContent ??
				Option.getOrUndefined(Option.map(Option.fromUndefinedOr(entry.label), (label) => [label]))
			return MenuGroup(h, labelChildren === undefined ? undefined : labelId, [
				labelChildren !== undefined && MenuLabel(h, { id: labelId }, labelChildren),
				...renderEntries(ctx, entry.entries, index),
			])
		}
		case "Submenu":
			return menu.item(
				MenuSubTrigger(
					h,
					{
						id: itemId(id, index),
						isHighlighted,
						isSubmenuOpen: menu.submenu !== null && menu.submenu.index === index,
					},
					entry.content ?? [entry.icon !== undefined && Icon(h, entry.icon), entry.label],
				),
				index,
				{ kind: "Submenu", value: entry.value },
			)
		case "Checkbox":
			return menu.item(
				MenuCheckableItem(
					h,
					{ id: itemId(id, index), isHighlighted, kind: "checkbox", isChecked: entry.isChecked },
					[entry.label],
				),
				index,
				{ kind: "Checkbox", value: entry.value },
			)
		case "RadioGroup": {
			const labelId = `${id}-group-${index}`
			return MenuRadioGroup(h, entry.label === undefined ? undefined : labelId, [
				entry.label !== undefined && MenuLabel(h, { id: labelId }, [entry.label]),
				...Arr.map(entry.items, (item, offset) =>
					menu.item(
						MenuCheckableItem(
							h,
							{
								id: itemId(id, Num.sum(index, offset)),
								isHighlighted: menu.highlighted === Num.sum(index, offset),
								kind: "radio",
								isChecked: item.isChecked,
							},
							item.content ?? [
								entry.isItemLabelWrapped === true ? h.span.children(item.label) : item.label,
								item.hint !== undefined &&
									h.span.class("text-muted-foreground text-3xs").children(item.hint),
							],
						),
						Num.sum(index, offset),
						{ kind: "Radio", value: item.value },
					),
				),
			])
		}
		case "Separator":
			return MenuSeparator(h)
		case "Label":
			return MenuLabel(h, { id: `${id}-label-${index}`, className: entry.className }, [entry.label])
		case "Content":
			return entry.content
	}
}

/** The submenu entry with this value, at any depth. */
const findSubmenu = <M>(
	entries: ReadonlyArray<MenuEntry<M>>,
	value: string,
): Option.Option<MenuSubmenuEntry<M>> =>
	Arr.findFirst(entries, (entry) =>
		entry._tag === "Submenu" && entry.value === value
			? Option.some(entry)
			: entry._tag === "Group"
				? findSubmenu(entry.entries, value)
				: Option.none(),
	)

const submenuPortal = <M>(ctx: Ctx<M>, entries: ReadonlyArray<MenuEntry<M>>): Content<M> => {
	const { h, menu, id } = ctx
	const submenu = menu.submenu
	if (submenu === null) return null
	const maybeEntry = findSubmenu(entries, submenu.value)
	const items = Option.match(maybeEntry, { onNone: () => [], onSome: (entry) => entry.entries })
	const body = (rows: ReadonlyArray<Content<M>>): ReadonlyArray<Content<M>> =>
		Option.match(maybeEntry, {
			onNone: () => rows,
			onSome: (entry) => [
				...(entry.header ?? []),
				...(rows.length === 0
					? (entry.placeholder ?? [])
					: entry.itemsClassName === undefined
						? rows
						: [h.div.class(entry.itemsClassName).children(rows)]),
			],
		})
	const subClassName = Option.getOrUndefined(
		Option.flatMapNullishOr(maybeEntry, (entry) => entry.className),
	)
	const separatorAfter = Option.match(maybeEntry, {
		onNone: () => undefined,
		onSome: (entry) => entry.separatorAfter,
	})
	const placement = { "data-align": submenu.align, "data-open": "", "data-side": submenu.side }
	return menu
		.subPortal(h.div, submenu.index)
		.key(subPortalId(id))
		.attrs({ "data-base-ui-portal": "", id: subPortalId(id) })
		.children(
			h.div
				.attrs({
					class: cn(dropdownMenuPositionerStyles, !menu.isOpen && "pointer-events-none"),
					...placement,
					role: "presentation",
				})
				.children(
					menu
						.subPopup(
							h.div,
							Arr.map(items, (item) => (item.isDisabled === true ? null : item.value)),
						)
						.attrs({
							"aria-labelledby": itemId(id, submenu.index),
							class: cn(dropdownMenuContentStyles, dropdownMenuSubContentStyles, subClassName),
							...placement,
							"data-base-ui-focusable": "",
							"data-slot": "dropdown-menu-sub-content",
							id: subPopupId(id),
							role: "menu",
							tabindex: "-1",
						})
						.children(
							body(
								Arr.flatMap(items, (item, index) => [
									menu.subItem(
										MenuItem(
											h,
											{
												id: subItemId(id, index),
												variant: item.variant,
												isDisabled: item.isDisabled,
												isHighlighted: submenu.highlighted === index,
											},
											item.content ?? [item.label, ...shortcutOf(h, item)],
										),
										index,
										item.value,
										item.isDisabled === true,
									),
									separatorAfter === index && MenuSeparator(h),
								]),
							),
						),
				),
		)
}

/** Base UI's `FocusGuard`: a visually hidden tabbable span that wraps focus at a popup's edges. */
export const FocusGuard = <M>(h: Html.H<M>, type: "inside" | "outside" | undefined) =>
	h.span.attrs({
		"aria-hidden": "true",
		"data-base-ui-focus-guard": "",
		"data-type": type,
		style: styleText(SR_ONLY_STYLE),
		tabindex: "0",
	})

const portal = <M>(ctx: Ctx<M>, options: MenuViewOptions<M>) => {
	const { h, menu, id } = ctx
	const state = stateAttributes(menu.model.phase)
	const placement = { "data-align": menu.model.align, ...state, "data-side": menu.model.side }
	return menu
		.portal(h.div)
		.key(portalId(id))
		.attrs({ "data-base-ui-portal": "", id: portalId(id) })
		.children(
			menu.backdrop(h.div).attrs({
				"data-base-ui-inert": "",
				// Base UI's `inert: !open`: a closing menu lets the pointer reach the page at once.
				inert: menu.isOpen ? undefined : "",
				role: "presentation",
				style: styleText({ position: "fixed", inset: "0px", userSelect: "none" }),
			}),
			h.div
				.attrs({
					class: cn(dropdownMenuPositionerStyles, !menu.isOpen && "pointer-events-none"),
					...placement,
					role: "presentation",
				})
				.children(
					FocusGuard(h, "inside"),
					menu
						.popup(h.div, menuItemRefs(options.entries))
						.attrs({
							"aria-labelledby": triggerId(id),
							class: cn(dropdownMenuContentStyles, options.className),
							...placement,
							"data-base-ui-focusable": "",
							"data-rootownerid": `${id}-root`,
							"data-slot": "dropdown-menu-content",
							id: popupId(id),
							role: "menu",
							tabindex: "-1",
						})
						.children(renderEntries(ctx, options.entries, 0)),
					FocusGuard(h, "inside"),
				),
			submenuPortal(ctx, options.entries),
		)
}

/** What a trigger can be: a button (or `div`, `span`, `a`) builder of the consumer's. */
export type MenuTriggerTag = "button" | "div" | "span" | "a"

/** A child builder the view can key. */
export type KeyedBuilder<M, B> = View.Content<M> & { key(key: string): B }

export type MenuTriggerRender<M> = Readonly<{
	/** `<DropdownMenuTrigger>`'s attributes and handlers, on the consumer's element. */
	trigger: <H, N, T extends MenuTriggerTag>(
		button: View.ElementBuilder<M, never, H, N, T>,
	) => View.ElementBuilder<M, never, H, N, T>
	/**
	 * Adds Base UI's focus guards and the portal around the trigger while the menu is shown. The
	 * trigger is keyed, so it keeps its node (and focus) as they come and go.
	 */
	withTrigger: <B extends KeyedBuilder<M, B>>(button: B) => ReadonlyArray<Content<M>>
}>

export type MenuViewOptions<M> = Readonly<{
	entries: ReadonlyArray<MenuEntry<M>>
	/** Classes on the menu popup. */
	className?: string | undefined
	toView: (render: MenuTriggerRender<M>) => View.Content<M>
}>

/**
 * The menu's markup from its parts: `toView` places the trigger, and `withTrigger(button)` the
 * guards and the portal beside it while the menu is shown.
 */
export const MenuView = <M>(h: Html.H<M>, menu: MenuParts, options: MenuViewOptions<M>) => {
	const ctx: Ctx<M> = { h, menu, id: menu.id }
	const count = menuItemRefs(options.entries).length
	const openPortal = menu.isVisible ? portal(ctx, options) : null
	const withTrigger = <B extends KeyedBuilder<M, B>>(button: B): ReadonlyArray<Content<M>> =>
		openPortal === null
			? [button.key("trigger")]
			: [
					FocusGuard(h, undefined).key("guard-before"),
					button.key("trigger"),
					FocusGuard(h, undefined).key("guard-after"),
					FocusGuard(h, "outside").key("guard-outside-before"),
					h.span.key("owner").attrs({
						"aria-owns": portalId(menu.id),
						style: styleText({
							clipPath: SR_ONLY_STYLE.clipPath,
							position: "fixed",
							top: "0px",
							left: "0px",
						}),
					}),
					FocusGuard(h, "outside").key("guard-outside-after"),
					openPortal,
				]
	return options.toView({
		trigger: (button) =>
			menu.trigger(
				button.attrs({
					"aria-controls": menu.isVisible ? popupId(menu.id) : undefined,
					"aria-expanded": `${menu.isOpen}`,
					"aria-haspopup": "menu",
					"data-popup-open": menu.isOpen ? "" : undefined,
					"data-pressed": menu.isOpen ? "" : undefined,
					"data-slot": "dropdown-menu-trigger",
					id: triggerId(menu.id),
				}),
				count,
			),
		withTrigger,
	})
}
