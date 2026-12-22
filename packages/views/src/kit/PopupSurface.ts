import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { popupSurfaceStyles } from "./popup-surface.styles"

/** A raised box a page places itself (a callout, a hover preview), drawn as the kit's popups are. */
export const PopupSurface = <M>(h: Html.H<M>, options: Readonly<{ className?: string | undefined }> = {}) =>
	h.div.class(cn(popupSurfaceStyles, "rounded-lg before:rounded-lg-inset", options.className))
