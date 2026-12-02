// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { TableRow } from "@maple/views/kit/Table"

// Local's navigating table row (Effect UI), as `page/kit/row-link`: a real link in the first cell,
// its anchor stretched over the row (keyboard focus, cmd-click and "copy link" for free).

/** The row; chain `.children(...)`. */
export const LinkRow = <M>(h: Html.H<M>, className?: string) =>
	TableRow(
		h,
		cn(
			"relative cursor-pointer focus-within:bg-surface-sunken has-[a[data-row-link]:focus-visible]:outline-2 has-[a[data-row-link]:focus-visible]:-outline-offset-2 has-[a[data-row-link]:focus-visible]:outline-ring",
			className,
		),
	)

/** The row's anchor. Put it in the first cell; its `::after` covers the row. Chain `.children(...)`. */
export const RowLink = <M>(
	h: Html.H<M>,
	options: Readonly<{ href: string; label?: string; className?: string }>,
) =>
	h.a.attrs({
		href: options.href,
		"aria-label": options.label,
		"data-row-link": "",
		class: cn("outline-none after:absolute after:inset-0 after:content-['']", options.className),
	})
