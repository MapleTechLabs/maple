// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { SidebarMenuBadge } from "@maple/views/kit/Sidebar"

/** A sidebar row's tag ("New", "Beta") (Effect UI), as `shell/view-sidebar`'s `navBadge`: an outlined, muted tag badge. */
export const NavBadge = <M>(h: Html.H<M>, label: string, className?: string) =>
	SidebarMenuBadge(h, className).children(
		Badge(h, {
			className: "border border-border bg-transparent text-muted-foreground",
			variant: "tag",
		}).children(label),
	)
