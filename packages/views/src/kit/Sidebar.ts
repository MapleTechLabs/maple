import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option, Number as Num, String as Str } from "effect"
import {
	sidebarContainerDefaultStyles,
	sidebarContainerLeftStyles,
	sidebarContainerStyles,
	sidebarContentScrollAreaStyles,
	sidebarContentStyles,
	sidebarDesktopStyles,
	sidebarFooterStyles,
	sidebarGapDefaultStyles,
	sidebarGapStyles,
	sidebarGroupContentStyles,
	sidebarGroupLabelStyles,
	sidebarGroupStyles,
	sidebarHeaderStyles,
	sidebarInnerStyles,
	sidebarInsetStyles,
	sidebarMenuBadgeStyles,
	sidebarMenuButtonVariants,
	sidebarMenuItemStyles,
	sidebarMenuStyles,
	sidebarMenuSubButtonIconCollapsibleStyles,
	sidebarMenuSubButtonMdStyles,
	sidebarMenuSubButtonStyles,
	sidebarMenuSubItemGroupStyles,
	sidebarMenuSubItemStyles,
	sidebarMenuSubStyles,
	sidebarMobileHeaderStyles,
	sidebarMobileInnerStyles,
	sidebarMobileStyles,
	sidebarRailStyles,
	sidebarTriggerLabelStyles,
	sidebarTriggerStyles,
	sidebarWrapperStyles,
} from "./sidebar.styles"
import { Button } from "./Button"
import { Icon } from "./Icon"
import { ScrollArea } from "./ScrollArea"
import { LeftSheet } from "./Sheet"
import { styleText } from "./style-text"
import { ROW_LANE } from "./list-row.styles"
// The app sidebar (Effect UI): desktop and mobile frames, header, footer, groups and menu parts, as
// `../ui/sidebar`. Each part returns its root builder; handlers chain with `.on("click", ...)`.
/** `<SidebarProvider>`'s wrapper div and its width variables. */

// The app sidebar: desktop and mobile frames, header, footer, groups and menu parts.

export type SidebarState = "expanded" | "collapsed"

/** The marker's offset: the rows and group gaps above the current row, then centred on it. */
const sidebarMenuSubMarkerOffset = (
	rows: ReadonlyArray<Readonly<{ startsGroup?: boolean | undefined }>>,
	activeIndex: number,
): string => {
	const gaps = Arr.filter(
		rows.slice(1, Num.increment(activeIndex)),
		(row) => row.startsGroup === true,
	).length
	return `calc(var(--sub-row) * ${activeIndex} + var(--sub-group-gap) * ${gaps} + (var(--sub-row) - var(--sub-marker-h)) / 2)`
}

/** TanStack `<Link>`'s active test (`resolveIsActive`, default options): the path or a descendant. */
export const isLinkActive = (currentPath: string, href: string): boolean =>
	Str.startsWith(href)(currentPath) &&
	(currentPath.length === href.length || currentPath[href.length] === "/")

/** What a TanStack `<Link>` adds to its element: `href`, and when active `aria-current`, `data-status` and `active`. */
export type LinkTarget = Readonly<{ href: string; currentPath: string }>

type SidebarMenuButtonBaseOptions = Readonly<{
	size?: "default" | "lg" | "sm"
	className?: string
	isActive?: boolean
	/**
	 * A sub-item of this row is the current page: the row keeps its medium weight and leaves the
	 * tint and `aria-current="page"` to that sub-item (`data-active="child"`).
	 */
	hasActiveChild?: boolean
	/** Rendered as a router link instead of a button. */
	link?: LinkTarget
	/** `render={<a href />}`: a plain anchor, no router active state (apps/local-ui's hash links). */
	href?: string
	/** `tooltip` was given: Base UI marks the element as a tooltip trigger. */
	hasTooltip?: boolean
	/** `data-slot` when the button is another primitive's trigger (`dropdown-menu-trigger`). */
	slot?: string
	/**
	 * The 2px leading lane a row reserves: `lane` keeps it empty, `active` paints it (and the
	 * label) in `sidebar-primary` while the row is active.
	 */
	rail?: "lane" | "active"
}>

const sidebarMenuButtonRailClass = {
	lane: ROW_LANE,
	active: `${ROW_LANE} data-[active=true]:rounded-l-none data-[active=true]:before:bg-sidebar-primary data-[active=true]:text-sidebar-primary`,
} satisfies Record<"lane" | "active", string>

export const SidebarWrapper = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({
		class: cn(sidebarWrapperStyles, className),
		"data-slot": "sidebar-wrapper",
		style: styleText({ "--sidebar-width": "16rem", "--sidebar-width-icon": "3rem" }),
	})

export type SidebarDesktopOptions = Readonly<{
	state: SidebarState
	/** Lands on the fixed container. */
	className?: string | undefined
	/** Snap to `state` without the width transition (keyboard toggles). */
	isInstant?: boolean | undefined
}>

/** `<Sidebar collapsible="icon">` above `md`: the gap that reserves width and the fixed container. */
export const SidebarDesktop = <M, R = never>(
	h: Html.H<M>,
	options: SidebarDesktopOptions,
	children: View.Children<M, R>,
) =>
	h.div
		.attrs({
			class: sidebarDesktopStyles,
			"data-instant": options.isInstant === true ? "" : undefined,
			"data-collapsible": options.state === "collapsed" ? "icon" : "",
			"data-side": "left",
			"data-slot": "sidebar",
			"data-state": options.state,
			"data-variant": "inset",
		})
		.children(
			h.div.attrs({
				class: cn(...sidebarGapStyles, sidebarGapDefaultStyles),
				"data-slot": "sidebar-gap",
			}),
			h.div
				.attrs({
					class: cn(
						sidebarContainerStyles,
						sidebarContainerLeftStyles,
						sidebarContainerDefaultStyles,
						options.className,
					),
					"data-slot": "sidebar-container",
				})
				.children(
					h.div
						.attrs({
							class: sidebarInnerStyles,
							"data-sidebar": "sidebar",
							"data-slot": "sidebar-inner",
						})
						.children(children),
				),
		)

const slot = (name: string) => ({ "data-sidebar": name, "data-slot": `sidebar-${name}` })

/** `<Sidebar>` below `md`: a left sheet (`data-mobile`) with the sr-only "Sidebar" header. */
export const SidebarMobile = <M, R = never>(
	h: Html.H<M>,
	options: Readonly<{ id: string; onDismiss: M }>,
	children: View.Children<M, R>,
) =>
	LeftSheet(h, {
		id: options.id,
		className: sidebarMobileStyles,
		title: "Sidebar",
		description: "Displays the mobile sidebar.",
		headerClassName: sidebarMobileHeaderStyles,
		slot: "sidebar",
		onDismiss: options.onDismiss,
	})
		.attrs({
			"data-mobile": "true",
			"data-sidebar": "sidebar",
			style: styleText({ "--nested-dialogs": "0", "--sidebar-width": "18rem" }),
		})
		.children(h.div.class(sidebarMobileInnerStyles).children(children))

/**
 * `<SidebarContent>`: a fading `ScrollArea` around the scrolling nav. The viewport's builder comes
 * back, for its measuring Mount; its fade runs taller than a row so a cut row reads as "more below".
 */
export const SidebarContent = <M, R = never>(h: Html.H<M>, children: View.Children<M, R>) =>
	ScrollArea(h, {
		className: cn(
			sidebarContentScrollAreaStyles,
			"*:data-[slot=scroll-area-viewport]:[--fade-size:3rem]",
		),
		scrollFade: true,
		idPrefix: "sidebar-content",
	}).children(
		h.div
			.attrs({ class: cn(sidebarContentStyles, "overflow-visible"), ...slot("content") })
			.children(children),
	)

export const SidebarHeader = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ class: cn(sidebarHeaderStyles, className), ...slot("header") })

/** Opaque, so nav rows scrolled under its edge never show through. */
export const SidebarFooter = <M>(h: Html.H<M>) =>
	h.div.attrs({ class: cn(sidebarFooterStyles, "relative bg-sidebar"), ...slot("footer") })

export const SidebarGroup = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ class: cn(sidebarGroupStyles, className), ...slot("group") })

export const SidebarGroupLabel = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ class: cn(...sidebarGroupLabelStyles, className), ...slot("group-label") })

export const SidebarGroupContent = <M>(h: Html.H<M>) =>
	h.div.attrs({ class: cn(sidebarGroupContentStyles), ...slot("group-content") })

export type SidebarGroupToggleOptions = Readonly<{
	label: string
	isExpanded: boolean
	/** The `SidebarGroupContent` id it shows and hides. */
	controlsId: string
}>

/** A group label that collapses its rows: chain `.on("click", message)`. */
export const SidebarGroupToggle = <M>(h: Html.H<M>, options: SidebarGroupToggleOptions) =>
	h.button
		.attrs({
			type: "button",
			class: cn(
				...sidebarGroupLabelStyles,
				"group/toggle h-7 w-full cursor-pointer gap-1 text-left text-muted-foreground hover:text-sidebar-foreground active:text-sidebar-foreground",
			),
			"data-sidebar": "group-label",
			"data-slot": "sidebar-group-toggle",
			"aria-expanded": options.isExpanded ? "true" : "false",
			"aria-controls": options.controlsId,
		})
		.children(
			h.span.class("flex-1 truncate").children(options.label),
			Icon(h, "ChevronDownIcon", {
				size: 12,
				// Faint at rest so folding is discoverable, full tone on hover and focus.
				className: cn(
					"text-foreground-faint transition-[rotate] duration-150 group-hover/toggle:text-sidebar-foreground group-focus-visible/toggle:text-sidebar-foreground motion-reduce:transition-none",
					options.isExpanded ? "" : "-rotate-90",
				),
			}),
		)

export const SidebarMenu = <M>(h: Html.H<M>, className?: string) =>
	h.ul.attrs({ class: cn(sidebarMenuStyles, className), ...slot("menu") })

export const SidebarMenuItem = <M>(h: Html.H<M>, className?: string) =>
	h.li.attrs({ class: cn(sidebarMenuItemStyles, className), ...slot("menu-item") })

/** `<SidebarMenuBadge>`; `className` places it beside a sub-item, which the peer offsets don't cover. */
export const SidebarMenuBadge = <M>(h: Html.H<M>, className?: string) =>
	h.div.attrs({ class: cn(...sidebarMenuBadgeStyles, className), ...slot("menu-badge") })

export type SidebarMenuSubRow<M> = Readonly<{
	/** The current page's row: the marker sits beside it. */
	isActive: boolean
	/** Set apart from the row above by a 4px gap. */
	startsGroup?: boolean | undefined
	children: View.Children<M, never>
}>

/** A section's sub-rows on one hairline, with a marker that slides to the current row. */
export const SidebarMenuSub = <M>(
	h: Html.H<M>,
	className: string | undefined,
	rows: ReadonlyArray<SidebarMenuSubRow<M>>,
) => {
	const activeIndex = Arr.findFirstIndex(rows, (row) => row.isActive)
	return h.ul
		.attrs({
			class: cn(...sidebarMenuSubStyles, className),
			...slot("menu-sub"),
			"data-marker": String(Option.isSome(activeIndex)),
			style: Option.match(activeIndex, {
				onNone: () => undefined,
				onSome: (index) => styleText({ "--sub-marker-y": sidebarMenuSubMarkerOffset(rows, index) }),
			}),
		})
		.children(
			Arr.map(rows, (row, index) =>
				h.li
					.attrs({
						class: cn(
							sidebarMenuSubItemStyles,
							row.startsGroup === true && index > 0 && sidebarMenuSubItemGroupStyles,
						),
						...slot("menu-sub-item"),
					})
					.children(row.children),
			),
		)
}

export type SidebarMenuButtonOptions = SidebarMenuButtonBaseOptions

/** `<SidebarMenuButton>`, as a `<button>`, a router `<a>` (`link`) or a plain anchor (`href`). */
const menuButtonAttributes = (options: SidebarMenuButtonOptions, linkActive: boolean) => {
	const size = options.size ?? "default"
	const className = cn(
		sidebarMenuButtonVariants({ size, variant: "default" }),
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(options.rail), (rail) => sidebarMenuButtonRailClass[rail]),
		),
		options.className,
	)
	return {
		class: linkActive ? `${className} active` : className,
		"data-active": options.hasActiveChild === true ? "child" : String(options.isActive ?? false),
		"data-base-ui-tooltip-trigger": options.hasTooltip === true ? "" : undefined,
		"data-sidebar": "menu-button",
		"data-size": size,
		"data-slot": options.slot ?? "sidebar-menu-button",
	}
}

/** `<SidebarMenuButton>` as a `<button>` only: a menu or popover trigger that needs the element's type. */
export const SidebarMenuTriggerButton = <M>(
	h: Html.H<M>,
	options: Omit<SidebarMenuButtonOptions, "link" | "href">,
) => h.button.attrs({ type: "button", ...menuButtonAttributes(options, false) })

export const SidebarMenuButton = <M>(h: Html.H<M>, options: SidebarMenuButtonOptions) => {
	const linkActive = options.link !== undefined && isLinkActive(options.link.currentPath, options.link.href)
	const attributes = menuButtonAttributes(options, linkActive)
	if (options.href !== undefined) return h.a.attrs({ href: options.href, ...attributes })
	if (options.link === undefined) return h.button.attrs({ type: "button", ...attributes })
	return h.a.attrs({
		href: options.link.href,
		// One link is the current page: a section row leaves that to its current sub-item.
		"aria-current": linkActive && options.hasActiveChild !== true ? "page" : undefined,
		"data-status": linkActive ? "active" : undefined,
		...attributes,
	})
}

export type SidebarMenuSubButtonOptions = Readonly<{
	className?: string | undefined
	isActive: boolean
	/** A router link (active by `isActive`). */
	link?: LinkTarget | undefined
	/** A plain anchor (`<SidebarMenuSubButton href>`). */
	href?: string | undefined
}>

/** A sub-item of a sidebar menu, as a router link or a plain anchor. */
export const SidebarMenuSubButton = <M>(h: Html.H<M>, options: SidebarMenuSubButtonOptions) => {
	// The caller picks the most specific sibling, so an index row doesn't claim its siblings' pages.
	const linkActive = options.link !== undefined && options.isActive
	const className = cn(
		...sidebarMenuSubButtonStyles,
		sidebarMenuSubButtonMdStyles,
		sidebarMenuSubButtonIconCollapsibleStyles,
		options.className,
	)
	return h.a.attrs({
		href: options.link?.href ?? options.href ?? "",
		"aria-current": linkActive ? "page" : undefined,
		"data-status": linkActive ? "active" : undefined,
		class: linkActive ? `${className} active` : className,
		"data-active": String(options.isActive),
		"data-size": "md",
		...slot("menu-sub-button"),
	})
}

/** `<SidebarRail>`: the edge strip that toggles the sidebar, out of the tab order. Chain the click. */
export const SidebarRail = <M>(h: Html.H<M>) =>
	h.button.attrs({
		"aria-label": "Toggle sidebar",
		class: cn(...sidebarRailStyles),
		...slot("rail"),
		tabindex: "-1",
		title: "Toggle sidebar",
		type: "button",
	})

/** `<SidebarInset>`: the page column beside the sidebar. */
export const SidebarInset = <M>(h: Html.H<M>, className?: string) =>
	h.main.attrs({ class: cn(...sidebarInsetStyles, className), "data-slot": "sidebar-inset" })

/** `<SidebarTrigger className="-ml-1">`: a ghost icon button showing which way the rail moves. */
export const SidebarTrigger = <M>(
	h: Html.H<M>,
	options: Readonly<{ state: SidebarState; className?: string | undefined }>,
) =>
	Button(
		h,
		{
			className: cn(sidebarTriggerStyles, options.className),
			size: "icon",
			variant: "ghost",
			slot: "sidebar-trigger",
		},
		[
			Icon(h, options.state === "expanded" ? "LayoutMoveToLeftIcon" : "LayoutMoveToRightIcon"),
			h.span.class(sidebarTriggerLabelStyles).children("Toggle sidebar"),
		],
	).attrs({ "data-sidebar": "trigger" })
