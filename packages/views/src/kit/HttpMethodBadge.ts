import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { HTTP_METHOD_COLORS } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
// `HttpMethodBadge` (Effect UI): an HTTP method (GET, POST, ...) as a small solid chip in that
// method's `--color-http-*` token, as `../ui/http-method-badge`.

// An HTTP method (GET, POST, ...) as a small solid chip in that method's `--color-http-*` token.

const HTTP_METHOD_BADGE =
	"inline-flex shrink-0 items-center gap-0.5 rounded-sm px-1 py-0.5 text-3xs font-semibold leading-none text-on-fill"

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
