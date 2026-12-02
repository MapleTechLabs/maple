// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A source's mark, as the sidebar draws it (Effect UI). */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { SOURCE_ICON } from "./source-names"
import type { SourceId } from "./sources"

export const SourceMark = <M>(h: Html.H<M>, id: SourceId, size: number, className?: string) =>
	Icon(h, SOURCE_ICON[id], { size, className: cn("shrink-0 text-foreground", className) })
