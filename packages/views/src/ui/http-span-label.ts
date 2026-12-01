import { getHttpInfo } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { httpMethodBadge } from "./http-method-badge"
import { middleTruncate } from "./middle-truncate"

// An HTTP span's method and route as one label.

export type HttpSpanLabelOptions = Readonly<{
	spanName: string
	spanAttributes?: Readonly<Record<string, string>>
	spanKind?: string
	className?: string
	textClassName?: string
}>

const outgoingGlyph = <M>(h: HtmlBuilder<M>): Html =>
	h.svg(
		[
			h.Attribute("aria-label", "outgoing request"),
			h.Attribute("class", "size-2.5 -ml-0.5 opacity-90"),
			h.Attribute("fill", "none"),
			h.Attribute("stroke", "currentColor"),
			h.Attribute("stroke-linecap", "square"),
			h.Attribute("stroke-linejoin", "miter"),
			h.Attribute("stroke-width", "2"),
			h.Attribute("viewBox", "0 0 10 10"),
		],
		[h.path([h.Attribute("d", "M3 7L7 3")]), h.path([h.Attribute("d", "M4 3H7V6")])],
	)

export const httpSpanLabel = <M>(h: HtmlBuilder<M>, options: HttpSpanLabelOptions): Html => {
	const info = getHttpInfo({
		spanName: options.spanName,
		...(options.spanAttributes === undefined
			? undefined
			: { spanAttributes: { ...options.spanAttributes } }),
		...(options.spanKind === undefined ? undefined : { spanKind: options.spanKind }),
	})
	if (info === null) {
		return h.span(
			[
				h.Class(cn("block truncate", options.className, options.textClassName)),
				h.Title(options.spanName),
			],
			[options.spanName],
		)
	}
	const isClient = info.kind === "client"
	const route = info.route === null || info.route === "" ? options.spanName : info.route
	return h.span(
		[
			h.Class(cn("flex min-w-0 items-center gap-1.5 font-mono", options.className)),
			h.Title(`${isClient ? "Outgoing → " : ""}${route}`),
		],
		[
			httpMethodBadge(h, { method: info.method, leading: isClient ? outgoingGlyph(h) : undefined }),
			middleTruncate(h, { text: route, tail: 16, className: options.textClassName }),
		],
	)
}
