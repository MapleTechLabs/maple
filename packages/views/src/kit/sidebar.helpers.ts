import { ROW_LANE } from "./list-row.styles"
import { Number as Num, Array as Arr, String as Str } from "effect"

// Framework-free state, ids and helpers the Effect UI kit reads.

// The app sidebar: desktop and mobile frames, header, footer, groups and menu parts.

export type SidebarState = "expanded" | "collapsed"

/** The marker's offset: the rows and group gaps above the current row, then centred on it. */
export const sidebarMenuSubMarkerOffset = (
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

export type SidebarMenuButtonBaseOptions = Readonly<{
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

export const sidebarMenuButtonRailClass = {
	lane: ROW_LANE,
	active: `${ROW_LANE} data-[active=true]:rounded-l-none data-[active=true]:before:bg-sidebar-primary data-[active=true]:text-sidebar-primary`,
} satisfies Record<"lane" | "active", string>
