// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { getHttpInfo } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "./Display"
import { HttpMethodBadge } from "./HttpMethodBadge"
import { Icon } from "./Icon"
import { MiddleTruncate } from "./MiddleTruncate"
import { Option } from "effect"

// `HttpSpanLabel` (Effect UI): an HTTP span's method and route as one label;
// a span that is not HTTP shows its name.

export type HttpSpanLabelOptions = Readonly<{
	spanName: string
	spanAttributes?: Readonly<Record<string, string>>
	spanKind?: string
	className?: string
	textClassName?: string
	/** Says so when the sender hid the request's path (the span panel's header). */
	showsRedaction?: boolean
}>

const OutgoingGlyph = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({
			"aria-label": "outgoing request",
			class: "size-2.5 -ml-0.5 opacity-90",
			fill: "none",
			stroke: "currentColor",
			"stroke-linecap": "square",
			"stroke-linejoin": "miter",
			"stroke-width": "2",
			viewBox: "0 0 10 10",
		})
		.children(h.path.attrs({ d: "M3 7L7 3" }), h.path.attrs({ d: "M4 3H7V6" }))

export const HttpSpanLabel = <M>(h: Html.H<M>, options: HttpSpanLabelOptions) => {
	const info = getHttpInfo({
		spanName: options.spanName,
		...Option.match(Option.fromUndefinedOr(options.spanAttributes), {
			onNone: () => undefined,
			onSome: (spanAttributes) => ({ spanAttributes: { ...spanAttributes } }),
		}),
		...Option.match(Option.fromUndefinedOr(options.spanKind), {
			onNone: () => undefined,
			onSome: (spanKind) => ({ spanKind }),
		}),
	})
	if (info === null)
		return h.span
			.attrs({
				class: cn("block truncate", options.className, options.textClassName),
				title: options.spanName,
			})
			.children(options.spanName)
	const isClient = info.kind === "client"
	const route = info.route === null || info.route === "" ? options.spanName : info.route
	return h.span
		.attrs({
			class: cn("flex min-w-0 items-center gap-1.5 font-mono", options.className),
			title: `${isClient ? "Outgoing → " : ""}${route}`,
		})
		.children(
			HttpMethodBadge(h, { method: info.method, leading: isClient ? OutgoingGlyph(h) : undefined }),
			MiddleTruncate(h, { text: route, tail: 16, className: options.textClassName }),
			options.showsRedaction === true &&
				info.isPathRedacted &&
				Badge(h, { variant: "muted", size: "dense", weight: "normal", className: "font-sans" })
					.attr("title", "The sender hid this request's path before Maple stored it")
					.children(Icon(h, "LockIcon", { size: 10 }), "path redacted"),
		)
}
