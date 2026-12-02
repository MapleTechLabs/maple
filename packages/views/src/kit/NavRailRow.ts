// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { navRailRowClass } from "../ui/nav-rail-row.helpers"

// `NavRailRow` (Effect UI): a page's own nav rail row (settings, security, alerts), as
// `../ui/nav-rail-row`. `NavRailRow` is the router link, `NavRailButton` the tab button: chain
// `.on("click", message)`.

/** A router link; active, it carries what TanStack's active `<Link>` adds. */
export const NavRailRow = <M>(h: Html.H<M>, options: Readonly<{ isActive: boolean; href: string }>) =>
	h.a.attrs({
		href: options.href,
		"aria-current": options.isActive ? "page" : undefined,
		class: options.isActive ? `${navRailRowClass(true)} active` : navRailRowClass(false),
		"data-status": options.isActive ? "active" : undefined,
	})

export const NavRailButton = <M>(h: Html.H<M>, options: Readonly<{ isActive: boolean }>) =>
	h.button.attrs({ class: navRailRowClass(options.isActive), type: "button" })
