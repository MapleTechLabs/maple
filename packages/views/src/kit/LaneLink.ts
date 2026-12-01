// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { rowSelectedClass } from "../ui/list-row.styles"

// `LaneLink` (Effect UI): a link row that draws its own layout but carries `ListRow`'s selection
// lane, as `../ui/lane-link`. `className` owns the look.

export type LaneLinkOptions = Readonly<{ href: string; isSelected: boolean; className?: string | undefined }>

export const LaneLink = <M>(h: Html.H<M>, options: LaneLinkOptions) =>
	h.a.attrs({ href: options.href, class: cn(options.className, rowSelectedClass(options.isSelected)) })
