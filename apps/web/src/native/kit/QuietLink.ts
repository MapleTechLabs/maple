// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"

// A quiet underlined link inside a status line ("View databases"), as the PlanetScale card's
// `QUIET_LINK` anchor: muted, a border-tone underline, foreground on hover.

export const QUIET_LINK_CLASS =
	"text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground active:text-foreground"

/** A muted underlined link in a run of status text; the router follows it. */
export const QuietLink = <M>(h: Html.H<M>, href: string) => h.a.attrs({ href, class: QUIET_LINK_CLASS })
