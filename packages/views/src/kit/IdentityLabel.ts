// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Typography } from "./Typography"

// `IdentityLabel` (Effect UI): the name-over-detail text beside an avatar in an account or org
// trigger, as `../ui/identity-label` draws it. Chain `.children(name, detail)`.

/** A grid of truncating lines (the name, then an email, a region or a namespace) filling the row. */
export const IdentityLabel = <M>(h: Html.H<M>, className?: string) =>
	Typography(h, { size: "sm", as: "div", className: cn("grid flex-1 text-left leading-tight", className) })
