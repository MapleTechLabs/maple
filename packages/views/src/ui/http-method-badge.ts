import { HTTP_METHOD_COLORS } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { HTTP_METHOD_BADGE } from "./http-method-badge.helpers"
export { HTTP_METHOD_BADGE } from "./http-method-badge.helpers"

/** An HTTP method chip, solid in the method's colour; `leading` goes before the name (a direction glyph). */
export const httpMethodBadge = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ method: string; className?: string; leading?: Html | undefined }>,
): Html =>
	h.span(
		[
			h.Class(
				cn(
					HTTP_METHOD_BADGE,
					HTTP_METHOD_COLORS[options.method] ?? "bg-http-options",
					options.className,
				),
			),
			h.DataAttribute("slot", "http-method-badge"),
		],
		[...(options.leading === undefined ? [] : [options.leading]), options.method],
	)
