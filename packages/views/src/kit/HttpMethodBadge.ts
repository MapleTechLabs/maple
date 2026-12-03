// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { HTTP_METHOD_COLORS } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
import { HTTP_METHOD_BADGE } from "../ui/http-method-badge.helpers"

// `HttpMethodBadge` (Effect UI): an HTTP method (GET, POST, ...) as a small solid chip in that
// method's `--color-http-*` token, as `../ui/http-method-badge`.

export type HttpMethodBadgeOptions<M> = Readonly<{
	method: string
	className?: string | undefined
	/** Goes before the name (a direction glyph). */
	leading?: View.Content<M> | undefined
}>

export const HttpMethodBadge = <M>(h: Html.H<M>, options: HttpMethodBadgeOptions<M>) =>
	h.span
		.attrs({
			class: cn(
				HTTP_METHOD_BADGE,
				HTTP_METHOD_COLORS[options.method] ?? "bg-http-options",
				options.className,
			),
			"data-slot": "http-method-badge",
		})
		.children(options.leading, options.method)
