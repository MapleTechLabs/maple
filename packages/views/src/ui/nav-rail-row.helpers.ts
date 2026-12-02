import { cn } from "@maple/ui/lib/utils"
import { ROW_LANE } from "./list-row.styles"

// The framework-free part of `./nav-rail-row`: what Effect UI code takes from it.

// `NavRailRow`: a page's own nav rail row (settings, security, alerts), with the app sidebar row's height,
// type, radius and flush 2px active lane. An `href` renders a router link, an `onClick` a tab button.

/** The row's classes, active or not. */
export const navRailRowClass = (isActive: boolean): string =>
	cn(
		ROW_LANE,
		"group flex h-8 items-center gap-2 rounded-lg px-2 text-ui text-left outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
		isActive
			? "rounded-l-none bg-accent font-medium text-primary before:bg-primary"
			: "text-muted-foreground before:bg-transparent hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground",
	)
