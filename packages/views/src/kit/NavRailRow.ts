import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ROW_LANE } from "./list-row.styles"
// `NavRailRow` (Effect UI): a page's own nav rail row (settings, security, alerts), as
// `../ui/nav-rail-row`. `NavRailRow` is the router link, `NavRailButton` the tab button: chain
// `.on("click", message)`.

/** A router link; active, it carries what TanStack's active `<Link>` adds. */

// `NavRailRow`: a page's own nav rail row (settings, security, alerts), with the app sidebar row's height,
// type, radius and flush 2px active lane. An `href` renders a router link, an `onClick` a tab button.

/** The row's classes, active or not. */
const navRailRowClass = (isActive: boolean): string =>
	cn(
		ROW_LANE,
		"group flex h-8 items-center gap-2 rounded-lg px-2 text-ui text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
		isActive
			? "rounded-l-none bg-accent font-medium text-primary before:bg-primary"
			: "text-muted-foreground before:bg-transparent hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground",
	)

export const NavRailRow = <M>(h: Html.H<M>, options: Readonly<{ isActive: boolean; href: string }>) =>
	h.a.attrs({
		href: options.href,
		"aria-current": options.isActive ? "page" : undefined,
		class: options.isActive ? `${navRailRowClass(true)} active` : navRailRowClass(false),
		"data-status": options.isActive ? "active" : undefined,
	})

export const NavRailButton = <M>(h: Html.H<M>, options: Readonly<{ isActive: boolean }>) =>
	h.button.attrs({ class: navRailRowClass(options.isActive), type: "button" })
